// Shared per-pair concurrency lock and one-ongoing-match-per-pair enforcement.
// Uses @netlify/blobs conditional writes (onlyIfNew: true) with strong consistency.

const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const LOCK_TTL_MS = 10 * 1000;
const NORMAL_TIMEOUT_MS = 48 * 60 * 60 * 1000;
const BLITZ_TIMEOUT_MS = 10 * 60 * 1000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function canonicalPairKey(slugA, slugB) {
  const a = String(slugA || "").trim();
  const b = String(slugB || "").trim();
  if (!a || !b || a === b) return null;
  return a < b ? (a + "__" + b) : (b + "__" + a);
}

export function pairLockKey(slugA, slugB) {
  const pk = canonicalPairKey(slugA, slugB);
  return pk ? ("pair-locks/" + pk) : null;
}

export function pairActiveKey(slugA, slugB) {
  const pk = canonicalPairKey(slugA, slugB);
  return pk ? ("pair-active/" + pk) : null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function gamePairKey(game) {
  if (!game || !game.host || !game.host.slug || !game.guest || !game.guest.slug) return null;
  return canonicalPairKey(game.host.slug, game.guest.slug);
}

function gameTurnLimitMs(game) {
  if (game && game.timeControl === "blitz10") return BLITZ_TIMEOUT_MS;
  if (game && Number.isFinite(game.turnTimeLimitMs) && game.turnTimeLimitMs > 0) return game.turnTimeLimitMs;
  return NORMAL_TIMEOUT_MS;
}

function isTimedOut(game, nowMs = Date.now()) {
  if (!game || game.status !== "playing") return false;
  let deadline = Number.isFinite(game.turnDeadline) ? game.turnDeadline : NaN;
  if (!Number.isFinite(deadline)) {
    const start = Date.parse(game.turnStartedAt || game.updatedAt || game.createdAt || "");
    if (!Number.isFinite(start)) return false;
    deadline = start + gameTurnLimitMs(game);
  }
  return nowMs >= deadline;
}

/**
 * True ONLY for an unanswered direct invite ("ghost" match created before acceptance):
 * - not finished, cancelled, or playing
 * - not a random-matchmaking game (created with both players)
 * - has an invited guest (guest.slug set) whose `joined` is explicitly `false`
 *   (missing `joined` is treated as joined for backwards compatibility)
 * - guest shows no activity (no secret, no guesses, not solved, not gaveUp)
 */
export function isUnansweredInvite(game) {
  if (!game || typeof game !== "object") return false;
  if (game.status === "finished" || game.status === "cancelled" || game.status === "playing") return false;
  if (game.random === true) return false;
  const guest = game.guest;
  if (!guest || !guest.slug) return false;
  if (guest.joined !== false) return false;
  if (guest.secret) return false;
  if (Array.isArray(guest.guesses) && guest.guesses.length > 0) return false;
  if (guest.solved || guest.gaveUp) return false;
  return true;
}

export function isOngoingGameForPair(game, pairKey, nowMs = Date.now()) {
  if (!game || !game.roomCode) return false;
  if (game.status === "finished" || game.status === "cancelled") return false;
  if (isUnansweredInvite(game)) return false;
  if (gamePairKey(game) !== pairKey) return false;
  const ts = Date.parse(game.updatedAt || game.createdAt || "");
  if (Number.isFinite(ts) && ts < nowMs - MAX_AGE_MS) return false;
  if (isTimedOut(game, nowMs)) return false;
  return true;
}

/**
 * Acquire an exclusive per-pair lock using @netlify/blobs onlyIfNew: true (strong consistency).
 * Automatically recovers from expired/crashed locks (>10s old).
 * Returns a release() function, or null if contention persisted after retries.
 */
export async function acquirePairLock(gamesStore, slugA, slugB, { maxAttempts = 10 } = {}) {
  const lockKey = pairLockKey(slugA, slugB);
  if (!lockKey) return async () => {};
  const token = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const now = Date.now();
    const payload = { token, acquiredAt: now, expiresAt: now + LOCK_TTL_MS };
    let res;
    try {
      res = await gamesStore.setJSON(lockKey, payload, { onlyIfNew: true });
    } catch (e) {
      res = { modified: false };
    }
    if (res && res.modified === true) {
      return async function release() {
        try {
          const cur = await gamesStore.get(lockKey, { type: "json" }).catch(() => null);
          if (cur && cur.token === token) {
            await gamesStore.delete(lockKey).catch(() => {});
          }
        } catch (e) {}
      };
    }
    // Check if the existing lock is stale/expired and clean it up
    try {
      const existing = await gamesStore.get(lockKey, { type: "json" }).catch(() => null);
      if (existing && Number.isFinite(existing.expiresAt) && existing.expiresAt <= Date.now()) {
        await gamesStore.delete(lockKey).catch(() => {});
        continue;
      }
    } catch (e) {}
    await sleep(35 + Math.floor(Math.random() * 55));
  }
  return null;
}

/**
 * Run fn() while holding the exclusive per-pair lock. Always releases in finally.
 * Throws an Error with code="PAIR_LOCK_BUSY" if the lock could not be acquired.
 */
export async function withPairLock(gamesStore, slugA, slugB, fn) {
  const release = await acquirePairLock(gamesStore, slugA, slugB);
  if (!release) {
    const err = new Error("En annan förfrågan pågår redan för den här matchen. Försök igen om ett ögonblick.");
    err.code = "PAIR_LOCK_BUSY";
    throw err;
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}

/**
 * Find any genuinely ongoing match between slugA and slugB.
 * Verifies the actual game record rather than trusting the pair-active index alone.
 * If an optional onExpired(game) callback is supplied, timed-out matches are finalized cleanly.
 */
export async function findOngoingMatchForPair(gamesStore, slugA, slugB, { excludeRoomCode = null, onExpired = null } = {}) {
  const pk = canonicalPairKey(slugA, slugB);
  if (!pk) return null;
  const activeKey = "pair-active/" + pk;
  const nowMs = Date.now();

  // 1. Fast path: check pair-active/<pairKey> and verify the referenced game is really ongoing
  try {
    const ref = await gamesStore.get(activeKey, { type: "json" }).catch(() => null);
    if (ref && ref.roomCode && ref.roomCode !== excludeRoomCode) {
      const g = await gamesStore.get("games/" + ref.roomCode, { type: "json" }).catch(() => null);
      if (g && isTimedOut(g, nowMs) && typeof onExpired === "function") {
        await onExpired(g);
      }
      if (isOngoingGameForPair(g, pk, nowMs)) {
        return g;
      }
      // Stale reference -> clear it so the pair is never stuck
      await gamesStore.delete(activeKey).catch(() => {});
    }
  } catch (e) {}

  // 2. Full verification scan over games/ (catches pre-existing duplicates & legacy games)
  const keys = [];
  for await (const page of gamesStore.list({ prefix: "games/", paginate: true })) {
    for (const b of page.blobs) keys.push(b.key);
  }
  const docs = await Promise.all(keys.map((k) => gamesStore.get(k, { type: "json" }).catch(() => null)));
  let best = null;
  for (const g of docs) {
    if (!g || !g.roomCode || g.roomCode === excludeRoomCode) continue;
    if (gamePairKey(g) !== pk) continue;
    if (isTimedOut(g, nowMs) && typeof onExpired === "function") {
      await onExpired(g);
    }
    if (!isOngoingGameForPair(g, pk, nowMs)) continue;
    if (!best || String(g.updatedAt || "").localeCompare(String(best.updatedAt || "")) > 0) {
      best = g;
    }
  }

  if (best) {
    await gamesStore.setJSON(activeKey, { roomCode: best.roomCode, matchId: best.matchId, updatedAt: best.updatedAt || new Date().toISOString() }).catch(() => {});
  }
  return best;
}

export async function setActivePairRef(gamesStore, game) {
  const pk = gamePairKey(game);
  if (!pk || !game || !game.roomCode || game.status === "finished" || isUnansweredInvite(game)) return;
  await gamesStore.setJSON("pair-active/" + pk, {
    roomCode: game.roomCode,
    matchId: game.matchId || null,
    updatedAt: game.updatedAt || new Date().toISOString(),
  }).catch(() => {});
}

export async function clearActivePairRef(gamesStore, game) {
  const pk = gamePairKey(game);
  if (!pk) return;
  const activeKey = "pair-active/" + pk;
  try {
    const ref = await gamesStore.get(activeKey, { type: "json" }).catch(() => null);
    if (!ref || !game || !game.roomCode || ref.roomCode === game.roomCode) {
      await gamesStore.delete(activeKey).catch(() => {});
    }
  } catch (e) {}
}

function randomRoomCodeCandidate() {
  let c = "";
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  for (const b of rnd) c += CODE_CHARS[b % CODE_CHARS.length];
  return c;
}

/**
 * Atomically create a NEW match room at games/<roomCode>. Uses a conditional write
 * (onlyIfNew: true) so an existing room can never be overwritten, even if two creates
 * for the same roomCode race each other. Returns true if the room was created, false if
 * a room already exists at that code (the existing room is left completely untouched).
 */
export async function createRoomIfAbsent(gamesStore, roomCode, game) {
  const res = await gamesStore.setJSON("games/" + roomCode, game, { onlyIfNew: true });
  // @netlify/blobs returns { modified: false } when the conditional write did not apply.
  return !(res && res.modified === false);
}

const ROOM_CODE_ATTEMPTS = 20;

/**
 * Create a new match room under a fresh server-generated random roomCode.
 * buildGame(roomCode) must return the game object (with roomCode set). On collision the
 * conditional write fails and we retry with a new random code; an existing room is never
 * overwritten. Throws if no free code was found within ROOM_CODE_ATTEMPTS attempts.
 */
export async function createRoomWithGeneratedCode(gamesStore, buildGame) {
  for (let i = 0; i < ROOM_CODE_ATTEMPTS; i++) {
    const roomCode = randomRoomCodeCandidate();
    const game = buildGame(roomCode);
    if (await createRoomIfAbsent(gamesStore, roomCode, game)) return game;
  }
  const err = new Error("Kunde inte skapa rumskod.");
  err.code = "ROOM_CODE_EXHAUSTED";
  throw err;
}

// Kept for backward compatibility: returns a random code that is currently free (best effort;
// the actual room write must still use createRoomIfAbsent / createRoomWithGeneratedCode).
export async function generateUniqueRoomCode(gamesStore) {
  for (let i = 0; i < ROOM_CODE_ATTEMPTS; i++) {
    const c = randomRoomCodeCandidate();
    const exists = await gamesStore.get("games/" + c, { type: "json" }).catch(() => null);
    if (!exists) return c;
  }
  throw new Error("Kunde inte skapa rumskod.");
}

/**
 * Create a newly accepted match between host and guest (both joined=true, status="setup").
 * Also writes live-index if timeControl === "blitz10" && isLive === true.
 */
export async function createAcceptedPairMatch(gamesStore, { hostSlug, hostName, guestSlug, guestName, timeControl = "normal", isLive = false, unranked = false, lang = "sv", now = new Date().toISOString() }) {
  const tc = timeControl === "blitz10" ? "blitz10" : "normal";
  // Snabbmatch is always Live.
  const live = tc === "blitz10";
  const turnTimeLimitMs = tc === "blitz10" ? BLITZ_TIMEOUT_MS : NORMAL_TIMEOUT_MS;
  const matchIdFor = (roomCode) => "m-" + roomCode + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  const buildGame = (roomCode) => ({
    isLive: live,
    unranked: unranked === true,
    // Only English matches carry lang; Swedish matches keep the exact legacy shape.
    ...(lang === "en" ? { lang: "en" } : {}),
    roomCode,
    matchId: matchIdFor(roomCode),
    timeControl: tc,
    turnTimeLimitMs,
    createdAt: now,
    updatedAt: now,
    status: "setup",
    turn: "host",
    chat: [],
    host: { slug: hostSlug, name: hostName, joined: true, secret: null, guesses: [], solved: false, gaveUp: false, archived: false },
    guest: { slug: guestSlug, name: guestName, joined: true, secret: null, guesses: [], solved: false, gaveUp: false, archived: false },
  });
  // Atomic create: never overwrites an existing room; retries with a new random code on collision.
  const game = await createRoomWithGeneratedCode(gamesStore, buildGame);
  const roomCode = game.roomCode;
  const matchId = game.matchId;
  if (live) {
    await gamesStore.setJSON("live-index/" + roomCode, {
      roomCode,
      matchId,
      status: game.status,
      timeControl: tc,
      isLive: true,
      host: { slug: hostSlug, name: hostName },
      guest: { slug: guestSlug, name: guestName },
      updatedAt: now,
      createdAt: now,
    }).catch(() => {});
  }
  await setActivePairRef(gamesStore, game);
  return game;
}
