import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

const AUTH_STORE = { name: "auth", consistency: "strong" };
const SESSION_COOKIE = "4bokstaver_session";
const SESSION_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
const MAX_NAME = 24;

let cachedSecret = null;

export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function getAuthStore() {
  return getStore(AUTH_STORE);
}

export function cleanName(raw) {
  if (typeof raw !== "string") return null;
  let n = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e<>]/g, "");
  n = n.replace(/\s+/g, " ").trim();
  if (!n) return null;
  n = [...n].slice(0, MAX_NAME).join("").trim();
  if (!/[\p{L}\p{N}]/u.test(n)) return null;
  return n;
}

export function slugify(name) {
  return String(name || "")
    .toLocaleLowerCase("sv-SE")
    .normalize("NFC")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 60);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

export function verifyPassword(password, salt, expectedHashHex) {
  if (typeof password !== "string" || !salt || !expectedHashHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHashHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function getSigningSecret() {
  if (cachedSecret) return cachedSecret;
  const envSecret =
    (typeof Netlify !== "undefined" && Netlify.env && Netlify.env.get("AUTH_SECRET")) ||
    process.env.AUTH_SECRET ||
    "";
  if (envSecret && envSecret.length >= 16) {
    cachedSecret = envSecret;
    return cachedSecret;
  }
  const store = getAuthStore();
  let rec = await store.get("_session_secret", { type: "json" }).catch(() => null);
  if (!rec || !rec.secret) {
    const generated = crypto.randomBytes(32).toString("hex");
    await store.setJSON("_session_secret", { secret: generated, createdAt: new Date().toISOString() }, { onlyIfNew: true });
    rec = await store.get("_session_secret", { type: "json" }).catch(() => null);
  }
  cachedSecret = (rec && rec.secret) || crypto.randomBytes(32).toString("hex");
  return cachedSecret;
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.get("cookie") || "";
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export async function makeSessionCookie(user) {
  const secret = await getSigningSecret();
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_TTL_SEC;
  const payload = { slug: user.slug, name: user.name, iat, exp };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  const token = `${payloadB64}.${sigB64}`;
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}`;
}

export function makeLogoutCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export async function getSessionUser(req) {
  try {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE];
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const secret = await getSigningSecret();
    const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
    const sigBuf = Buffer.from(sigB64, "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!payload || typeof payload.slug !== "string" || typeof payload.name !== "string") return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) return null;
    return { slug: payload.slug, name: payload.name };
  } catch {
    return null;
  }
}

export async function isAccountProtected(slug) {
  if (!slug) return false;
  const rec = await getAuthStore().get("users/" + slug, { type: "json" }).catch(() => null);
  return Boolean(rec && rec.hash);
}
