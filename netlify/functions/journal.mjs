// Market Movers trade journal API — accounts + trades stored in Netlify Blobs.
import { getStore } from "@netlify/blobs";

const users = () => getStore({ name: "mmj-users", consistency: "strong" });
const sessions = () => getStore({ name: "mmj-sessions", consistency: "strong" });
const data = () => getStore({ name: "mmj-trades", consistency: "strong" });

const SESSION_DAYS = 180;

// ---- Whop app login: Whop's proxy adds x-whop-user-token (ES256 JWT) to requests from the Whop app ----
const WHOP_APP_ID = "app_4kqZtajZ5QM9Rg";
const WHOP_JWKS_URL = "https://api.whop.com/.well-known/jwks.json";
const WHOP_ISS = "urn:whopcom:exp-proxy";
let jwksCache = { keys: null, at: 0 };
async function whopKeys(force) {
  const fresh = jwksCache.keys && Date.now() - jwksCache.at < 12 * 3600e3;
  if (fresh && !(force && Date.now() - jwksCache.at > 30e3)) return jwksCache.keys;
  const r = await fetch(WHOP_JWKS_URL, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error("jwks " + r.status);
  const j = await r.json();
  jwksCache = { keys: j.keys || [], at: Date.now() };
  return jwksCache.keys;
}
const b64urlBuf = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
async function verifyWhopToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(b64urlBuf(parts[0]).toString("utf8"));
    payload = JSON.parse(b64urlBuf(parts[1]).toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "ES256") return null;
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== WHOP_ISS || !payload.sub || payload.aud !== WHOP_APP_ID) return null;
  if (typeof payload.exp === "number" && payload.exp < now - 30) return null;
  if (typeof payload.nbf === "number" && payload.nbf > now + 30) return null;
  const data = enc.encode(parts[0] + "." + parts[1]);
  const sig = b64urlBuf(parts[2]);
  for (const force of [false, true]) {
    const keys = await whopKeys(force);
    const cands = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
    for (const jwk of cands) {
      try {
        const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data)) return String(payload.sub);
      } catch {}
    }
    if (cands.length) break;
  }
  return null;
}
const MAX_SHOT = 900_000; // ~900 KB data URL per screenshot
const MAX_TRADES = 20000;
const enc = new TextEncoder();

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const b64 = (buf) => Buffer.from(buf).toString("base64");
const rand = (n) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]);

async function hashPw(pw, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: Buffer.from(saltB64, "base64"), iterations: 120000 },
    key,
    256
  );
  return b64(bits);
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const normUser = (u) => String(u || "").trim().toLowerCase();
const validUser = (u) => /^[a-z0-9_.-]{3,32}$/.test(u);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newSession(user) {
  const token = rand(32);
  await sessions().setJSON(token, { user, exp: Date.now() + SESSION_DAYS * 864e5 });
  return token;
}
async function auth(req) {
  const wt = req.headers.get("x-whop-user-token");
  if (wt) {
    const sub = await verifyWhopToken(wt).catch(() => null);
    if (sub) return { user: "w:" + sub, whop: true, token: null };
  }
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token || token.length > 100) return null;
  const s = await sessions().get(token, { type: "json" });
  if (!s || s.exp < Date.now()) return null;
  return { user: s.user, token };
}
async function getIndex(user) {
  return (await data().get(`t/${user}`, { type: "json" })) || [];
}
const putIndex = (user, list) => data().setJSON(`t/${user}`, list);

function clean(t) {
  // keep only known fields, small sizes
  const out = {};
  const keys = ["id","date","time","acct","inst","side","qty","entry","exit","stop","target","fees","pnl","session","strat","setups","emo","plan","rating","notes","created","updated"];
  for (const k of keys) if (t[k] !== undefined) out[k] = t[k];
  out.id = String(out.id || "").slice(0, 64);
  if (out.notes) out.notes = String(out.notes).slice(0, 5000);
  if (out.acct) out.acct = String(out.acct).slice(0, 60);
  if (!Array.isArray(out.setups)) out.setups = [];
  out.setups = out.setups.slice(0, 12).map((s) => String(s).slice(0, 30));
  return out;
}
async function storeShot(user, id, shot) {
  const key = `s/${user}/${id}`;
  if (shot && typeof shot === "string" && shot.startsWith("data:image/") && shot.length <= MAX_SHOT) {
    await data().set(key, shot);
    return true;
  }
  if (shot === null) await data().delete(key);
  return false;
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  const action = body && body.action;

  try {
    if (action === "signup") {
      const user = normUser(body.user);
      const pw = String(body.password || "");
      if (!validUser(user)) return json({ error: "bad_user" }, 400);
      if (pw.length < 6 || pw.length > 200) return json({ error: "bad_password" }, 400);
      const existing = await users().get(user, { type: "json" });
      if (existing) return json({ error: "taken" }, 409);
      const salt = rand(16);
      await users().setJSON(user, { salt, hash: await hashPw(pw, salt), created: Date.now() });
      return json({ ok: true, user, token: await newSession(user) });
    }

    if (action === "login") {
      const user = normUser(body.user);
      const pw = String(body.password || "");
      const rec = validUser(user) ? await users().get(user, { type: "json" }) : null;
      const ok = rec && safeEq(await hashPw(pw, rec.salt), rec.hash);
      if (!ok) {
        await sleep(600);
        return json({ error: "bad_login" }, 401);
      }
      return json({ ok: true, user, token: await newSession(user) });
    }

    const a = await auth(req);
    if (!a) return json({ error: "auth" }, 401);
    const { user } = a;

    if (action === "logout") {
      if (a.token) await sessions().delete(a.token);
      return json({ ok: true });
    }

    if (action === "load") {
      return json({ ok: true, user: a.whop ? null : user, whop: !!a.whop, trades: await getIndex(user) });
    }

    // Move trades from an older username/password journal account into the Whop account
    if (action === "link") {
      if (!a.whop) return json({ error: "not_whop" }, 400);
      const old = normUser(body.user);
      const rec = validUser(old) ? await users().get(old, { type: "json" }) : null;
      const ok = rec && safeEq(await hashPw(String(body.password || ""), rec.salt), rec.hash);
      if (!ok) {
        await sleep(600);
        return json({ error: "bad_login" }, 401);
      }
      const from = await getIndex(old);
      const list = await getIndex(user);
      const byId = new Map(list.map((t) => [t.id, t]));
      let moved = 0;
      for (const t of from) {
        if (byId.has(t.id)) continue;
        if (t.hasShot) {
          const sh = await data().get(`s/${old}/${t.id}`);
          if (sh) await data().set(`s/${user}/${t.id}`, sh);
        }
        byId.set(t.id, t);
        moved++;
      }
      await putIndex(user, [...byId.values()]);
      return json({ ok: true, moved });
    }

    if (action === "put" || action === "bulk") {
      const incoming = action === "put" ? [body.trade] : Array.isArray(body.trades) ? body.trades : [];
      if (!incoming.length || incoming.length > 200) return json({ error: "bad_trades" }, 400);
      const list = await getIndex(user);
      const byId = new Map(list.map((t) => [t.id, t]));
      for (const raw of incoming) {
        if (!raw || !raw.id || !raw.date) continue;
        const t = clean(raw);
        if ("shot" in raw) t.hasShot = await storeShot(user, t.id, raw.shot);
        else if (byId.has(t.id)) t.hasShot = !!byId.get(t.id).hasShot;
        byId.set(t.id, t);
      }
      if (byId.size > MAX_TRADES) return json({ error: "too_many" }, 400);
      const out = [...byId.values()];
      await putIndex(user, out);
      return json({ ok: true, count: out.length });
    }

    if (action === "shot") {
      const id = String(body.id || "").slice(0, 64);
      const shot = await data().get(`s/${user}/${id}`);
      return json({ ok: true, shot: shot || null });
    }

    if (action === "del") {
      const id = String(body.id || "").slice(0, 64);
      const list = (await getIndex(user)).filter((t) => t.id !== id);
      await putIndex(user, list);
      await data().delete(`s/${user}/${id}`);
      return json({ ok: true });
    }

    if (action === "wipe") {
      const list = await getIndex(user);
      for (const t of list) if (t.hasShot) await data().delete(`s/${user}/${t.id}`);
      await putIndex(user, []);
      return json({ ok: true });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
};

export const config = { path: "/api/journal" };
