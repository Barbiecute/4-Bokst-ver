// Per-match concurrency lock (Security stage 1, point 3).
// Every read-modify-write of a match document "games/<roomCode>" runs while holding the lock
// blob "match-locks/<roomCode>" in the same "games" store (strong consistency).
//
// - Acquire: conditional create (onlyIfNew: true). @netlify/blobs returns { modified: false }
//   (no throw) when the lock already exists.
// - Contention: retry with short jittered backoff until a total wait budget (~2.5 s) is used up.
// - Stale locks: a lock whose expiresAt has passed (crashed/timed-out invocation) is taken over
//   ONLY with a conditional write (onlyIfMatch: <etag we observed>), so of several waiters that
//   see the same stale lock exactly one wins.
// - Release: only if the lock is still owned by this invocation's owner token, and only by
//   conditionally overwriting it with an already-expired "released" marker (onlyIfMatch on the
//   etag read together with the owner check). The lock blob is never deleted, so a slow holder
//   whose lock expired can never remove a newer holder's lock.
// The lock blobs are separate from "games/<roomCode>", so existing matches need no migration.
// Locks are NOT re-entrant: a caller that already holds the lock for a room must not try to
// acquire it again (helpers take an "alreadyLocked" flag instead).

export const MATCH_LOCK_PREFIX = "match-locks/";
export const MATCH_LOCK_TTL_MS = 15 * 1000;     // a lock older than this is considered abandoned
export const MATCH_LOCK_WAIT_MS = 2500;         // max total time spent waiting for a busy lock
export const MATCH_LOCK_BUSY_MSG = "Matchen uppdateras just nu, försök igen.";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function newOwnerToken() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch (e) {}
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) + "-" + Math.random().toString(36).slice(2, 12);
}

export function matchLockKey(roomCode) {
  return MATCH_LOCK_PREFIX + String(roomCode);
}

export function isMatchLockBusyError(e) {
  return !!(e && e.code === "MATCH_LOCK_BUSY");
}

export function matchLockBusyError() {
  const err = new Error(MATCH_LOCK_BUSY_MSG);
  err.code = "MATCH_LOCK_BUSY";
  return err;
}

async function readLock(store, key) {
  // Returns { data, etag } or null if no lock blob exists.
  if (typeof store.getWithMetadata === "function") {
    const res = await store.getWithMetadata(key, { type: "json" });
    if (!res) return null;
    return { data: res.data, etag: typeof res.etag === "string" && res.etag ? res.etag : null };
  }
  // Fallback for stores without getWithMetadata (e.g. simple test doubles): no etag available.
  const data = await store.get(key, { type: "json" });
  if (data === null || data === undefined) return null;
  return { data, etag: null };
}

function isExpired(lock, nowMs) {
  if (!lock || typeof lock !== "object") return false; // unreadable -> never steal blindly
  if (lock.released === true) return true;
  return Number.isFinite(lock.expiresAt) && lock.expiresAt <= nowMs;
}

/**
 * Try to acquire the lock for roomCode.
 * Resolves to a release function when acquired, or null if the lock stayed busy for the whole wait budget.
 * release() is idempotent and never throws.
 */
export async function acquireMatchLock(store, roomCode, { ttlMs = MATCH_LOCK_TTL_MS, waitMs = MATCH_LOCK_WAIT_MS } = {}) {
  const key = matchLockKey(roomCode);
  const owner = newOwnerToken();
  const deadline = Date.now() + Math.max(0, waitMs);

  for (;;) {
    const now = Date.now();
    const payload = { owner, acquiredAt: now, expiresAt: now + ttlMs };
    let acquired = false;
    try {
      const res = await store.setJSON(key, payload, { onlyIfNew: true });
      acquired = !!(res && res.modified === true);
    } catch (e) {
      acquired = false;
    }

    if (!acquired) {
      let cur = null;
      try { cur = await readLock(store, key); } catch (e) { cur = null; }
      if (cur && cur.etag && isExpired(cur.data, Date.now())) {
        // Stale lock: take it over only if it is still exactly the version we observed.
        try {
          const res = await store.setJSON(key, payload, { onlyIfMatch: cur.etag });
          acquired = !!(res && res.modified === true);
        } catch (e) {
          acquired = false;
        }
      }
    }

    if (acquired) {
      let released = false;
      return async function release() {
        if (released) return;
        released = true;
        try {
          const cur = await readLock(store, key);
          if (!cur || !cur.data || cur.data.owner !== owner || cur.data.released === true) return;
          if (cur.etag) {
            // Conditional overwrite with an expired "released" marker: fails harmlessly if the
            // lock changed hands (e.g. our lock expired and someone else took it over).
            await store.setJSON(key, { owner, released: true, acquiredAt: cur.data.acquiredAt || null, expiresAt: 0 }, { onlyIfMatch: cur.etag });
          } else if (Number.isFinite(cur.data.expiresAt) && cur.data.expiresAt > Date.now()) {
            // Fallback without etag support: only delete while our own lock is still valid.
            await store.delete(key);
          }
        } catch (e) {
          // Never fail the request because releasing failed; the lock expires by TTL.
        }
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await sleep(Math.min(remaining, 25 + Math.floor(Math.random() * 50)));
  }
}

/**
 * Run fn() while holding the per-match lock for roomCode. Always releases in finally.
 * Throws an Error with code "MATCH_LOCK_BUSY" if the lock could not be acquired in time;
 * fn() is then never called, so the match is left untouched.
 */
export async function withMatchLock(store, roomCode, fn, opts = {}) {
  const release = await acquireMatchLock(store, roomCode, opts);
  if (!release) throw matchLockBusyError();
  try {
    return await fn();
  } finally {
    await release();
  }
}
