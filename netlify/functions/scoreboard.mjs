import { getStore } from "@netlify/blobs";
import { getSessionUser, isAccountProtected } from "./_auth.mjs";
import { getAllAvatars, avatarValue } from "./_avatar.mjs";
import { sendChallengeEmail } from "./_notifications.mjs";
import { withMatchLock, isMatchLockBusyError, MATCH_LOCK_BUSY_MSG } from "./_matchlock.mjs";
import { canonicalPairKey, withPairLock, findOngoingMatchForPair, setActivePairRef, createAcceptedPairMatch } from "./_pairs.mjs";
import { newPlayer, rateMatch, outcomeScore, isProvisional } from "./_glicko2.mjs";

// Shared scoreboard, profiles, online match scoring & challenges for 4 Bokstäver.
// Append-only Blobs design:
//   players/<slug>                 -> { name, firstSeen, lastSeen }
//   matches/<matchId>              -> immutable online match record (idempotent by matchId)
//   challenges/<toSlug>/<id>       -> pending challenge with 7-day TTL
//   wins/<slug>/online/<winId>     -> legacy online wins (read-only backwards compat)

const STORE = { name: "scoreboard", consistency: "strong" };
const MAX_NAME = 24;
export const CHALLENGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  const s = String(name || "")
    .toLocaleLowerCase("sv-SE")
    .normalize("NFC")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return s.slice(0, 60);
}

/**
 * Exact 4 Bokstäver online match scoring formula:
 * - Both solved, tie: 1 base pt each (+1 under-7 bonus if guesses <= 6).
 * - Both solved, winner (fewer guesses):
 *     Winner: 3 base + max(0, (loserGuesses - winnerGuesses) - 1) margin + (1 if winnerGuesses <= 6 else 0).
 *     Loser:  0 base + (1 if loserGuesses <= 6 else 0).
 * - One solved, one gave up:
 *     Winner: 3 base + (1 if winnerGuesses <= 6 else 0).
 *     Loser:  0.
 * - Forfeit (neither solved, exactly one gave up – the match ends immediately on "Ge upp"):
 *     Winner (the one who did NOT give up): 3 base (win), no margin/under-7 bonus. Loser: 0.
 * - Both gave up / neither solved otherwise: 0 each (draw).
 * Guess counts are clamped to 0..999, so margins can never go negative or explode.
 */
export function calculateMatchPoints(guessesA, solvedA, guessesB, solvedB, gaveUpA, gaveUpB) {
  const sA = !!solvedA;
  const sB = !!solvedB;
  const gA = sA ? Math.max(1, Math.min(999, Math.floor(Number(guessesA) || 1))) : Math.max(0, Math.min(999, Math.floor(Number(guessesA) || 0)));
  const gB = sB ? Math.max(1, Math.min(999, Math.floor(Number(guessesB) || 1))) : Math.max(0, Math.min(999, Math.floor(Number(guessesB) || 0)));

  const a = { base: 0, margin: 0, under7: 0, total: 0, outcome: "loss" };
  const b = { base: 0, margin: 0, under7: 0, total: 0, outcome: "loss" };

  if (sA && sB) {
    if (gA === gB) {
      a.base = 1;
      b.base = 1;
      a.outcome = "draw";
      b.outcome = "draw";
    } else if (gA < gB) {
      a.base = 3;
      a.margin = Math.max(0, (gB - gA) - 1);
      a.outcome = "win";
      b.outcome = "loss";
    } else {
      b.base = 3;
      b.margin = Math.max(0, (gA - gB) - 1);
      b.outcome = "win";
      a.outcome = "loss";
    }
    if (gA <= 6) a.under7 = 1;
    if (gB <= 6) b.under7 = 1;
  } else if (sA && !sB) {
    a.base = 3;
    if (gA <= 6) a.under7 = 1;
    a.outcome = "win";
    b.outcome = "loss";
  } else if (!sA && sB) {
    b.base = 3;
    if (gB <= 6) b.under7 = 1;
    b.outcome = "win";
    a.outcome = "loss";
  } else if (gaveUpA && !gaveUpB) {
    b.base = 3;
    b.outcome = "win";
    a.outcome = "loss";
  } else if (gaveUpB && !gaveUpA) {
    a.base = 3;
    a.outcome = "win";
    b.outcome = "loss";
  } else {
    a.outcome = "draw";
    b.outcome = "draw";
  }

  a.total = a.base + a.margin + a.under7;
  b.total = b.base + b.margin + b.under7;
  return { a, b };
}

export const RATING_UNDER7_BONUS = 2;
export const RATING_MARGIN_CAP = 4;
export const RATING_FORFEIT_PENALTY = -4;
export const RATING_FLOOR = 100;

/**
 * Marginal-but-clear rating modifiers applied on top of Glicko-2 in buildBoard():
 * - Under 7 guesses (<= 6, solved): +2
 * - Big win margin (both solved, winner won by >= 2 guesses): +1 per extra guess margin, capped at +4
 *   (2-guess margin = +1, 3 = +2, 4 = +3, 5+ = +4)
 * - Forfeit (!solved && gaveUp): -4
 */
export function calculateRatingModifiers(playerA, playerB) {
  const a = { under7Bonus: 0, marginBonus: 0, marginGuesses: 0, forfeitPenalty: 0 };
  const b = { under7Bonus: 0, marginBonus: 0, marginGuesses: 0, forfeitPenalty: 0 };
  const sA = !!(playerA && playerA.solved);
  const sB = !!(playerB && playerB.solved);
  const gA = sA ? Math.max(1, Math.min(999, Math.floor(Number(playerA.guesses) || 1))) : 0;
  const gB = sB ? Math.max(1, Math.min(999, Math.floor(Number(playerB.guesses) || 0))) : 0;
  const gaveUpA = !sA && !!(playerA && playerA.gaveUp);
  const gaveUpB = !sB && !!(playerB && playerB.gaveUp);

  if (sA && gA <= 6) a.under7Bonus = RATING_UNDER7_BONUS;
  if (sB && gB <= 6) b.under7Bonus = RATING_UNDER7_BONUS;

  if (sA && sB && gA !== gB) {
    const diff = Math.abs(gA - gB);
    if (diff >= 2) {
      const bonus = Math.min(RATING_MARGIN_CAP, diff - 1);
      if (gA < gB) {
        a.marginBonus = bonus;
        a.marginGuesses = diff;
      } else {
        b.marginBonus = bonus;
        b.marginGuesses = diff;
      }
    }
  }

  if (gaveUpA) a.forfeitPenalty = RATING_FORFEIT_PENALTY;
  if (gaveUpB) b.forfeitPenalty = RATING_FORFEIT_PENALTY;

  return { a, b };
}

async function listAll(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) {
    for (const b of page.blobs) keys.push(b.key);
  }
  return keys;
}

function createEmptyPlayer(slug, name, firstSeen, lastSeen) {
  return {
    slug,
    name: name || slug,
    firstSeen: firstSeen || null,
    lastSeen: lastSeen || null,
    points: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    matchesPlayed: 0,
    winRate: null,
    avgGuesses: null,
    bestGuesses: null,
    underSevenCount: 0,
    recentMatches: [],
    _solvedGuessesSum: 0,
    _solvedCount: 0,
    _g: newPlayer(),
  };
}

// Word language: matches without lang are Swedish ("sv"). Swedish and English boards are replayed
// separately, so English matches can never change a Swedish rating (and vice versa).
export function matchLang(m) {
  return m && m.lang === "en" ? "en" : "sv";
}

export async function buildBoard(store, opts = {}) {
  const lang = opts && opts.lang === "en" ? "en" : "sv";
  const [playerKeys, matchKeys, winKeys] = await Promise.all([
    listAll(store, "players/"),
    listAll(store, "matches/"),
    lang === "sv" ? listAll(store, "wins/") : Promise.resolve([]),
  ]);

  const players = new Map();
  const [profiles, matches] = await Promise.all([
    Promise.all(playerKeys.map((k) => store.get(k, { type: "json" }).catch(() => null))),
    Promise.all(matchKeys.map((k) => store.get(k, { type: "json" }).catch(() => null))),
  ]);

  playerKeys.forEach((k, i) => {
    const slug = k.slice("players/".length);
    const p = profiles[i] || {};
    players.set(slug, createEmptyPlayer(slug, p.name || slug, p.firstSeen, p.lastSeen));
  });

  function ensurePlayer(slug, name, seenAt) {
    let entry = players.get(slug);
    if (!entry) {
      entry = createEmptyPlayer(slug, name || slug, seenAt || null, seenAt || null);
      players.set(slug, entry);
    }
    return entry;
  }

  function applySide(me, opp, matchId, createdAt, rt, m = {}) {
    if (!me || !me.slug) return;
    const entry = ensurePlayer(me.slug, me.name, createdAt);
    entry.matchesPlayed++;
    entry.points += Number(me.points) || 0;
    if (me.outcome === "win") entry.wins++;
    else if (me.outcome === "draw") entry.draws++;
    else entry.losses++;

    if (me.solved && Number.isFinite(Number(me.guesses)) && Number(me.guesses) > 0) {
      const g = Number(me.guesses);
      entry._solvedGuessesSum += g;
      entry._solvedCount++;
      if (entry.bestGuesses === null || g < entry.bestGuesses) entry.bestGuesses = g;
      if (g <= 6) entry.underSevenCount++;
    }

    entry.recentMatches.push({
      matchId,
      date: createdAt || null,
      opponentSlug: opp ? opp.slug : null,
      opponentName: opp ? opp.name : "Motspelare",
      myGuesses: me.guesses,
      mySolved: !!me.solved,
      oppGuesses: opp ? opp.guesses : null,
      oppSolved: opp ? !!opp.solved : false,
      outcome: me.outcome,
      points: Number(me.points) || 0,
      breakdown: me.breakdown || null,
      lang,
      timeControl: m && m.timeControl === "blitz10" ? "blitz10" : "normal",
      ratingBefore: rt ? rt.ratingBefore : null,
      ratingAfter: rt ? rt.ratingAfter : null,
      ratingDelta: rt ? rt.ratingDelta : null,
      ratingBreakdown: rt ? rt.ratingBreakdown : null,
    });
  }

  // Glicko-2: replay every recorded match chronologically (ties broken by matchId) so ratings are
  // deterministic and derived from history — nothing is migrated or written back to Blobs.
  const ordered = matches
    .filter((m) => m && m.playerA && m.playerB && m.playerA.slug && m.playerB.slug && m.unranked !== true && matchLang(m) === lang)
    .sort((x, y) => {
      const tx = Date.parse(x.finishedAt || x.createdAt || "") || 0;
      const ty = Date.parse(y.finishedAt || y.createdAt || "") || 0;
      if (tx !== ty) return tx - ty;
      return String(x.matchId || "").localeCompare(String(y.matchId || ""));
    });
  const matchRatings = {};
  for (const m of ordered) {
    const A = m.playerA;
    const B = m.playerB;
    let rtA = null;
    let rtB = null;
    if (A.slug !== B.slug) {
      const eA = ensurePlayer(A.slug, A.name, m.createdAt);
      const eB = ensurePlayer(B.slug, B.name, m.createdAt);
      const before = { a: eA._g, b: eB._g };
      const res = rateMatch(before.a, before.b, outcomeScore(A.outcome));
      const mods = calculateRatingModifiers(A, B);
      const applyMod = (beforeSide, afterSide, mod) => {
        const modSum = mod.under7Bonus + mod.marginBonus + mod.forfeitPenalty;
        const adjusted = { ...afterSide, rating: Math.max(RATING_FLOOR, afterSide.rating + modSum) };
        const ratingBefore = Math.round(beforeSide.rating);
        const ratingAfter = Math.round(adjusted.rating);
        const totalDelta = ratingAfter - ratingBefore;
        const baseDelta = totalDelta - modSum;
        return {
          state: adjusted,
          rt: {
            ratingBefore,
            ratingAfter,
            ratingDelta: totalDelta,
            rdAfter: Math.round(adjusted.rd),
            ratingBreakdown: {
              baseDelta,
              under7Bonus: mod.under7Bonus,
              marginBonus: mod.marginBonus,
              marginGuesses: mod.marginGuesses,
              forfeitPenalty: mod.forfeitPenalty,
              totalDelta,
            },
          },
        };
      };
      const outA = applyMod(before.a, res.a, mods.a);
      const outB = applyMod(before.b, res.b, mods.b);
      eA._g = outA.state;
      eB._g = outB.state;
      rtA = outA.rt;
      rtB = outB.rt;
      if (m.matchId) matchRatings[m.matchId] = { [A.slug]: rtA, [B.slug]: rtB };
    }
    applySide(A, B, m.matchId, m.createdAt, rtA, m);
    if (B.slug !== A.slug) applySide(B, A, m.matchId, m.createdAt, rtB, m);
  }

  // Legacy online wins (read-only backward compatibility)
  for (const k of winKeys) {
    const parts = k.split("/");
    if (parts.length < 3 || parts[2] !== "online") continue;
    const slug = parts[1];
    const entry = ensurePlayer(slug, slug, null);
    entry.wins++;
    entry.points += 3;
    entry.matchesPlayed++;
  }

  const list = [...players.values()].map((p) => {
    p.recentMatches.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    p.recentMatches = p.recentMatches.slice(0, 15);
    p.winRate = p.matchesPlayed > 0 ? Math.round((p.wins / p.matchesPlayed) * 100) : null;
    p.avgGuesses = p._solvedCount > 0 ? Math.round((p._solvedGuessesSum / p._solvedCount) * 10) / 10 : null;
    p.rating = Math.round(p._g.rating);
    p.rd = Math.round(p._g.rd);
    p.volatility = Math.round(p._g.volatility * 10000) / 10000;
    p.provisional = isProvisional(p.matchesPlayed, p._g.rd);
    delete p._g;
    delete p._solvedGuessesSum;
    delete p._solvedCount;
    return p;
  });

  // Topplistan: played before unplayed, then Glicko-2 rating desc, lower RD, more wins.
  list.sort((a, b) => {
    const pa = a.matchesPlayed > 0 ? 1 : 0;
    const pb = b.matchesPlayed > 0 ? 1 : 0;
    if (pa !== pb) return pb - pa;
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (a.rd !== b.rd) return a.rd - b.rd;
    if (b.wins !== a.wins) return b.wins - a.wins;
    return String(b.lastSeen || "").localeCompare(String(a.lastSeen || ""));
  });

  // Not enumerable on the array itself: callers that only want players are unaffected.
  Object.defineProperty(list, "matchRatings", { value: matchRatings, enumerable: false });
  return list;
}

async function getActiveChallengesForUser(store, mySlug) {
  const nowMs = Date.now();
  const incoming = [];
  const outgoing = [];
  const expiredKeys = [];
  const seenPairs = new Set();

  const allChallengeKeys = await listAll(store, "challenges/");
  const pairKeys = allChallengeKeys.filter((k) => k.startsWith("challenges/pair/"));
  const legacyKeys = allChallengeKeys.filter((k) => !k.startsWith("challenges/pair/"));

  if (pairKeys.length) {
    const pairItems = await Promise.all(pairKeys.map((k) => store.get(k, { type: "json" }).catch(() => null)));
    pairKeys.forEach((k, i) => {
      const ch = pairItems[i];
      if (!ch || !ch.expiresAt || Date.parse(ch.expiresAt) <= nowMs) {
        expiredKeys.push(k);
        return;
      }
      if (ch.toSlug === mySlug) {
        incoming.push(ch);
        if (ch.pairKey) seenPairs.add(ch.pairKey);
      } else if (ch.fromSlug === mySlug) {
        outgoing.push(ch);
        if (ch.pairKey) seenPairs.add(ch.pairKey);
      }
    });
  }

  if (legacyKeys.length) {
    const legacyItems = await Promise.all(legacyKeys.map((k) => store.get(k, { type: "json" }).catch(() => null)));
    legacyKeys.forEach((k, i) => {
      const ch = legacyItems[i];
      if (!ch || !ch.expiresAt || Date.parse(ch.expiresAt) <= nowMs) {
        expiredKeys.push(k);
        return;
      }
      if (ch.toSlug !== mySlug && ch.fromSlug !== mySlug) return;
      const pk = canonicalPairKey(ch.fromSlug, ch.toSlug);
      if (pk && seenPairs.has(pk)) return;
      if (ch.toSlug === mySlug) {
        incoming.push({ ...ch, legacy: true, pairKey: pk || undefined });
        if (pk) seenPairs.add(pk);
      } else if (ch.fromSlug === mySlug) {
        outgoing.push({ ...ch, legacy: true, pairKey: pk || undefined });
        if (pk) seenPairs.add(pk);
      }
    });
  }

  if (expiredKeys.length) {
    await Promise.all(expiredKeys.map((k) => store.delete(k).catch(() => {})));
  }
  incoming.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  outgoing.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return { incoming, outgoing };
}

async function findPendingChallengeBetween(store, slugA, slugB) {
  const pk = canonicalPairKey(slugA, slugB);
  if (!pk) return null;
  const nowMs = Date.now();
  const pairKeyPath = "challenges/pair/" + pk;
  const direct = await store.get(pairKeyPath, { type: "json" }).catch(() => null);
  if (direct) {
    if (!direct.expiresAt || Date.parse(direct.expiresAt) <= nowMs) {
      await store.delete(pairKeyPath).catch(() => {});
    } else {
      return { key: pairKeyPath, challenge: direct, legacy: false };
    }
  }
  for (const [toS, fromS] of [[slugB, slugA], [slugA, slugB]]) {
    const keys = await listAll(store, `challenges/${toS}/`);
    for (const k of keys) {
      const ch = await store.get(k, { type: "json" }).catch(() => null);
      if (!ch || !ch.expiresAt || Date.parse(ch.expiresAt) <= nowMs) {
        await store.delete(k).catch(() => {});
        continue;
      }
      if (ch.fromSlug === fromS && ch.toSlug === toS) {
        return { key: k, challenge: { ...ch, legacy: true, pairKey: pk }, legacy: true };
      }
    }
  }
  return null;
}

export const VISIT_THROTTLE_MS = 90 * 1000;

export async function upsertProfile(store, slug, name, now, opts = {}) {
  const key = "players/" + slug;
  const prev = await store.get(key, { type: "json" }).catch(() => null);
  const throttleMs = Number(opts && opts.throttleMs) || 0;
  if (throttleMs > 0 && prev && prev.name === name && prev.lastSeen) {
    const nowMs = Date.parse(now);
    const prevMs = Date.parse(prev.lastSeen);
    if (Number.isFinite(nowMs) && Number.isFinite(prevMs) && nowMs >= prevMs && (nowMs - prevMs) < throttleMs) {
      return { throttled: true, lastSeen: prev.lastSeen };
    }
  }
  await store.setJSON(key, {
    name,
    firstSeen: (prev && prev.firstSeen) || now,
    lastSeen: now,
  });
  return { throttled: false, lastSeen: now };
}

export default async (req) => {
  const store = getStore(STORE);

  if (req.method === "GET") {
    try {
      const url = new URL(req.url);
      const challengesFor = url.searchParams.get("challengesFor");
      if (challengesFor) {
        const sessionUser = await getSessionUser(req);
        const requestedSlug = slugify(challengesFor);
        if (!sessionUser) {
          if (requestedSlug && await isAccountProtected(requestedSlug)) {
            return json({ ok: false, error: "Logga in för att använda det här kontot." }, 401);
          }
          return json({ ok: false, error: "Logga in för att spela online." }, 401);
        }
        const { incoming, outgoing } = await getActiveChallengesForUser(store, sessionUser.slug);
        return json({ ok: true, challenges: incoming, incoming, outgoing, serverTime: new Date().toISOString() });
      }

      const lang = url.searchParams.get("lang") === "en" ? "en" : "sv";
      const [board, avatars] = await Promise.all([buildBoard(store, { lang }), getAllAvatars()]);
      let players = board;
      if (lang === "en") {
        // English leaderboard: only players with at least one English match (plus the signed-in viewer).
        const viewer = await getSessionUser(req).catch(() => null);
        players = board.filter((p) => p.matchesPlayed > 0 || (viewer && p.slug === viewer.slug));
      }
      for (const p of players) p.avatar = avatarValue(avatars, p.slug);
      return json({ ok: true, lang, players, matchRatings: board.matchRatings || {}, ratingSystem: "glicko2", serverTime: new Date().toISOString() });
    } catch (e) {
      console.error("scoreboard GET failed", e);
      return json({ ok: false, error: "Kunde inte läsa scoreboarden." }, 500);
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
    async function requireAuth(requestedNameOrSlug) {
      if (sessionUser) return null;
      const rSlug = slugify(requestedNameOrSlug);
      if (rSlug && await isAccountProtected(rSlug)) {
        return json({ ok: false, error: "Logga in för att använda det här kontot." }, 401);
      }
      return json({ ok: false, error: "Logga in för att spela online." }, 401);
    }

    try {
      if (action === "visit") {
        const denied = await requireAuth(body && body.name);
        if (denied) return denied;
        const result = await upsertProfile(store, sessionUser.slug, sessionUser.name, now, { throttleMs: VISIT_THROTTLE_MS });
        return json({ ok: true, slug: sessionUser.slug, name: sessionUser.name, throttled: result.throttled, lastSeen: result.lastSeen });
      }

      if (action === "match") {
        // SECURITY (Issue #35, Etapp 1, punkt 1): match results are NEVER taken from the client.
        // The result is derived only from a real, finished online match stored by the server in the
        // "games" store, and each match is booked at most once (matches/<matchId>, onlyIfNew).
        // body.playerA / body.playerB / body.timeControl etc. are ignored completely.
        const denied = await requireAuth("");
        if (denied) return denied;

        let matchId = typeof body.matchId === "string" ? body.matchId : "";
        matchId = matchId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
        const roomCode = String((body && body.roomCode) || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
        if (!matchId && roomCode.length < 4) return json({ ok: false, error: "Saknar match-ID." }, 400);

        const meSlug = sessionUser.slug;
        const isParticipant = (g) => !!g && ((g.host && g.host.slug === meSlug) || (g.guest && g.guest.slug === meSlug));
        const cleanMid = (v) => String(v || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
        const gamesStore = getStore({ name: "games", consistency: "strong" });

        // Locate the server-side match: by roomCode when supplied, otherwise by matchId.
        let candidates = [];
        if (roomCode.length >= 4) {
          const g = await gamesStore.get("games/" + roomCode, { type: "json" }).catch(() => null);
          if (g && g.roomCode) {
            if (matchId && cleanMid(g.matchId) !== matchId) {
              return json({ ok: false, error: "Match-ID och rumskod hör inte ihop." }, 409);
            }
            candidates = [g];
          }
        } else {
          const gkeys = await listAll(gamesStore, "games/");
          const docs = await Promise.all(gkeys.map((k) => gamesStore.get(k, { type: "json" }).catch(() => null)));
          candidates = docs.filter((g) => g && g.roomCode && g.matchId && cleanMid(g.matchId) === matchId);
        }

        const mine = candidates.filter(isParticipant);
        if (candidates.length && !mine.length) {
          return json({ ok: false, error: "Du kan bara spara matcher som du själv spelat." }, 403);
        }
        // Several rooms could (in theory) share a matchId: prefer my finished one, oldest first.
        mine.sort((x, y) => String(x.createdAt || "").localeCompare(String(y.createdAt || "")));
        const game = mine.find((g) => g.status === "finished") || mine[0] || null;
        const serverMatchId = game ? cleanMid(game.matchId) : "";
        const lookupId = serverMatchId || matchId;

        const ratingResponse = async (record, alreadySaved, status = 200) => {
          const board = await buildBoard(store, { lang: matchLang(record) }).catch(() => null);
          const matchRating = (board && board.matchRatings && board.matchRatings[record.matchId]) || null;
          const myRt = (matchRating && matchRating[meSlug]) || null;
          return json({
            ok: true,
            alreadySaved,
            verified: true,
            match: record,
            matchRatings: matchRating,
            ratingBefore: myRt ? myRt.ratingBefore : null,
            ratingAfter: myRt ? myRt.ratingAfter : null,
            ratingDelta: myRt ? myRt.ratingDelta : null,
            ratingBreakdown: myRt ? myRt.ratingBreakdown : null,
          }, status);
        };

        // Already booked (normally by games.mjs recordFinishedMatch when the match ended): idempotent.
        const existing = lookupId ? await store.get("matches/" + lookupId, { type: "json" }).catch(() => null) : null;
        if (existing) {
          const inRecord = (existing.playerA && existing.playerA.slug === meSlug) || (existing.playerB && existing.playerB.slug === meSlug);
          if (!inRecord && !game) {
            return json({ ok: false, error: "Du kan bara spara matcher som du själv spelat." }, 403);
          }
          return ratingResponse(existing, true);
        }

        if (!game) {
          return json({ ok: false, error: "Hittade ingen match på servern som motsvarar det här resultatet." }, 404);
        }
        if (game.status !== "finished") {
          return json({ ok: false, error: "Matchen är inte avslutad än." }, 409);
        }
        // Unranked ("Orankad") matches must never be saved to the scoreboard, even if a client
        // presses "Spara resultat". The flag is read from the server's own verified game document,
        // after the #38 checks (auth, participant, finished) above.
        if (game.unranked === true) {
          return json({ ok: true, unranked: true, lang: game.lang === "en" ? "en" : "sv", skipped: true, alreadySaved: false, match: null, matchRatings: null, ratingBefore: null, ratingAfter: null, ratingDelta: null, ratingBreakdown: null });
        }
        const host = game.host;
        const guest = game.guest;
        if (!host || !host.slug || !guest || !guest.slug || host.slug === guest.slug || !serverMatchId) {
          return json({ ok: false, error: "Matchen saknar två olika spelare." }, 409);
        }

        // Same record shape as games.mjs recordFinishedMatch(): built only from server data.
        const solvedA = !!host.solved;
        const solvedB = !!guest.solved;
        const guessesA = (host.guesses || []).length;
        const guessesB = (guest.guesses || []).length;
        const gaveUpA = !!host.gaveUp;
        const gaveUpB = !!guest.gaveUp;
        const scored = calculateMatchPoints(guessesA, solvedA, guessesB, solvedB, gaveUpA, gaveUpB);
        const logSide = (list) => (list || []).filter((g) => g && g.word).map((g) => ({
          word: String(g.word).toUpperCase(),
          right: Number.isFinite(g.total) ? g.total : Number(String(g.scoreText || "").split("-")[0]) || 0,
          rightPlace: Number.isFinite(g.exact) ? g.exact : Number(String(g.scoreText || "").split("-")[1]) || 0,
        }));
        const record = {
          matchId: game.matchId,
          createdAt: game.updatedAt || now,
          playerA: { slug: host.slug, name: host.name || host.slug, guesses: guessesA, solved: solvedA, gaveUp: gaveUpA, points: scored.a.total, outcome: scored.a.outcome, breakdown: scored.a },
          playerB: { slug: guest.slug, name: guest.name || guest.slug, guesses: guessesB, solved: solvedB, gaveUp: gaveUpB, points: scored.b.total, outcome: scored.b.outcome, breakdown: scored.b },
          autoRecorded: true,
          verifiedFromGame: game.roomCode,
          timeControl: game.timeControl === "blitz10" ? "blitz10" : "normal",
          ...(game.lang === "en" ? { lang: "en" } : {}),
          secretWordA: host.secret ? String(host.secret).toUpperCase() : null,
          secretWordB: guest.secret ? String(guest.secret).toUpperCase() : null,
          guessesA: logSide(host.guesses),
          guessesB: logSide(guest.guesses),
        };
        const mkey = "matches/" + serverMatchId;
        await store.setJSON(mkey, record, { onlyIfNew: true });
        const saved = (await store.get(mkey, { type: "json" }).catch(() => null)) || record;
        // If a concurrent writer (e.g. games.mjs) booked it first, return that stored record as already saved.
        const raced = JSON.stringify(saved) !== JSON.stringify(record);
        return ratingResponse(saved, raced);
      }

      if (action === "challenge") {
        const denied = await requireAuth(body && body.fromName);
        if (denied) return denied;
        const fromName = sessionUser.name;
        const fromSlug = sessionUser.slug;
        const toSlug = slugify(body && body.toSlug);
        const toNameRaw = cleanName(body && body.toName);
        if (!fromSlug || !toSlug) {
          return json({ ok: false, error: "Ogiltig utmaning." }, 400);
        }
        if (fromSlug === toSlug) {
          return json({ ok: false, error: "Du kan inte utmana dig själv." }, 400);
        }
        const timeControl = body && body.timeControl === "blitz10" ? "blitz10" : "normal";
        // Snabbmatch challenges are always Live (any isLive flag from older clients is ignored).
        const isLive = timeControl === "blitz10";
        const unranked = !!(body && body.unranked === true);
        const lang = body && body.lang === "en" ? "en" : "sv";
        const legacyRoomCode = String((body && body.roomCode) || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
        const gamesStore = getStore({ name: "games", consistency: "strong" });
        const pk = canonicalPairKey(fromSlug, toSlug);

        try {
          const result = await withPairLock(gamesStore, fromSlug, toSlug, async () => {
            const existingGame = await findOngoingMatchForPair(gamesStore, fromSlug, toSlug, {
              excludeRoomCode: legacyRoomCode.length >= 4 ? legacyRoomCode : null,
            });
            if (existingGame) {
              const oppObj = (existingGame.host && existingGame.host.slug === fromSlug) ? existingGame.guest : existingGame.host;
              const oppName = (oppObj && oppObj.name) || toNameRaw || toSlug;
              return {
                ok: true,
                status: "already_playing",
                existingGame: {
                  roomCode: existingGame.roomCode,
                  matchId: existingGame.matchId,
                  opponentName: oppName,
                  timeControl: existingGame.timeControl === "blitz10" ? "blitz10" : "normal",
                },
                message: "Du har redan en match igång mot " + oppName + ".",
              };
            }

            const pending = await findPendingChallengeBetween(store, fromSlug, toSlug);
            if (pending) {
              const ex = pending.challenge;
              if (ex.fromSlug === fromSlug && ex.toSlug === toSlug) {
                return { ok: true, status: "waiting", alreadyPending: true, challenge: ex };
              }
              const exTc = ex.timeControl === "blitz10" ? "blitz10" : "normal";
              const exLang = ex.lang === "en" ? "en" : "sv";
              if (exTc === timeControl && exLang === lang) {
                if (pending.legacy && ex.roomCode) {
                  // Per-match lock around the read-modify-write of the existing legacy room.
                  // The pending challenge is only removed once the lock is held, so a busy lock
                  // (409) leaves both the challenge and the room untouched.
                  const legacyOut = await withMatchLock(gamesStore, ex.roomCode, async () => {
                  const lg = await gamesStore.get("games/" + ex.roomCode, { type: "json" }).catch(() => null);
                  if (lg && lg.status !== "finished") {
                    await store.delete(pending.key).catch(() => {});
                    lg.guest = {
                      slug: fromSlug,
                      name: fromName,
                      joined: true,
                      secret: (lg.guest && lg.guest.secret) || null,
                      guesses: (lg.guest && lg.guest.guesses) || [],
                      solved: Boolean(lg.guest && lg.guest.solved),
                      gaveUp: Boolean(lg.guest && lg.guest.gaveUp),
                      archived: false,
                    };
                    if (lg.host) lg.host.archived = false;
                    if (lg.status === "waiting_guest") lg.status = "setup";
                    lg.updatedAt = now;
                    if (ex.unranked === true || unranked) lg.unranked = true;
                    await gamesStore.setJSON("games/" + lg.roomCode, lg);
                    await setActivePairRef(gamesStore, lg);
                    return { ok: true, status: "accepted", acceptedMutual: true, roomCode: lg.roomCode, matchId: lg.matchId, timeControl: exTc, isLive: lg.isLive === true, unranked: lg.unranked === true };
                  }
                  return null;
                  });
                  if (legacyOut) return legacyOut;
                }
                await store.delete(pending.key).catch(() => {});
                const newGame = await createAcceptedPairMatch(gamesStore, {
                  hostSlug: ex.fromSlug,
                  hostName: ex.fromName || ex.fromSlug,
                  guestSlug: fromSlug,
                  guestName: fromName,
                  timeControl: exTc,
                  isLive: exTc === "blitz10" || ex.isLive === true || isLive,
                  unranked: ex.unranked === true || unranked,
                  lang: exLang,
                  now,
                });
                return { ok: true, status: "accepted", acceptedMutual: true, roomCode: newGame.roomCode, matchId: newGame.matchId, timeControl: newGame.timeControl, isLive: newGame.isLive, unranked: newGame.unranked === true, lang: exLang };
              }
              const modeLabel = (exTc === "blitz10" ? "Snabbmatch (10 min)" : "vanlig match") + (exLang === "en" ? " (engelska ord)" : (lang === "en" ? " (svenska ord)" : ""));
              return {
                ok: true,
                status: "incoming_different_mode",
                challenge: ex,
                lang: exLang,
                message: (ex.fromName || toNameRaw || toSlug) + " har redan utmanat dig på " + modeLabel + ". Svara på den utmaningen först.",
              };
            }

            const toProfile = await store.get("players/" + toSlug, { type: "json" }).catch(() => null);
            const finalToName = toNameRaw || (toProfile && toProfile.name) || toSlug;
            const id = "ch-" + pk + "-" + Date.now().toString(36);
            const ch = {
              id,
              pairKey: pk,
              fromName,
              fromSlug,
              toSlug,
              toName: finalToName,
              timeControl,
              isLive,
              unranked,
              ...(lang === "en" ? { lang: "en" } : {}),
              createdAt: now,
              expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(),
            };
            if (legacyRoomCode.length >= 4) ch.roomCode = legacyRoomCode;
            await store.setJSON("challenges/pair/" + pk, ch);
            return { ok: true, status: "waiting", challenge: ch, notifyEmail: true };
          });

          if (result.notifyEmail && result.challenge) {
            try { await sendChallengeEmail({ toSlug, fromName, roomCode: result.challenge.roomCode || "", isRandom: false }); } catch (e) {}
            delete result.notifyEmail;
          }
          return json(result);
        } catch (e) {
          if (e && e.code === "PAIR_LOCK_BUSY") return json({ ok: false, error: e.message }, 409);
          if (isMatchLockBusyError(e)) return json({ ok: false, code: "MATCH_LOCK_BUSY", error: MATCH_LOCK_BUSY_MSG }, 409);
          throw e;
        }
      }

      if (action === "acceptChallenge") {
        const denied = await requireAuth(body && body.toName);
        if (denied) return denied;
        const meSlug = sessionUser.slug;
        const meName = sessionUser.name;
        const id = String((body && body.id) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 120);
        const pkReq = String((body && body.pairKey) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 130);
        const fromSlugReq = slugify(body && body.fromSlug);

        let chKey = null;
        let ch = null;
        const tryPairKey = pkReq || (fromSlugReq ? canonicalPairKey(fromSlugReq, meSlug) : null);
        if (tryPairKey) {
          const found = await store.get("challenges/pair/" + tryPairKey, { type: "json" }).catch(() => null);
          if (found && (!id || found.id === id)) {
            chKey = "challenges/pair/" + tryPairKey;
            ch = found;
          }
        }
        if (!ch && id) {
          const legacyPath = `challenges/${meSlug}/${id}`;
          const found = await store.get(legacyPath, { type: "json" }).catch(() => null);
          if (found) {
            chKey = legacyPath;
            ch = found;
          }
        }
        if (!ch || ch.toSlug !== meSlug) {
          return json({ ok: false, error: "Utmaningen finns inte längre." }, 404);
        }
        if (!ch.expiresAt || Date.parse(ch.expiresAt) <= Date.now()) {
          if (chKey) await store.delete(chKey).catch(() => {});
          return json({ ok: false, error: "Utmaningen har gått ut." }, 410);
        }

        const gamesStore = getStore({ name: "games", consistency: "strong" });
        try {
          const out = await withPairLock(gamesStore, ch.fromSlug, meSlug, async () => {
            const freshCh = await store.get(chKey, { type: "json" }).catch(() => null);
            if (!freshCh || freshCh.toSlug !== meSlug) {
              return { status: 404, body: { ok: false, error: "Utmaningen finns inte längre." } };
            }
            const existing = await findOngoingMatchForPair(gamesStore, freshCh.fromSlug, meSlug, {
              excludeRoomCode: freshCh.roomCode || null,
            });
            if (existing) {
              await store.delete(chKey).catch(() => {});
              return {
                status: 200,
                body: {
                  ok: true,
                  status: "already_playing",
                  roomCode: existing.roomCode,
                  existingGame: { roomCode: existing.roomCode, matchId: existing.matchId, opponentName: freshCh.fromName || freshCh.fromSlug },
                  message: "Du har redan en match igång mot " + (freshCh.fromName || freshCh.fromSlug) + ".",
                },
              };
            }
            if (freshCh.roomCode) {
              // Per-match lock around the read-modify-write of the existing legacy room.
              // The challenge is only removed once the lock is held, so a busy lock (409)
              // leaves both the challenge and the room untouched.
              const legacyOut = await withMatchLock(gamesStore, freshCh.roomCode, async () => {
              const lg = await gamesStore.get("games/" + freshCh.roomCode, { type: "json" }).catch(() => null);
              if (lg && lg.status !== "finished") {
                await store.delete(chKey).catch(() => {});
                lg.guest = {
                  slug: meSlug,
                  name: meName,
                  joined: true,
                  secret: (lg.guest && lg.guest.secret) || null,
                  guesses: (lg.guest && lg.guest.guesses) || [],
                  solved: Boolean(lg.guest && lg.guest.solved),
                  gaveUp: Boolean(lg.guest && lg.guest.gaveUp),
                  archived: false,
                };
                if (lg.host) lg.host.archived = false;
                if (lg.status === "waiting_guest") lg.status = "setup";
                lg.updatedAt = now;
                if (freshCh.unranked === true) lg.unranked = true;
                await gamesStore.setJSON("games/" + lg.roomCode, lg);
                await setActivePairRef(gamesStore, lg);
                return { status: 200, body: { ok: true, status: "accepted", roomCode: lg.roomCode, matchId: lg.matchId, timeControl: lg.timeControl, isLive: lg.isLive === true, unranked: lg.unranked === true } };
              }
              return null;
              });
              if (legacyOut) return legacyOut;
            }
            await store.delete(chKey).catch(() => {});
            const newGame = await createAcceptedPairMatch(gamesStore, {
              hostSlug: freshCh.fromSlug,
              hostName: freshCh.fromName || freshCh.fromSlug,
              guestSlug: meSlug,
              guestName: meName,
              timeControl: freshCh.timeControl === "blitz10" ? "blitz10" : "normal",
              // Snabbmatch is always Live, also for challenges sent before this change.
              isLive: freshCh.timeControl === "blitz10" || freshCh.isLive === true,
              unranked: freshCh.unranked === true,
              lang: freshCh.lang === "en" ? "en" : "sv",
              now,
            });
            return { status: 200, body: { ok: true, status: "accepted", roomCode: newGame.roomCode, matchId: newGame.matchId, timeControl: newGame.timeControl, isLive: newGame.isLive, unranked: newGame.unranked === true, lang: newGame.lang === "en" ? "en" : "sv" } };
          });
          return json(out.body, out.status);
        } catch (e) {
          if (e && e.code === "PAIR_LOCK_BUSY") return json({ ok: false, error: e.message }, 409);
          if (isMatchLockBusyError(e)) return json({ ok: false, code: "MATCH_LOCK_BUSY", error: MATCH_LOCK_BUSY_MSG }, 409);
          throw e;
        }
      }

      if (action === "declineChallenge" || action === "dismissChallenge" || action === "withdrawChallenge") {
        const denied = await requireAuth((body && body.toSlug) || (body && body.name));
        if (denied) return denied;
        const meSlug = sessionUser.slug;
        const id = String((body && body.id) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 120);
        const pkReq = String((body && body.pairKey) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 130);
        const otherSlug = slugify((body && (body.toSlug || body.fromSlug)) || "");
        const pk = pkReq || (otherSlug && otherSlug !== meSlug ? canonicalPairKey(meSlug, otherSlug) : null);

        if (pk) {
          const path = "challenges/pair/" + pk;
          const ch = await store.get(path, { type: "json" }).catch(() => null);
          if (ch) {
            const allowed = (action === "withdrawChallenge" && ch.fromSlug === meSlug)
              || (action !== "withdrawChallenge" && (ch.toSlug === meSlug || ch.fromSlug === meSlug));
            if (allowed) await store.delete(path).catch(() => {});
          }
        }
        if (action === "withdrawChallenge") {
          if (otherSlug && id) {
            const lp = `challenges/${otherSlug}/${id}`;
            const lch = await store.get(lp, { type: "json" }).catch(() => null);
            if (lch && lch.fromSlug === meSlug) await store.delete(lp).catch(() => {});
          }
          if (otherSlug) {
            const lkeys = await listAll(store, `challenges/${otherSlug}/`);
            for (const lk of lkeys) {
              const lch = await store.get(lk, { type: "json" }).catch(() => null);
              if (lch && lch.fromSlug === meSlug && lch.toSlug === otherSlug) {
                await store.delete(lk).catch(() => {});
              }
            }
          }
        } else {
          if (id) {
            await store.delete(`challenges/${meSlug}/${id}`).catch(() => {});
          }
          if (otherSlug) {
            const lkeys = await listAll(store, `challenges/${meSlug}/`);
            for (const lk of lkeys) {
              const lch = await store.get(lk, { type: "json" }).catch(() => null);
              if (lch && lch.fromSlug === otherSlug && lch.toSlug === meSlug) {
                await store.delete(lk).catch(() => {});
              }
            }
          }
        }
        return json({ ok: true });
      }

      if (action === "win") {
        return json({ ok: false, error: "Använd action: match för onlinematcher." }, 400);
      }

      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    } catch (e) {
      console.error("scoreboard POST failed", e);
      return json({ ok: false, error: "Kunde inte spara." }, 500);
    }
  }

  return json({ ok: false, error: "Metoden stöds inte." }, 405);
};

export const config = { path: "/api/scoreboard", method: ["GET", "POST"] };
