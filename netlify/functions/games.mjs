import { getStore } from "@netlify/blobs";
import { getSessionUser, isAccountProtected } from "./_auth.mjs";
import { calculateMatchPoints } from "./scoreboard.mjs";
import { getAvatarsFor, avatarValue } from "./_avatar.mjs";
import { getFriendsStore } from "./_friends.mjs";
import { withPairLock, findOngoingMatchForPair, setActivePairRef, clearActivePairRef, isUnansweredInvite, createRoomIfAbsent } from "./_pairs.mjs";
import { acquireMatchLock, MATCH_LOCK_BUSY_MSG } from "./_matchlock.mjs";
import { SHARED_GUESS_ONLY } from "./_wordlist.mjs";

// Wordfeud-style server-persisted simultaneous online games for 4 Bokstäver.
// Stored in Netlify Blobs store "games" (consistency: "strong") under key games/<roomCode>.

const STORE = { name: "games", consistency: "strong" };
const MAX_NAME = 24;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
// A player who doesn't guess within their turn window automatically forfeits the match.
// Normal matches: 48h per turn. Snabbmatch ("blitz10"): 10 min per turn.
export const TURN_TIMEOUT_MS = 48 * 60 * 60 * 1000;
export const BLITZ_TURN_TIMEOUT_MS = 10 * 60 * 1000;

export function cleanTimeControl(raw) {
  return raw === "blitz10" ? "blitz10" : "normal";
}
export function gameTurnTimeoutMs(game) {
  if (game && game.timeControl === "blitz10") return BLITZ_TURN_TIMEOUT_MS;
  if (game && Number.isFinite(game.turnTimeLimitMs) && game.turnTimeLimitMs > 0) return game.turnTimeLimitMs;
  return TURN_TIMEOUT_MS;
}

// When the current turn started. Older live matches (before this field existed) fall back to
// updatedAt / createdAt, which is the time of the last move – never "epoch", so no insta-forfeit.
export function turnStartMs(game) {
  if (!game) return NaN;
  for (const v of [game.turnStartedAt, game.updatedAt, game.createdAt]) {
    const t = Date.parse(v || "");
    if (isFinite(t)) return t;
  }
  return NaN;
}
export function turnTiming(game, nowMs = Date.now()) {
  const timeControl = cleanTimeControl(game && game.timeControl);
  const turnTimeLimitMs = gameTurnTimeoutMs(game);
  if (!game || game.status !== "playing") {
    return { timeControl, turnTimeLimitMs, turnDeadlineAt: null, turnDeadline: null, turnRemainingMs: null };
  }
  const start = turnStartMs(game);
  if (!isFinite(start)) {
    return { timeControl, turnTimeLimitMs, turnDeadlineAt: null, turnDeadline: null, turnRemainingMs: null };
  }
  const deadline = Number.isFinite(game.turnDeadline) ? game.turnDeadline : (start + turnTimeLimitMs);
  return {
    timeControl,
    turnTimeLimitMs,
    turnDeadlineAt: new Date(deadline).toISOString(),
    turnDeadline: deadline,
    turnRemainingMs: Math.max(0, Math.floor(deadline - nowMs)),
  };
}
// Idempotent: mutates + returns true only on the transition playing -> finished (timeout_48h | timeout_10m).
// Callers persist the game and call recordFinishedMatch() (idempotent per matchId).
export function applyTurnTimeoutIfExpired(game, nowMs = Date.now()) {
  if (!game || game.status !== "playing") return false;
  const start = turnStartMs(game);
  const limitMs = gameTurnTimeoutMs(game);
  const deadline = Number.isFinite(game.turnDeadline) ? game.turnDeadline : (isFinite(start) ? start + limitMs : NaN);
  if (!isFinite(deadline) || nowMs < deadline) return false;
  const stalledRole = game.turn === "guest" ? "guest" : "host";
  if (!game[stalledRole]) return false;
  game[stalledRole].gaveUp = true;
  game.status = "finished";
  game.forfeitBy = stalledRole;
  game.finishedReason = cleanTimeControl(game.timeControl) === "blitz10" ? "timeout_10m" : "timeout_48h";
  game.finishedAt = new Date(nowMs).toISOString();
  game.updatedAt = game.finishedAt;
  return true;
}

// ----- Live spectator mode (Snabbmatch opt-in + mutual mid-match opt-in) --------------
// A match becomes "Live" either when it is a Snabbmatch (always Live since Dec 2026) or when
// both players agree mid-match via request_live + accept_live (works for both Snabbmatch
// and Vanlig match). Active live matches are indexed under "live-matches/<roomCode>" in the
// games store so the public list never has to scan all rooms. Finished / stale entries are
// pruned lazily on list.
const LIVE_PREFIX = "live-matches/";
// A live index entry whose game has not been updated for this long is treated as stale.
function liveStaleMs(game) {
  return cleanTimeControl(game && game.timeControl) === "blitz10"
    ? (2 * BLITZ_TURN_TIMEOUT_MS + 5 * 60 * 1000)
    : (TURN_TIMEOUT_MS + 5 * 60 * 1000);
}
export function isLiveGame(game) {
  return !!(game && game.isLive === true);
}
function wantsLive(body) {
  return !!(body && (body.isLive === true || body.live === true));
}
async function syncLiveIndex(store, game) {
  if (!isLiveGame(game) || !game.roomCode) return;
  const k = LIVE_PREFIX + game.roomCode;
  try {
    if (game.status === "playing" && game.guest && game.guest.slug) {
      await store.setJSON(k, { roomCode: game.roomCode, matchId: game.matchId || null, updatedAt: game.updatedAt || null });
    } else {
      await store.delete(k).catch(() => {});
    }
  } catch (e) { console.error("live index sync failed", e); }
}
// Create a brand-new room without ever overwriting an existing one (atomic onlyIfNew write).
// Returns false if a room already exists at roomCode. On success the live index is synced as usual.
async function createGameRoom(store, roomCode, game) {
  const created = await createRoomIfAbsent(store, roomCode, game);
  if (created) await syncLiveIndex(store, game);
  return created;
}

const ROOM_EXISTS_ERROR = "Rumskoden används redan av en annan match. Försök skapa matchen igen.";

async function saveGame(store, key, game) {
  await store.setJSON(key, game);
  await syncLiveIndex(store, game);
}

function spectatorGuesses(list) {
  // Only the public guess log: word + RÄTT / PLATS. Never anything else from the stored guess.
  return (list || []).map(logGuess).filter(Boolean).map(({ word, right, rightPlace, at }) => ({ word, right, rightPlace, at }));
}
function spectatorOutcome(game) {
  if (!game || game.status !== "finished") return null;
  const h = game.host || {}, g = game.guest || {};
  if (game.forfeitBy === "host") return { winner: "player2", reason: game.finishedReason || "forfeit" };
  if (game.forfeitBy === "guest") return { winner: "player1", reason: game.finishedReason || "forfeit" };
  if (h.gaveUp && !g.gaveUp) return { winner: "player2", reason: "forfeit" };
  if (g.gaveUp && !h.gaveUp) return { winner: "player1", reason: "forfeit" };
  const hs = !!h.solved, gs = !!g.solved;
  if (hs && !gs) return { winner: "player1", reason: "solved" };
  if (gs && !hs) return { winner: "player2", reason: "solved" };
  if (hs && gs) {
    const a = (h.guesses || []).length, b = (g.guesses || []).length;
    if (a < b) return { winner: "player1", reason: "fewer_guesses" };
    if (b < a) return { winner: "player2", reason: "fewer_guesses" };
    return { winner: null, reason: "draw" };
  }
  return { winner: null, reason: game.finishedReason || "draw" };
}
// CRITICAL ANTI-CHEAT for spectators: builds a brand-new object with an explicit allow-list of
// fields. Secret words (host/guest .secret, secretWord, ...) are only copied once the match is
// finished. Match chat and pair chat are never included.
export function spectatorView(game, avatars = {}, nowMs = Date.now()) {
  const finished = game.status === "finished";
  const h = game.host || {}, g = game.guest || {};
  const timing = turnTiming(game, nowMs);
  const side = (p, n) => ({
    slug: p.slug || null,
    name: p.name || null,
    avatar: p.slug ? avatarValue(avatars, p.slug) : null,
    guesses: spectatorGuesses(p.guesses),
    guessesCount: (p.guesses || []).length,
    solved: !!p.solved,
    gaveUp: !!p.gaveUp,
    secretWord: finished && p.secret ? String(p.secret).toUpperCase() : null,
    role: n,
  });
  return {
    roomCode: game.roomCode,
    matchId: game.matchId || null,
    isLive: true,
    unranked: game.unranked === true,
    lang: gameLang(game),
    liveStartedAt: game.liveStartedAt || null,
    spectator: true,
    timeControl: cleanTimeControl(game.timeControl),
    status: game.status,
    turn: game.turn === "guest" ? "guest" : "host",
    turnDeadline: timing.turnDeadline,
    turnDeadlineAt: timing.turnDeadlineAt,
    turnRemainingMs: timing.turnRemainingMs,
    turnTimeLimitMs: timing.turnTimeLimitMs,
    createdAt: game.createdAt || null,
    startedAt: game.startedAt || null,
    updatedAt: game.updatedAt || null,
    finishedAt: game.finishedAt || null,
    finishedReason: game.finishedReason || null,
    forfeitBy: game.forfeitBy || null,
    player1: side(h, "host"),
    player2: side(g, "guest"),
    result: spectatorOutcome(game),
  };
}
async function listLiveMatches(store, canView = null) {
  const keys = await listAllKeys(store, LIVE_PREFIX);
  const nowMs = Date.now();
  const out = [];
  for (const k of keys) {
    const room = k.slice(LIVE_PREFIX.length);
    const game = await store.get("games/" + room, { type: "json" }).catch(() => null);
    if (!game || !isLiveGame(game)) { await store.delete(k).catch(() => {}); continue; }
    if (game.status === "playing" && await enforceTurnTimeout(store, game, nowMs)) { /* finished by timeout -> removed from index */ }
    if (game.status !== "playing" || !(game.guest && game.guest.slug) || isUnansweredInvite(game)) { await store.delete(k).catch(() => {}); continue; }
    const upd = Date.parse(game.updatedAt || game.createdAt || "");
    if (isFinite(upd) && upd < nowMs - liveStaleMs(game)) { await store.delete(k).catch(() => {}); continue; }
    // Friends-only: hide matches the viewer may not watch (only friends of either player; the players themselves are excluded).
    if (canView && !(await canView(game))) continue;
    out.push(game);
  }
  out.sort((a, b) => String(b.liveStartedAt || b.startedAt || b.createdAt || "").localeCompare(String(a.liveStartedAt || a.startedAt || a.createdAt || "")));
  const av = await getAvatarsFor(out.flatMap((g) => [g.host && g.host.slug, g.guest && g.guest.slug])).catch(() => null);
  return out.map((g) => {
    const t = turnTiming(g, nowMs);
    return {
      roomCode: g.roomCode,
      matchId: g.matchId || null,
      player1: (g.host && g.host.name) || null,
      player2: (g.guest && g.guest.name) || null,
      player1Slug: (g.host && g.host.slug) || null,
      player2Slug: (g.guest && g.guest.slug) || null,
      player1Avatar: avatarValue(av, g.host && g.host.slug),
      player2Avatar: avatarValue(av, g.guest && g.guest.slug),
      guessesCount1: ((g.host && g.host.guesses) || []).length,
      guessesCount2: ((g.guest && g.guest.guesses) || []).length,
      solved1: !!(g.host && g.host.solved),
      solved2: !!(g.guest && g.guest.solved),
      turn: g.turn === "guest" ? "guest" : "host",
      turnDeadline: t.turnDeadline,
      turnDeadlineAt: t.turnDeadlineAt,
      status: g.status,
      isLive: true,
      unranked: g.unranked === true,
      lang: gameLang(g),
      liveStartedAt: g.liveStartedAt || null,
      timeControl: cleanTimeControl(g.timeControl),
      startedAt: g.startedAt || null,
      updatedAt: g.updatedAt || null,
    };
  });
}
// ----- Friends-only Live viewing -----------------------------------------------------------
// Live matches may only be seen by friends of either player. The two players themselves are excluded
// from the spectator view, the Live list and the spectator chat (they follow the match from their own player view).
// Friendships are one-way lists in the "friends" store ("friends/<slug>" -> { slugs: [...] });
// adding a friend is immediate, there are no pending/declined requests in this app.
// "Friend of a player" = the player has added the viewer to their own friends list. Checking the
// player's list (not the viewer's) means nobody can grant themselves access just by adding a player.
// To be safe against unexpected stored data, entries explicitly marked pending/declined/blocked
// are ignored.
export const LIVE_LOGIN_REQUIRED_MSG = "Logga in för att se livematcher (endast vänner till någon av spelarna kan titta).";
export const LIVE_FRIENDS_ONLY_MSG = "Endast vänner till någon av spelarna kan titta på den här livematchen.";
export const LIVE_PLAYER_MSG = "Som spelare i matchen kan du inte öppna åskådarvyn eller åskådarchatten – öppna matchen från din egen spelarsida.";

export function isLiveMatchPlayer(viewerSlug, game) {
  if (!viewerSlug || !game) return false;
  const hostSlug = (game.host && game.host.slug) || null;
  const guestSlug = (game.guest && game.guest.slug) || null;
  return viewerSlug === hostSlug || viewerSlug === guestSlug;
}

async function getAcceptedFriendSlugs(slug) {
  if (!slug) return [];
  const rec = await getFriendsStoreSafe(slug);
  if (!rec) return [];
  const raw = Array.isArray(rec) ? rec : (Array.isArray(rec.slugs) ? rec.slugs : []);
  const out = [];
  for (const e of raw) {
    if (typeof e === "string") { if (e) out.push(e); continue; }
    if (e && typeof e === "object" && typeof e.slug === "string" && e.slug) {
      const st = String(e.status || "accepted").toLowerCase();
      if (st === "accepted" || st === "friends" || st === "friend") out.push(e.slug);
    }
  }
  return out;
}
async function getFriendsStoreSafe(slug) {
  try {
    return await getFriendsStore().get("friends/" + slug, { type: "json" });
  } catch (e) { return null; }
}

export async function canViewLiveMatch(viewerSlug, game) {
  if (!viewerSlug || !game) return false;
  const hostSlug = (game.host && game.host.slug) || null;
  const guestSlug = (game.guest && game.guest.slug) || null;
  // The players themselves never watch their own match as spectators (only from their own player view).
  if (viewerSlug === hostSlug || viewerSlug === guestSlug) return false;
  const [hostFriends, guestFriends] = await Promise.all([
    hostSlug ? getAcceptedFriendSlugs(hostSlug) : [],
    guestSlug ? getAcceptedFriendSlugs(guestSlug) : [],
  ]);
  return hostFriends.includes(viewerSlug) || guestFriends.includes(viewerSlug);
}

// Builds a viewer-specific predicate for list filtering:
// caches each player's friends list, so a long Live list does not re-read the same friends blobs.
async function makeLiveViewerFilter(viewerSlug) {
  const cache = new Map();
  const friendsOf = (slug) => {
    if (!slug) return Promise.resolve([]);
    if (!cache.has(slug)) cache.set(slug, getAcceptedFriendSlugs(slug));
    return cache.get(slug);
  };
  return async (game) => {
    if (!viewerSlug || !game) return false;
    const hostSlug = (game.host && game.host.slug) || null;
    const guestSlug = (game.guest && game.guest.slug) || null;
    // Players are excluded from their own Live match in the list.
    if (viewerSlug === hostSlug || viewerSlug === guestSlug) return false;
    const [hf, gf] = await Promise.all([friendsOf(hostSlug), friendsOf(guestSlug)]);
    return hf.includes(viewerSlug) || gf.includes(viewerSlug);
  };
}

// ----- Spectator chat for Live matches ("Åskådarchatt") -------------------------------------
// Stored in its OWN blob "live-chat/<roomCode>" in the games store, never inside games/<roomCode>.
// That way spectator messages can never contend with or overwrite game moves, the players' private
// match chat (g.chat) or pair chat, and the two chats can never leak into each other.
const LIVE_CHAT_PREFIX = "live-chat/";
const LIVE_CHAT_RL_PREFIX = "live-chat-rl/";
const LIVE_CHAT_LOCK_PREFIX = "live-chat-lock/";
const LIVE_CHAT_LOCK_TTL_MS = 8 * 1000;
export const SPECTATOR_CHAT_MAX_LEN = 500; // same limit as the players' match chat
export const SPECTATOR_CHAT_MAX_MESSAGES = 100;
export const SPECTATOR_CHAT_COOLDOWN_MS = 3 * 1000;       // min 3s between messages per user
export const SPECTATOR_CHAT_WINDOW_MS = 60 * 1000;        // 60s rolling window
export const SPECTATOR_CHAT_MAX_PER_MINUTE = 10;          // max 10 messages/min per user across all Live rooms
export const SPECTATOR_CHAT_DUP_WINDOW_MS = 60 * 1000;    // no identical consecutive message within 60s

function cleanSpectatorMessage(m) {
  if (!m || typeof m !== "object" || typeof m.text !== "string") return null;
  return {
    id: m.id || null,
    fromSlug: m.fromSlug || null,
    fromName: m.fromName || null,
    avatar: typeof m.avatar === "string" ? m.avatar : null,
    text: m.text,
    at: m.at || null,
  };
}
async function loadSpectatorChat(store, roomCode) {
  try {
    const doc = await store.get(LIVE_CHAT_PREFIX + roomCode, { type: "json" });
    const list = doc && Array.isArray(doc.messages) ? doc.messages : [];
    return list.map(cleanSpectatorMessage).filter(Boolean).slice(-SPECTATOR_CHAT_MAX_MESSAGES);
  } catch (e) {
    console.error("spectator chat load failed", e);
    return [];
  }
}
function cleanSpectatorChatText(raw) {
  let text = typeof raw === "string" ? raw : "";
  text = text.normalize("NFC").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return [...text].slice(0, SPECTATOR_CHAT_MAX_LEN).join("").trim();
}
function normalizeForDupCheck(text) {
  return String(text || "").normalize("NFC").toLocaleLowerCase("sv-SE").replace(/\s+/g, " ").trim();
}
function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function withBlobLock(store, lockKey, fn, { maxAttempts = 12 } = {}) {
  const token = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  let acquired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const nowMs = Date.now();
    let res;
    try {
      res = await store.setJSON(lockKey, { token, acquiredAt: nowMs, expiresAt: nowMs + LIVE_CHAT_LOCK_TTL_MS }, { onlyIfNew: true });
    } catch (e) {
      res = { modified: false };
    }
    if (res && res.modified === true) { acquired = true; break; }
    try {
      const existing = await store.get(lockKey, { type: "json" }).catch(() => null);
      if (existing && Number.isFinite(existing.expiresAt) && existing.expiresAt <= Date.now()) {
        await store.delete(lockKey).catch(() => {});
        continue;
      }
    } catch (e) {}
    await sleepMs(20 + Math.floor(Math.random() * 35));
  }
  if (!acquired) {
    const err = new Error("LOCK_BUSY");
    err.code = "LOCK_BUSY";
    throw err;
  }
  try {
    return await fn();
  } finally {
    try {
      const cur = await store.get(lockKey, { type: "json" }).catch(() => null);
      if (cur && cur.token === token) await store.delete(lockKey).catch(() => {});
    } catch (e) {}
  }
}
function rateLimitJson(error, retryAfterSec, code = "RATE_LIMITED") {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  return new Response(JSON.stringify({ ok: false, code, retryAfterSec: sec, error }), {
    status: 429,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(sec),
    },
  });
}
// Server-side per-user rate limit across ALL Live rooms (never exposed in any public response).
async function checkAndRecordSpectatorRateLimit(store, userSlug, text) {
  const rlKey = LIVE_CHAT_RL_PREFIX + userSlug;
  const lockKey = LIVE_CHAT_LOCK_PREFIX + "u-" + userSlug;
  const norm = normalizeForDupCheck(text);
  try {
    return await withBlobLock(store, lockKey, async () => {
      const nowMs = Date.now();
      const prev = await store.get(rlKey, { type: "json" }).catch(() => null);
      const rawTimes = prev && Array.isArray(prev.times) ? prev.times : [];
      const times = rawTimes.filter((t) => Number.isFinite(t) && nowMs - t < SPECTATOR_CHAT_WINDOW_MS);
      const lastAt = prev && Number.isFinite(prev.lastAt) ? prev.lastAt : (times.length ? times[times.length - 1] : 0);
      const lastNorm = prev && typeof prev.lastNorm === "string" ? prev.lastNorm : "";

      // 1. Cooldown between messages (3s)
      if (lastAt && nowMs - lastAt < SPECTATOR_CHAT_COOLDOWN_MS) {
        const waitSec = Math.ceil((SPECTATOR_CHAT_COOLDOWN_MS - (nowMs - lastAt)) / 1000);
        return {
          allowed: false,
          code: "RATE_LIMITED",
          retryAfterSec: waitSec,
          error: "Vänta " + waitSec + " sek innan du skickar nästa meddelande.",
        };
      }
      // 2. Rolling per-minute cap (max 10 per 60s across all Live rooms)
      if (times.length >= SPECTATOR_CHAT_MAX_PER_MINUTE) {
        const oldest = times[0];
        const waitSec = Math.max(1, Math.ceil((SPECTATOR_CHAT_WINDOW_MS - (nowMs - oldest)) / 1000));
        return {
          allowed: false,
          code: "RATE_LIMITED",
          retryAfterSec: waitSec,
          error: "Du skickar lite för snabbt – vänta en stund och försök igen.",
        };
      }
      // 3. Duplicate guard (no identical consecutive message within 60s)
      if (lastNorm && lastNorm === norm && lastAt && nowMs - lastAt < SPECTATOR_CHAT_DUP_WINDOW_MS) {
        const waitSec = Math.max(1, Math.ceil((SPECTATOR_CHAT_DUP_WINDOW_MS - (nowMs - lastAt)) / 1000));
        return {
          allowed: false,
          code: "DUPLICATE_MESSAGE",
          retryAfterSec: waitSec,
          error: "Du skickade precis samma meddelande. Skriv något nytt eller vänta en stund.",
        };
      }

      // Reserve slot atomically under the user lock
      const nextTimes = times.concat([nowMs]).slice(-SPECTATOR_CHAT_MAX_PER_MINUTE);
      await store.setJSON(rlKey, { times: nextTimes, lastAt: nowMs, lastNorm: norm });
      return { allowed: true };
    });
  } catch (e) {
    if (e && e.code === "LOCK_BUSY") {
      return {
        allowed: false,
        code: "RATE_LIMITED",
        retryAfterSec: 3,
        error: "Lugna dig lite – skicka ett meddelande i taget.",
      };
    }
    throw e;
  }
}
// POST { action: "spectator_chat", roomCode, text } – caller identity comes ONLY from the session cookie.
async function handleSpectatorChatPost(store, body, sessionUser, now) {
  const roomCode = cleanRoomCode(body && body.roomCode);
  if (roomCode.length < 4) return json({ ok: false, error: "Ogiltig rumskod." }, 400);
  const game = await store.get("games/" + roomCode, { type: "json" }).catch(() => null);
  if (!game || !isLiveGame(game)) return json({ ok: false, error: "Den här matchen är inte en live-match." }, 404);
  // Friends-only: checked before any rate-limit bookkeeping or write, so non-friends cannot post.
  if (!sessionUser || !sessionUser.slug) return json({ ok: false, code: "LOGIN_REQUIRED", error: LIVE_LOGIN_REQUIRED_MSG }, 401);
  if (isLiveMatchPlayer(sessionUser.slug, game)) return json({ ok: false, code: "PLAYER_NOT_SPECTATOR", error: LIVE_PLAYER_MSG }, 403);
  if (!(await canViewLiveMatch(sessionUser.slug, game))) return json({ ok: false, code: "FRIENDS_ONLY", error: LIVE_FRIENDS_ONLY_MSG }, 403);
  // Allowed while the match is played AND after it has finished, so spectators can react to the result.
  const text = cleanSpectatorChatText(body && body.text);
  if (!text) return json({ ok: false, error: "Skriv ett meddelande." }, 400);

  // Enforce per-user spam limits across all Live rooms using sessionUser.slug only.
  const rl = await checkAndRecordSpectatorRateLimit(store, sessionUser.slug, text);
  if (!rl.allowed) {
    return rateLimitJson(rl.error, rl.retryAfterSec, rl.code);
  }

  const avatar = await getAvatarsFor([sessionUser.slug]).then((a) => a[sessionUser.slug] || null).catch(() => null);
  const message = {
    id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
    fromSlug: sessionUser.slug,
    fromName: sessionUser.name,
    avatar,
    text,
    at: now,
  };
  const key = LIVE_CHAT_PREFIX + roomCode;
  const roomLockKey = LIVE_CHAT_LOCK_PREFIX + "r-" + roomCode;
  try {
    const messages = await withBlobLock(store, roomLockKey, async () => {
      const existing = await loadSpectatorChat(store, roomCode);
      const next = existing.concat([message]).slice(-SPECTATOR_CHAT_MAX_MESSAGES);
      await store.setJSON(key, { roomCode, messages: next, updatedAt: now });
      return next;
    }, { maxAttempts: 20 });
    return json({ ok: true, message, spectatorChat: messages, serverTime: new Date().toISOString() });
  } catch (e) {
    if (e && e.code === "LOCK_BUSY") {
      return json({ ok: false, error: "Många skriver samtidigt just nu. Försök igen om ett ögonblick." }, 429);
    }
    throw e;
  }
}

async function handlePublicLiveGet(store, url, viewer = null) {
  const action = url.searchParams.get("action");
  const spectateRoom = url.searchParams.get("spectate");
  const viewerSlug = (viewer && viewer.slug) || "";
  if (action === "list_live" || url.searchParams.get("live") === "1") {
    // Logged-out visitors never see any Live matches.
    if (!viewerSlug) return json({ ok: true, matches: [], loggedIn: false, friendsOnly: true, serverTime: new Date().toISOString() });
    const matches = await listLiveMatches(store, await makeLiveViewerFilter(viewerSlug));
    return json({ ok: true, matches, loggedIn: true, friendsOnly: true, serverTime: new Date().toISOString() });
  }
  if (spectateRoom !== null || action === "spectate") {
    const room = cleanRoomCode(spectateRoom !== null ? spectateRoom : url.searchParams.get("room"));
    if (room.length < 4) return json({ ok: false, error: "Ogiltig rumskod." }, 400);
    const game = await store.get("games/" + room, { type: "json" }).catch(() => null);
    // Only matches whose players opted into Live can be watched. Others look like "not found".
    if (!game || !isLiveGame(game)) return json({ ok: false, error: "Den här matchen är inte en live-match." }, 404);
    // Friends-only: login required, and only the players + friends of either player may watch.
    if (!viewerSlug) return json({ ok: false, code: "LOGIN_REQUIRED", error: LIVE_LOGIN_REQUIRED_MSG }, 401);
    if (isLiveMatchPlayer(viewerSlug, game)) return json({ ok: false, code: "PLAYER_NOT_SPECTATOR", error: LIVE_PLAYER_MSG }, 403);
    if (!(await canViewLiveMatch(viewerSlug, game))) return json({ ok: false, code: "FRIENDS_ONLY", error: LIVE_FRIENDS_ONLY_MSG }, 403);
    if (game.status === "playing") await enforceTurnTimeout(store, game);
    if (game.status === "finished") await syncLiveIndex(store, game);
    const av = await getAvatarsFor([game.host && game.host.slug, game.guest && game.guest.slug]).catch(() => null);
    // Spectator chat is only returned to viewers who may watch the match.
    const spectatorChat = await loadSpectatorChat(store, room);
    return json({ ok: true, match: spectatorView(game, av), spectatorChat, serverTime: new Date().toISOString() });
  }
  return null;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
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

function cleanRoomCode(raw) {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
}

// Word language: missing/unknown always means Swedish ("sv") for full backward compatibility.
export function cleanLang(raw) {
  return raw === "en" ? "en" : "sv";
}
export function gameLang(game) {
  return game && game.lang === "en" ? "en" : "sv";
}

// RB-63: bokstäver med accent räknas som grundbokstaven (é → e, ü → u …), men å, ä och ö
// behålls som egna svenska bokstäver (och avvisas därför med engelska ord).
function foldAccents(v) {
  return Array.from(String(v || "").normalize("NFC"), (ch) => (ch.charCodeAt(0) < 128 || "åäöÅÄÖ".includes(ch)) ? ch : ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "")).join("");
}
function cleanWord(raw, lang = "sv") {
  const w = foldAccents(String(raw || "").trim()).toLowerCase();
  if (!(lang === "en" ? /^[a-z]{4}$/ : /^[a-zåäö]{4}$/).test(w)) return null;
  if (new Set([...w]).size !== 4) return null;
  return w;
}

export function scoreGuess(secretWord, guessWord) {
  const s = secretWord.toLowerCase();
  const g = guessWord.toLowerCase();
  let exact = 0;
  const secretCount = {};
  const guessCount = {};
  for (let i = 0; i < 4; i++) {
    if (s[i] === g[i]) exact++;
    secretCount[s[i]] = (secretCount[s[i]] || 0) + 1;
    guessCount[g[i]] = (guessCount[g[i]] || 0) + 1;
  }
  let total = 0;
  for (const ch in guessCount) {
    total += Math.min(guessCount[ch], secretCount[ch] || 0);
  }
  return { total, exact, scoreText: `${total}-${exact}`, isPerfect: exact === 4 && total === 4 };
}

function getRole(game, slug) {
  if (!game || !slug) return null;
  if (game.host && game.host.slug === slug) return "host";
  if (game.guest && game.guest.slug === slug) return "guest";
  return null;
}

function computeStatusMeta(game, role) {
  const me = game[role];
  const oppRole = role === "host" ? "guest" : "host";
  const opp = game[oppRole];
  const oppName = (opp && opp.name) || "Motspelare";

  if (game.status === "finished") {
    return { myActionNeeded: false, statusLabel: "Match klar!", kind: "finished" };
  }
  if (!me.secret) {
    return { myActionNeeded: true, statusLabel: "Välj hemligt ord", kind: "action" };
  }
  if (!opp || !opp.slug) {
    return { myActionNeeded: false, statusLabel: "Väntar på att motståndaren går med", kind: "waiting" };
  }
  if (!opp.secret) {
    return { myActionNeeded: false, statusLabel: "Väntar på motståndare", kind: "waiting" };
  }
  if (me.solved || me.gaveUp) {
    return { myActionNeeded: false, statusLabel: "Väntar på " + oppName, kind: "waiting" };
  }
  if (game.turn === role || opp.solved || opp.gaveUp) {
    return { myActionNeeded: true, statusLabel: "Din tur!", kind: "action" };
  }
  return { myActionNeeded: false, statusLabel: "Väntar på " + oppName, kind: "waiting" };
}

// Compact, structured guess log entry: { word, right, rightPlace, at } (+ legacy fields kept for the UI)
export function logGuess(g) {
  if (!g || !g.word) return null;
  const right = Number.isFinite(g.total) ? g.total : Number(String(g.scoreText || "").split("-")[0]) || 0;
  const rightPlace = Number.isFinite(g.exact) ? g.exact : Number(String(g.scoreText || "").split("-")[1]) || 0;
  return { word: String(g.word).toUpperCase(), right, rightPlace, at: g.at || null };
}
function guessesForClient(list) {
  return (list || []).map((g) => Object.assign({}, g, logGuess(g) || {}));
}

// CRITICAL ANTI-CHEAT: never expose opponent's secret unless game is finished OR requester solved/gaveUp.
// (Solved = you already found that very word; gave up = the match is finished.)
// The explicit word-log field "secretWord" is ONLY set for the opponent once status === "finished".
export function sanitizeGameForPlayer(game, slug) {
  const role = getRole(game, slug);
  if (!role) return null;
  const oppRole = role === "host" ? "guest" : "host";
  const me = game[role];
  const opp = game[oppRole] || { slug: null, name: null, secret: null, guesses: [], solved: false, gaveUp: false, archived: false };
  const revealOppSecret = game.status === "finished" || !!me.solved || !!me.gaveUp;
  const meta = computeStatusMeta(game, role);

  return {
    roomCode: game.roomCode,
    matchId: game.matchId,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    status: game.status,
    turn: game.turn,
    finishedReason: game.finishedReason || null,
    finishedAt: game.finishedAt || null,
    forfeitBy: game.forfeitBy ? (game.forfeitBy === role ? "me" : "opponent") : null,
    turnStartedAt: game.turnStartedAt || null,
    isLive: isLiveGame(game),
    unranked: game.unranked === true,
    lang: gameLang(game),
    liveStartedAt: game.liveStartedAt || null,
    liveRequestBy: game.status === "playing" && !isLiveGame(game) ? (game.liveRequestBy || null) : null,
    liveRequestAt: game.status === "playing" && !isLiveGame(game) ? (game.liveRequestAt || null) : null,
    liveDeclinedBy: game.status === "playing" && !isLiveGame(game) ? (game.liveDeclinedBy || null) : null,
    liveDeclinedAt: game.status === "playing" && !isLiveGame(game) ? (game.liveDeclinedAt || null) : null,
    ...turnTiming(game),
    role,
    isMyTurn: game.status === "playing" && !me.solved && !me.gaveUp && (game.turn === role || !!opp.solved || !!opp.gaveUp),
    myActionNeeded: meta.myActionNeeded,
    statusLabel: meta.statusLabel,
    me: {
      slug: me.slug,
      name: me.name,
      secret: me.secret ? me.secret.toUpperCase() : null,
      secretWord: me.secret ? me.secret.toUpperCase() : null,
      guesses: guessesForClient(me.guesses),
      solved: !!me.solved,
      gaveUp: !!me.gaveUp,
      archived: !!me.archived,
    },
    chat: Array.isArray(game.chat) ? game.chat : [],
    opponent: {
      slug: opp.slug || null,
      name: opp.name || null,
      joined: Boolean(opp.slug && (oppRole === "host" || opp.joined !== false)),
      hasSecret: Boolean(opp.secret),
      secret: revealOppSecret && opp.secret ? opp.secret.toUpperCase() : null,
      secretWord: game.status === "finished" && opp.secret ? opp.secret.toUpperCase() : null,
      guesses: guessesForClient(opp.guesses),
      solved: !!opp.solved,
      gaveUp: !!opp.gaveUp,
    },
  };
}

// ----- Persistent chat per opponent pair -------------------------------------------------
// Each 2-player match keeps its own chat in its game document (g.chat, capped at 100) exactly as
// before. In addition, every message is mirrored into one log per pair of players,
// "pair-chat/<slugA>__<slugB>" (slugs sorted, capped at PAIR_CHAT_MAX), so the conversation with
// the same opponent carries over to later matches. The pair log is created lazily: the first time
// it is needed it is backfilled once from all existing games/ documents of that pair (including
// archived and older ones); after that every poll is a single blob read.
const PAIR_CHAT_PREFIX = "pair-chat/";
const PAIR_CHAT_MAX = 200;

export function pairChatKey(game) {
  const a = game && game.host && game.host.slug;
  const b = game && game.guest && game.guest.slug;
  if (!a || !b) return null;
  return PAIR_CHAT_PREFIX + [String(a), String(b)].sort().join("__");
}

// Pair-log entry: same fields as a room chat message (+ roomCode it was sent in).
function toPairMessage(m, roomCode) {
  if (!m || typeof m !== "object") return null;
  return {
    id: m.id || null,
    fromSlug: m.fromSlug || null,
    fromName: m.fromName || null,
    text: typeof m.text === "string" ? m.text : "",
    at: m.at || null,
    roomCode: m.roomCode || roomCode || null,
  };
}

function mergePairMessages(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || typeof m !== "object") continue;
      if (m.id) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
      }
      out.push(m);
    }
  }
  out.sort((x, y) => String(x.at || "").localeCompare(String(y.at || "")));
  return out.length > PAIR_CHAT_MAX ? out.slice(-PAIR_CHAT_MAX) : out;
}

async function backfillPairChat(store, key) {
  const keys = await listAllKeys(store, "games/");
  const docs = await Promise.all(keys.map((k) => store.get(k, { type: "json" }).catch(() => null)));
  const lists = [];
  for (const g of docs) {
    if (!g || pairChatKey(g) !== key || !Array.isArray(g.chat)) continue;
    lists.push(g.chat.map((m) => toPairMessage(m, g.roomCode)).filter(Boolean));
  }
  return mergePairMessages(...lists);
}

// Returns the pair log messages (creating the log once via backfill). Never throws.
async function loadPairChat(store, game) {
  const key = pairChatKey(game);
  if (!key) return [];
  try {
    const doc = await store.get(key, { type: "json" });
    if (doc && Array.isArray(doc.messages)) return doc.messages;
    const messages = await backfillPairChat(store, key);
    await store.setJSON(key, { messages, backfilledAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    return messages;
  } catch (e) {
    console.error("pair chat load failed", e);
    return [];
  }
}

// Mirror a newly sent room message into the pair log. Never throws.
async function appendPairChat(store, game, message) {
  const key = pairChatKey(game);
  if (!key || !message) return;
  try {
    const existing = await loadPairChat(store, game);
    const messages = mergePairMessages(existing, [toPairMessage(message, game.roomCode)]);
    await store.setJSON(key, { messages, updatedAt: new Date().toISOString() });
  } catch (e) {
    console.error("pair chat append failed", e);
  }
}

// Sanitized game view + chatHistory (messages from EARLIER matches between the same two players).
// g.chat stays exactly the current room's messages, so unread counts and old clients are unaffected.
async function gameViewForPlayer(store, game, slug) {
  const safe = sanitizeGameForPlayer(game, slug);
  if (!safe) return null;
  let history = [];
  try {
    if (pairChatKey(game)) {
      const all = await loadPairChat(store, game);
      const currentIds = new Set((safe.chat || []).map((m) => m && m.id).filter(Boolean));
      history = all.filter((m) => m && m.roomCode !== game.roomCode && !(m.id && currentIds.has(m.id)));
    }
  } catch (e) {
    console.error("pair chat view failed", e);
    history = [];
  }
  safe.chatHistory = history;
  return safe;
}

function summarizeGameForPlayer(game, role) {
  const oppRole = role === "host" ? "guest" : "host";
  const me = game[role];
  const opp = game[oppRole] || {};
  const meta = computeStatusMeta(game, role);
  return {
    roomCode: game.roomCode,
    matchId: game.matchId,
    role,
    opponentName: opp.name || null,
    opponentSlug: opp.slug || null,
    status: game.status,
    myActionNeeded: meta.myActionNeeded,
    statusLabel: meta.statusLabel,
    statusKind: meta.kind,
    myGuesses: (me.guesses || []).length,
    oppGuesses: (opp.guesses || []).length,
    mySolved: !!me.solved,
    oppSolved: !!opp.solved,
    myGaveUp: !!me.gaveUp,
    oppGaveUp: !!opp.gaveUp,
    updatedAt: game.updatedAt,
    finishedAt: game.finishedAt || null,
    finishedReason: game.finishedReason || null,
    forfeitBy: game.forfeitBy ? (game.forfeitBy === role ? "me" : "opponent") : null,
    isLive: isLiveGame(game),
    unranked: game.unranked === true,
    lang: gameLang(game),
    ...turnTiming(game),
  };
}

async function listAllKeys(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) {
    for (const b of page.blobs) keys.push(b.key);
  }
  return keys;
}


// Scoreboard points must never depend on a game still being in someone's match list.
// When a game is finished, persist its result to the scoreboard store (idempotent by matchId),
// exactly like the manual "Spara resultat" button (same matchId -> no duplicates).
async function recordFinishedMatch(game) {
  try {
    if (!game || game.status !== "finished" || !game.matchId) return;
    // Unranked ("Orankad") matches never reach the scoreboard: no points, no wins, no Glicko-2 rating.
    if (game.unranked === true) return;
    const host = game.host;
    const guest = game.guest;
    if (!host || !host.slug || !guest || !guest.slug) return;
    const sb = getStore({ name: "scoreboard", consistency: "strong" });
    const mkey = "matches/" + String(game.matchId).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
    const existing = await sb.get(mkey, { type: "json" }).catch(() => null);
    if (existing) return;
    const solvedA = !!host.solved;
    const solvedB = !!guest.solved;
    const guessesA = (host.guesses || []).length;
    const guessesB = (guest.guesses || []).length;
    const gaveUpA = !!host.gaveUp;
    const gaveUpB = !!guest.gaveUp;
    const scored = calculateMatchPoints(guessesA, solvedA, guessesB, solvedB, gaveUpA, gaveUpB);
    const record = {
      matchId: game.matchId,
      createdAt: game.updatedAt || new Date().toISOString(),
      playerA: { slug: host.slug, name: host.name || host.slug, guesses: guessesA, solved: solvedA, gaveUp: gaveUpA, points: scored.a.total, outcome: scored.a.outcome, breakdown: scored.a },
      playerB: { slug: guest.slug, name: guest.name || guest.slug, guesses: guessesB, solved: solvedB, gaveUp: gaveUpB, points: scored.b.total, outcome: scored.b.outcome, breakdown: scored.b },
      autoRecorded: true,
      timeControl: cleanTimeControl(game.timeControl),
      ...(gameLang(game) === "en" ? { lang: "en" } : {}),
      // Compact word log (for "Matchlogg" history + future anti-collusion checks, e.g. repeated 4-4 on guess 1–2)
      secretWordA: host.secret ? String(host.secret).toUpperCase() : null,
      secretWordB: guest.secret ? String(guest.secret).toUpperCase() : null,
      guessesA: (host.guesses || []).map(logGuess).filter(Boolean).map(({ word, right, rightPlace }) => ({ word, right, rightPlace })),
      guessesB: (guest.guesses || []).map(logGuess).filter(Boolean).map(({ word, right, rightPlace }) => ({ word, right, rightPlace })),
    };
    await sb.setJSON(mkey, record, { onlyIfNew: true });
  } catch (e) {
    console.error("recordFinishedMatch failed", e);
  }
}

// Cheap, non-mutating check used to decide whether the match lock is needed at all.
function isTurnTimeoutDue(game, nowMs = Date.now()) {
  if (!game || game.status !== "playing") return false;
  // Deep copy: applyTurnTimeoutIfExpired mutates game[role].gaveUp.
  const copy = JSON.parse(JSON.stringify(game));
  return applyTurnTimeoutIfExpired(copy, nowMs);
}

// alreadyLocked = true: the caller holds the per-match lock for this room (mutating POST actions).
// alreadyLocked = false (default): read paths (GET room/list, spectate, list_live) and onExpired
// callbacks. They only take the match lock if a timeout is actually due, then re-read the match
// under the lock so a concurrent move is never overwritten by a stale copy. If the lock stays busy
// the timeout is simply persisted by a later request.
async function enforceTurnTimeout(store, game, nowMs = Date.now(), { alreadyLocked = false } = {}) {
  if (alreadyLocked || !game || !game.roomCode) return await persistTurnTimeoutIfExpired(store, game, nowMs);
  if (!isTurnTimeoutDue(game, nowMs)) return false;
  const release = await acquireMatchLock(store, game.roomCode);
  if (!release) return false;
  try {
    const fresh = await store.get("games/" + game.roomCode, { type: "json" }).catch(() => null);
    if (!fresh) return false;
    const done = await persistTurnTimeoutIfExpired(store, fresh, nowMs);
    // Hand the caller the latest stored state (timed out now, or changed by someone else).
    for (const k of Object.keys(game)) delete game[k];
    Object.assign(game, fresh);
    return done;
  } finally {
    await release();
  }
}

// POST actions on an existing match that may write games/<roomCode>.
const LOCKING_MATCH_ACTIONS = new Set([
  "join", "set_secret", "guess", "give_up",
  "request_live", "accept_live", "decline_live", "cancel_live_request",
  "chat", "archive",
]);

async function persistTurnTimeoutIfExpired(store, game, nowMs = Date.now()) {
  if (!applyTurnTimeoutIfExpired(game, nowMs)) return false;
  try { await saveGame(store, "games/" + game.roomCode, game); } catch (e) { console.error("timeout persist failed", e); }
  await clearActivePairRef(store, game);
  await recordFinishedMatch(game);
  return true;
}

export default async (req) => {
  const store = getStore(STORE);

  if (req.method === "GET") {
    try {
      const url = new URL(req.url);
      // Live spectator endpoints: ?action=list_live and ?spectate=ROOM (friends-only; session optional for list)
      if (url.searchParams.get("action") === "list_live" || url.searchParams.get("live") === "1"
          || url.searchParams.has("spectate") || url.searchParams.get("action") === "spectate") {
        const liveViewer = await getSessionUser(req).catch(() => null);
        const res = await handlePublicLiveGet(store, url, liveViewer);
        if (res) return res;
      }
      const roomParam = cleanRoomCode(url.searchParams.get("room"));
      const requestedSlug = slugify(url.searchParams.get("player"));
      const sessionUser = await getSessionUser(req);
      if (!sessionUser) {
        if (requestedSlug && await isAccountProtected(requestedSlug)) {
          return json({ ok: false, error: "Logga in för att använda det här kontot." }, 401);
        }
        return json({ ok: false, error: "Logga in för att spela online." }, 401);
      }
      const playerSlug = sessionUser.slug;

      if (roomParam) {
        if (!playerSlug) return json({ ok: false, error: "Saknar spelarnamn." }, 400);
        const game = await store.get("games/" + roomParam, { type: "json" }).catch(() => null);
        if (!game) return json({ ok: false, error: "Matchen hittades inte." }, 404);
        if (getRole(game, playerSlug)) await enforceTurnTimeout(store, game);
        const safe = await gameViewForPlayer(store, game, playerSlug);
        if (!safe) return json({ ok: false, error: "Du är inte med i denna match." }, 403);
        const av = await getAvatarsFor([safe.me && safe.me.slug, safe.opponent && safe.opponent.slug]);
        if (safe.me) safe.me.avatar = avatarValue(av, safe.me.slug);
        if (safe.opponent) safe.opponent.avatar = avatarValue(av, safe.opponent.slug);
        return json({ ok: true, game: safe, serverTime: new Date().toISOString() });
      }

      if (playerSlug) {
        const keys = await listAllKeys(store, "games/");
        if (!keys.length) return json({ ok: true, games: [], serverTime: new Date().toISOString() });
        const docs = await Promise.all(keys.map((k) => store.get(k, { type: "json" }).catch(() => null)));
        const cutoff = Date.now() - MAX_AGE_MS;
        const summaries = [];
        for (const g of docs) {
          if (!g || !g.roomCode) continue;
          if (isUnansweredInvite(g)) continue;
          const ts = Date.parse(g.updatedAt || g.createdAt || "");
          if (isFinite(ts) && ts < cutoff) continue;
          const role = getRole(g, playerSlug);
          if (!role) continue;
          await enforceTurnTimeout(store, g);
          // Backfill: finished matches that were never saved (e.g. removed from the list before
          // "Spara resultat") get recorded on the scoreboard. Idempotent by matchId.
          if (g.status === "finished") await recordFinishedMatch(g);
          if (g[role] && g[role].archived) continue;
          summaries.push(summarizeGameForPlayer(g, role));
        }
        summaries.sort((a, b) => {
          if (a.myActionNeeded !== b.myActionNeeded) return a.myActionNeeded ? -1 : 1;
          const aFin = a.status === "finished" ? 1 : 0;
          const bFin = b.status === "finished" ? 1 : 0;
          if (aFin !== bFin) return aFin - bFin;
          return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });
        const oppAv = await getAvatarsFor(summaries.map((x) => x.opponentSlug));
        for (const x of summaries) x.opponentAvatar = avatarValue(oppAv, x.opponentSlug);
        return json({ ok: true, games: summaries, serverTime: new Date().toISOString() });
      }

      return json({ ok: false, error: "Ange player eller room." }, 400);
    } catch (e) {
      console.error("games GET failed", e);
      return json({ ok: false, error: "Kunde inte hämta matcher." }, 500);
    }
  }

  if (req.method === "POST") {
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ ok: false, error: "Ogiltig JSON." }, 400);
    }
    const action = body && body.action;
    const now = new Date().toISOString();
    const sessionUser = await getSessionUser(req);
    if (!sessionUser) {
      const requestedSlug = slugify((body && (body.hostName || body.playerName)) || "");
      if (requestedSlug && await isAccountProtected(requestedSlug)) {
        return json({ ok: false, error: "Logga in för att använda det här kontot." }, 401);
      }
      return json({ ok: false, error: "Logga in för att spela online." }, 401);
    }

    let releaseMatchLock = null;
    try {
      // Spectator chat: logged-in players and friends of either player may write.
      // Handled before the "Du är inte med i denna match" check and never touches games/<roomCode>.
      if (action === "spectator_chat") return await handleSpectatorChatPost(store, body, sessionUser, now);

      if (action === "create") {
        const roomCode = cleanRoomCode(body.roomCode);
        const hostName = sessionUser.name;
        if (roomCode.length < 4 || !hostName) return json({ ok: false, error: "Ogiltig rumskod eller spelarnamn." }, 400);
        const hostSlug = sessionUser.slug;
        const invitedSlug = body.invitedSlug ? slugify(body.invitedSlug) : null;
        const invitedName = body.invitedName ? cleanName(body.invitedName) : null;
        if (invitedSlug && invitedSlug === hostSlug) {
          return json({ ok: false, error: "Du kan inte spela mot dig själv." }, 400);
        }
        const matchId = String(body.matchId || ("m-" + roomCode + "-" + Date.now().toString(36))).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
        const timeControl = cleanTimeControl(body.timeControl);
        const turnTimeLimitMs = timeControl === "blitz10" ? BLITZ_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS;
        // Snabbmatch is always Live (any isLive flag from older clients is ignored).
        // Vanlig match is not Live at creation; both players can still agree to go Live mid-match.
        const isLive = timeControl === "blitz10";
        // "Orankad match": opt-in per challenge, default false (ranked) for full backward compatibility.
        const unranked = body.unranked === true;
        // Word language: only English games carry a lang field; Swedish games stay exactly as before.
        const lang = cleanLang(body.lang);

        const game = {
          isLive,
          unranked,
          ...(lang === "en" ? { lang: "en" } : {}),
          roomCode,
          matchId,
          timeControl,
          turnTimeLimitMs,
          createdAt: now,
          updatedAt: now,
          status: invitedSlug ? "setup" : "waiting_guest",
          turn: "host",
          chat: [],
          host: { slug: hostSlug, name: hostName, secret: null, guesses: [], solved: false, gaveUp: false, archived: false },
          guest: {
            slug: invitedSlug || null,
            name: invitedName || null,
            joined: false,
            secret: null,
            guesses: [],
            solved: false,
            gaveUp: false,
            archived: false,
          },
        };
        if (invitedSlug) {
          try {
            const out = await withPairLock(store, hostSlug, invitedSlug, async () => {
              const existing = await findOngoingMatchForPair(store, hostSlug, invitedSlug, {
                onExpired: (gm) => enforceTurnTimeout(store, gm),
              });
              if (existing) {
                return {
                  ok: true,
                  alreadyOngoing: true,
                  existingRoomCode: existing.roomCode,
                  game: await gameViewForPlayer(store, existing, hostSlug),
                };
              }
              const created = await createGameRoom(store, roomCode, game);
              if (!created) return { ok: false, error: ROOM_EXISTS_ERROR, roomExists: true, status: 409 };
              await setActivePairRef(store, game);
              return { ok: true, game: await gameViewForPlayer(store, game, hostSlug) };
            });
            if (out && out.status === 409) return json({ ok: false, error: out.error, roomExists: true }, 409);
            return json(out);
          } catch (e) {
            if (e && e.code === "PAIR_LOCK_BUSY") return json({ ok: false, error: e.message }, 409);
            throw e;
          }
        }
        const created = await createGameRoom(store, roomCode, game);
        if (!created) return json({ ok: false, error: ROOM_EXISTS_ERROR, roomExists: true }, 409);
        return json({ ok: true, game: await gameViewForPlayer(store, game, hostSlug) });
      }

      const roomCode = cleanRoomCode(body.roomCode);
      const playerName = sessionUser.name;
      if (roomCode.length < 4 || !playerName) return json({ ok: false, error: "Ogiltig rumskod eller spelarnamn." }, 400);
      const playerSlug = sessionUser.slug;
      const key = "games/" + roomCode;
      let game = await store.get(key, { type: "json" }).catch(() => null);
      if (!game) return json({ ok: false, error: "Hittade ingen match med den koden." }, 404);

      // Per-match lock: every action that reads-modifies-writes games/<roomCode> runs exclusively,
      // and the match is re-read under the lock so it always works on the latest stored state.
      if (LOCKING_MATCH_ACTIONS.has(action)) {
        releaseMatchLock = await acquireMatchLock(store, roomCode);
        if (!releaseMatchLock) {
          return json({ ok: false, code: "MATCH_LOCK_BUSY", error: MATCH_LOCK_BUSY_MSG }, 409);
        }
        game = await store.get(key, { type: "json" }).catch(() => null);
        if (!game) return json({ ok: false, error: "Hittade ingen match med den koden." }, 404);
      }

      if ((action === "guess" || action === "give_up") && getRole(game, playerSlug)) {
        if (await enforceTurnTimeout(store, game, Date.now(), { alreadyLocked: true })) {
          // Too late: the 48h window ran out before this move arrived -> no guess accepted
          return json({ ok: true, timedOut: true, game: await gameViewForPlayer(store, game, playerSlug) });
        }
      }

      if (action === "join") {
        if (game.host && game.host.slug === playerSlug) {
          game.host.name = playerName;
          game.host.archived = false;
          game.updatedAt = now;
          await saveGame(store, key, game);
          return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
        }
        if (game.guest && game.guest.slug && game.guest.slug !== playerSlug) {
          return json({ ok: false, error: "Den här matchen är redan full." }, 403);
        }
        const hostSlugForJoin = game.host && game.host.slug;
        try {
          const joinOut = await withPairLock(store, hostSlugForJoin, playerSlug, async () => {
            const fresh = await store.get(key, { type: "json" }).catch(() => null);
            if (!fresh) return { status: 404, body: { ok: false, error: "Hittade ingen match med den koden." } };
            if (fresh.guest && fresh.guest.slug && fresh.guest.slug !== playerSlug) {
              return { status: 403, body: { ok: false, error: "Den här matchen är redan full." } };
            }
            const wasUnanswered = isUnansweredInvite(fresh);
            const alreadyJoined = !!(fresh.guest && fresh.guest.slug === playerSlug) && !wasUnanswered;
            if (!alreadyJoined && hostSlugForJoin && hostSlugForJoin !== playerSlug) {
              const existing = await findOngoingMatchForPair(store, hostSlugForJoin, playerSlug, {
                excludeRoomCode: roomCode,
                onExpired: (gm) => enforceTurnTimeout(store, gm),
              });
              if (existing) {
                const oppName = (fresh.host && fresh.host.name) || "den här spelaren";
                return {
                  status: 409,
                  body: {
                    ok: false,
                    code: "ALREADY_PLAYING",
                    existingRoomCode: existing.roomCode,
                    opponentName: oppName,
                    error: "Du har redan en match igång mot " + oppName + ".",
                  },
                };
              }
            }
            fresh.guest = {
              slug: playerSlug,
              name: playerName,
              joined: true,
              secret: (fresh.guest && fresh.guest.secret) || null,
              guesses: (fresh.guest && fresh.guest.guesses) || [],
              solved: Boolean(fresh.guest && fresh.guest.solved),
              gaveUp: Boolean(fresh.guest && fresh.guest.gaveUp),
              archived: false,
            };
            if (wasUnanswered && fresh.host) {
              fresh.host.archived = false;
            }
            if (fresh.status === "waiting_guest") {
              fresh.status = (fresh.host.secret && fresh.guest.secret) ? "playing" : "setup";
            }
            fresh.updatedAt = now;
            await saveGame(store, key, fresh);
            if (fresh.status !== "finished") await setActivePairRef(store, fresh);
            return { status: 200, body: { ok: true, game: await gameViewForPlayer(store, fresh, playerSlug) } };
          });
          return json(joinOut.body, joinOut.status);
        } catch (e) {
          if (e && e.code === "PAIR_LOCK_BUSY") return json({ ok: false, error: e.message }, 409);
          throw e;
        }
      }

      const role = getRole(game, playerSlug);
      if (!role) return json({ ok: false, error: "Du är inte med i denna match." }, 403);
      const oppRole = role === "host" ? "guest" : "host";
      const me = game[role];
      const opp = game[oppRole];

      if (action === "set_secret") {
        if (game.status === "finished") return json({ ok: false, error: "Matchen är redan slut." }, 400);
        if (me.secret) return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
        const word = cleanWord(body.secret, gameLang(game));
        if (!word) return json({ ok: false, error: gameLang(game) === "en" ? "Ordet måste vara 4 unika engelska bokstäver (A–Z)." : "Ordet måste vara 4 unika svenska bokstäver." }, 400);
        // RB-69: vardaglig slang får bara användas som gissning, aldrig som hemligt ord.
        if (gameLang(game) !== "en" && SHARED_GUESS_ONLY.includes(word)) return json({ ok: false, error: "Det ordet kan bara användas som gissning, inte som hemligt ord." }, 400);
        if (role === "guest" && isUnansweredInvite(game) && game.host && game.host.slug && game.host.slug !== playerSlug) {
          try {
            const secretOut = await withPairLock(store, game.host.slug, playerSlug, async () => {
              const fresh = await store.get(key, { type: "json" }).catch(() => null);
              if (!fresh) return { status: 404, body: { ok: false, error: "Hittade ingen match med den koden." } };
              if (fresh.status === "finished") return { status: 400, body: { ok: false, error: "Matchen är redan slut." } };
              if (isUnansweredInvite(fresh)) {
                const existing = await findOngoingMatchForPair(store, fresh.host.slug, playerSlug, {
                  excludeRoomCode: roomCode,
                  onExpired: (gm) => enforceTurnTimeout(store, gm),
                });
                if (existing) {
                  const oppName = (fresh.host && fresh.host.name) || "den här spelaren";
                  return {
                    status: 409,
                    body: {
                      ok: false,
                      code: "ALREADY_PLAYING",
                      existingRoomCode: existing.roomCode,
                      opponentName: oppName,
                      error: "Du har redan en match igång mot " + oppName + ".",
                    },
                  };
                }
              }
              fresh.guest.secret = word;
              fresh.guest.name = playerName;
              fresh.guest.joined = true;
              fresh.guest.archived = false;
              if (fresh.host) fresh.host.archived = false;
              if (fresh.host && fresh.host.secret && fresh.guest.secret) {
                fresh.status = "playing";
                if (!fresh.startedAt) fresh.startedAt = now;
                fresh.turn = "host";
                fresh.turnStartedAt = now;
                fresh.turnDeadline = Date.parse(now) + gameTurnTimeoutMs(fresh);
              } else {
                fresh.status = "setup";
              }
              fresh.updatedAt = now;
              await saveGame(store, key, fresh);
              await setActivePairRef(store, fresh);
              return { status: 200, body: { ok: true, game: await gameViewForPlayer(store, fresh, playerSlug) } };
            });
            return json(secretOut.body, secretOut.status);
          } catch (e) {
            if (e && e.code === "PAIR_LOCK_BUSY") return json({ ok: false, error: e.message }, 409);
            throw e;
          }
        }
        me.secret = word;
        me.name = playerName;
        if (role === "guest") me.joined = true;
        if (game.host.secret && game.guest && game.guest.secret) {
          game.status = "playing";
          if (!game.startedAt) game.startedAt = now;
          game.turn = "host";
          game.turnStartedAt = now;
          game.turnDeadline = Date.parse(now) + gameTurnTimeoutMs(game);
        } else if (game.guest && game.guest.slug) {
          game.status = "setup";
        }
        game.updatedAt = now;
        await saveGame(store, key, game);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "guess") {
        if (game.status !== "playing") return json({ ok: false, error: "Matchen har inte börjat än." }, 400);
        if (me.solved || me.gaveUp) return json({ ok: false, error: "Du har redan avslutat din del av matchen." }, 400);
        const canGuess = game.turn === role || opp.solved || opp.gaveUp;
        if (!canGuess) return json({ ok: false, error: "Det är motståndarens tur just nu." }, 409);
        const word = cleanWord(body.guess, gameLang(game));
        if (!word) return json({ ok: false, error: "Ogiltig gissning." }, 400);
        if (!opp || !opp.secret) return json({ ok: false, error: "Motståndaren har inte valt ord än." }, 400);

        const scored = scoreGuess(opp.secret, word);
        me.guesses = me.guesses || [];
        me.guesses.push({
          word: word.toUpperCase(),
          total: scored.total,
          exact: scored.exact,
          scoreText: scored.scoreText,
          isPerfect: scored.isPerfect,
          at: now,
        });
        if (scored.isPerfect) me.solved = true;

        if ((me.solved || me.gaveUp) && (opp.solved || opp.gaveUp)) {
          game.status = "finished";
        } else if (me.solved || me.gaveUp) {
          game.turn = oppRole;
        } else if (!opp.solved && !opp.gaveUp) {
          game.turn = oppRole;
        } else {
          // Opponent already finished -> keep turn on me so I can finish guessing
          game.turn = role;
        }
        if (game.status === "playing") {
          game.turnStartedAt = now;
          game.turnDeadline = Date.parse(now) + gameTurnTimeoutMs(game);
        } else {
          game.finishedAt = now;
          game.turnDeadline = null;
        }
        game.updatedAt = now;
        await saveGame(store, key, game);
        if (game.status === "finished") { await clearActivePairRef(store, game); await recordFinishedMatch(game); }
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "give_up") {
        if (game.status === "finished") return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
        // "Ge upp" is a forfeit: the match ends right away and the opponent gets the win
        // (or their normal result if they already solved). recordFinishedMatch() below books it.
        me.gaveUp = true;
        game.status = "finished";
        game.finishedAt = now;
        game.finishedReason = opp && opp.solved ? "solved_then_gave_up" : "forfeit";
        game.forfeitBy = role;
        game.updatedAt = now;
        await saveGame(store, key, game);
        if (game.status === "finished") { await clearActivePairRef(store, game); await recordFinishedMatch(game); }
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "request_live") {
        if (game.status === "playing") await enforceTurnTimeout(store, game, Date.now(), { alreadyLocked: true });
        if (game.status !== "playing") return json({ ok: false, error: "Matchen måste vara igång för att gå Live." }, 400);
        if (!opp || !opp.slug) return json({ ok: false, error: "Motståndaren har inte gått med i matchen än." }, 400);
        if (isLiveGame(game)) return json({ ok: false, error: "Matchen är redan Live." }, 400);
        if (game.liveRequestBy && game.liveRequestBy === opp.slug) {
          // Both players asked for Live -> mutual consent, activate immediately!
          game.isLive = true;
          game.liveStartedAt = now;
          delete game.liveRequestBy;
          delete game.liveRequestAt;
          delete game.liveDeclinedBy;
          delete game.liveDeclinedAt;
        } else {
          game.liveRequestBy = playerSlug;
          game.liveRequestAt = now;
          delete game.liveDeclinedBy;
          delete game.liveDeclinedAt;
        }
        game.updatedAt = now;
        await saveGame(store, key, game);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "accept_live") {
        if (game.status === "playing") await enforceTurnTimeout(store, game, Date.now(), { alreadyLocked: true });
        if (game.status !== "playing") return json({ ok: false, error: "Matchen måste vara igång för att gå Live." }, 400);
        if (isLiveGame(game)) return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
        if (!opp || !opp.slug || game.liveRequestBy !== opp.slug) {
          return json({ ok: false, error: "Det finns ingen Live-förfrågan från motståndaren att godkänna." }, 400);
        }
        game.isLive = true;
        game.liveStartedAt = now;
        delete game.liveRequestBy;
        delete game.liveRequestAt;
        delete game.liveDeclinedBy;
        delete game.liveDeclinedAt;
        game.updatedAt = now;
        await saveGame(store, key, game);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "decline_live") {
        if (game.status !== "playing") return json({ ok: false, error: "Matchen är inte igång." }, 400);
        if (isLiveGame(game)) return json({ ok: false, error: "Matchen är redan Live." }, 400);
        if (!opp || !opp.slug || game.liveRequestBy !== opp.slug) {
          return json({ ok: false, error: "Det finns ingen Live-förfrågan från motståndaren att avböja." }, 400);
        }
        delete game.liveRequestBy;
        delete game.liveRequestAt;
        game.liveDeclinedBy = playerSlug;
        game.liveDeclinedAt = now;
        game.updatedAt = now;
        await saveGame(store, key, game);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "cancel_live_request") {
        if (game.status !== "playing") return json({ ok: false, error: "Matchen är inte igång." }, 400);
        if (isLiveGame(game)) return json({ ok: false, error: "Matchen är redan Live." }, 400);
        if (game.liveRequestBy !== playerSlug) {
          return json({ ok: false, error: "Du har ingen aktiv Live-förfrågan att ångra." }, 400);
        }
        delete game.liveRequestBy;
        delete game.liveRequestAt;
        game.updatedAt = now;
        await saveGame(store, key, game);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "chat") {
        let text = typeof body.text === "string" ? body.text : "";
        text = text.normalize("NFC").replace(/[ ---]/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        text = [...text].slice(0, 500).join("").trim();
        if (!text) return json({ ok: false, error: "Skriv ett meddelande." }, 400);
        game.chat = Array.isArray(game.chat) ? game.chat : [];
        game.chat.push({
          id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
          fromSlug: playerSlug,
          fromName: playerName,
          text,
          at: now,
        });
        if (game.chat.length > 100) game.chat = game.chat.slice(-100);
        game.updatedAt = now;
        await saveGame(store, key, game);
        // Also keep the message in the per-opponent log so it survives into later matches.
        await appendPairChat(store, game, game.chat[game.chat.length - 1]);
        return json({ ok: true, game: await gameViewForPlayer(store, game, playerSlug) });
      }

      if (action === "archive") {
        // Anti-abuse: an ongoing match can never be hidden – otherwise a player could dodge a loss
        // and deny the opponent their points. Only finished matches, or an invite nobody joined yet,
        // may be removed from the list.
        const opponentJoined = !!(game.guest && game.guest.slug) && !isUnansweredInvite(game);
        if (game.status !== "finished" && opponentJoined) {
          return json({ ok: false, error: "Pågående matcher kan inte tas bort. Spela klart eller ge upp i matchen." }, 400);
        }
        // Make sure a finished match is on the scoreboard BEFORE it leaves the player's list.
        if (game.status === "finished") await recordFinishedMatch(game);
        me.archived = true;
        game.updatedAt = now;
        // Only hide the game from THIS player's list. Never delete the game document,
        // so results/history can never be lost for the scoreboard or the opponent.
        await saveGame(store, key, game);
        return json({ ok: true, archived: true });
      }

      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    } catch (e) {
      console.error("games POST failed", e);
      return json({ ok: false, error: "Kunde inte uppdatera matchen." }, 500);
    } finally {
      // Released on success, validation errors and exceptions alike; only if still owned by us.
      if (releaseMatchLock) await releaseMatchLock();
    }
  }

  return json({ ok: false, error: "Metoden stöds inte." }, 405);
};

export const config = { path: "/api/games", method: ["GET", "POST"] };
