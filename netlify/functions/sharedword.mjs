import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { getSessionUser, json, slugify } from "./_auth.mjs";
import { acquireMatchLock, MATCH_LOCK_BUSY_MSG } from "./_matchlock.mjs";
import { SHARED_WORD_LIST, SHARED_VALID_GUESSES } from "./_wordlist.mjs";
import { EN_WORD_LIST, EN_VALID_WORDS } from "./_wordlist_en.mjs";

// ===== RB-49 "Samma ord": shared-word race mode (2-6 players, unranked) =====
// Separate Blobs store "sharedword"; rooms under "sw/<roomCode>". Match locks live in the same
// store under "match-locks/sw-<roomCode>" (the per-match lock from PR #42, reused).
// The secret word is stored only server-side and is returned to a client only when that client
// has finished (solved / gave up) or the match is over.

const STORE = { name: "sharedword", consistency: "strong" };
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 6;
export const LOBBY_TTL_MS = 24 * 60 * 60 * 1000;   // lobby never started
export const IDLE_TTL_MS = 48 * 60 * 60 * 1000;    // playing match without any guess/action
export const MAX_GUESSES = 60;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// RB-69: svenska gissningar får även vara vardaglig slang (SHARED_GUESS_ONLY); hemliga ord slumpas bara ur SHARED_WORD_LIST.
const VALID = new Set(SHARED_VALID_GUESSES);
const VALID_EN = new Set(EN_VALID_WORDS);
// Word language: missing means Swedish ("sv"); only English rooms store lang: "en".
function roomLang(room) { return room && room.lang === "en" ? "en" : "sv"; }

function cleanRoomCode(raw) {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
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
// Same scoring as games.mjs scoreGuess (total matching letters, exact positions).
export function scoreGuess(secretWord, guessWord) {
  const s = secretWord.toLowerCase();
  const g = guessWord.toLowerCase();
  let exact = 0;
  const sc = {}, gc = {};
  for (let i = 0; i < 4; i++) {
    if (s[i] === g[i]) exact++;
    sc[s[i]] = (sc[s[i]] || 0) + 1;
    gc[g[i]] = (gc[g[i]] || 0) + 1;
  }
  let total = 0;
  for (const ch in gc) total += Math.min(gc[ch], sc[ch] || 0);
  return { total, exact, scoreText: total + "-" + exact, isPerfect: exact === 4 && total === 4 };
}
function randomCode() {
  let c = "";
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  for (const b of rnd) c += CODE_CHARS[b % CODE_CHARS.length];
  return c;
}
function pickSecret(exclude, lang = "sv") {
  const pool = (lang === "en" ? EN_WORD_LIST : SHARED_WORD_LIST).filter((w) => w !== exclude);
  return pool[crypto.randomInt(pool.length)];
}
const key = (code) => "sw/" + code;
const lockName = (code) => "sw-" + code;

function isDone(p) { return !!(p.solved || p.gaveUp); }

// Idempotent expiry: lobby > 24h, or playing match with no activity for 48h.
// Non-mutating check used by GET so that polling does not need the match lock.
export function isExpired(room, nowMs) {
  if (!room || room.status === "finished") return false;
  const ref = Date.parse(room.status === "lobby" ? room.createdAt : (room.lastActivityAt || room.startedAt || room.createdAt));
  if (!isFinite(ref)) return false;
  const ttl = room.status === "lobby" ? LOBBY_TTL_MS : IDLE_TTL_MS;
  return nowMs - ref >= ttl;
}

export function applyExpiry(room, nowMs) {
  if (!room || room.status === "finished") return false;
  const ref = Date.parse(room.status === "lobby" ? room.createdAt : (room.lastActivityAt || room.startedAt || room.createdAt));
  if (!isFinite(ref)) return false;
  const ttl = room.status === "lobby" ? LOBBY_TTL_MS : IDLE_TTL_MS;
  if (nowMs - ref < ttl) return false;
  room.status = "finished";
  room.finishedAt = new Date(nowMs).toISOString();
  room.finishReason = "expired";
  for (const p of room.players) if (!isDone(p)) { p.gaveUp = true; p.expired = true; }
  computeResults(room);
  return true;
}

// Early end: everyone done, or no one still guessing can reach (beat or tie) the best solved count.
export function maybeFinish(room, nowIso) {
  if (room.status !== "playing") return false;
  const active = room.players.filter((p) => !isDone(p));
  const solved = room.players.filter((p) => p.solved);
  const best = solved.length ? Math.min(...solved.map((p) => p.guesses.length)) : Infinity;
  const canStill = active.some((p) => p.guesses.length < best);
  if (active.length === 0 || !canStill) {
    room.status = "finished";
    room.finishedAt = nowIso;
    room.finishReason = active.length === 0 ? "all_done" : "decided";
    for (const p of active) { p.closed = true; }
    computeResults(room);
    return true;
  }
  return false;
}

export function computeResults(room) {
  const rows = room.players.map((p) => ({
    slug: p.slug,
    solved: !!p.solved,
    count: p.guesses.length,
  }));
  const solved = rows.filter((r) => r.solved);
  const best = solved.length ? Math.min(...solved.map((r) => r.count)) : null;
  room.results = rows.map((r) => ({
    slug: r.slug,
    solved: r.solved,
    guesses: r.count,
    winner: r.solved && r.count === best,
  }));
  room.winnerSlugs = room.results.filter((r) => r.winner).map((r) => r.slug);
}

function publicGuess(g) {
  return { word: g.word.toUpperCase(), total: g.total, exact: g.exact, scoreText: g.scoreText, isPerfect: !!g.isPerfect };
}

export function viewFor(room, slug) {
  const me = room.players.find((p) => p.slug === slug) || null;
  const finished = room.status === "finished";
  const meDone = !!(me && (isDone(me) || me.closed));
  const showSecret = finished || (room.status === "playing" && meDone);
  const v = {
    roomCode: room.roomCode,
    status: room.status,
    hostSlug: room.hostSlug,
    lang: roomLang(room),
    round: room.round || 1,
    createdAt: room.createdAt,
    startedAt: room.startedAt || null,
    finishedAt: room.finishedAt || null,
    finishReason: room.finishReason || null,
    maxPlayers: MAX_PLAYERS,
    minPlayers: MIN_PLAYERS,
    you: me ? {
      slug: me.slug,
      left: !!me.left,
      isHost: me.slug === room.hostSlug,
      guesses: (me.guesses || []).map(publicGuess),
      solved: !!me.solved,
      gaveUp: !!me.gaveUp,
      done: meDone,
    } : null,
    isMember: !!me,
    players: room.players.map((p) => ({
      slug: p.slug,
      name: p.name,
      isHost: p.slug === room.hostSlug,
      guessCount: (p.guesses || []).length,
      solved: !!p.solved,
      gaveUp: !!p.gaveUp,
      finished: !!(isDone(p) || p.closed),
      isYou: p.slug === slug,
    })),
  };
  if (showSecret && room.secret) v.secret = room.secret.toUpperCase();
  if (finished) {
    v.results = (room.results || []).map((r) => {
      const p = room.players.find((x) => x.slug === r.slug) || {};
      return { slug: r.slug, name: p.name, solved: r.solved, guesses: r.guesses, winner: r.winner, gaveUp: !!p.gaveUp };
    }).sort((a, b) => (b.solved - a.solved) || (a.solved ? a.guesses - b.guesses : 0));
    v.winnerSlugs = room.winnerSlugs || [];
    // After the end everyone may see everyone's guesses (the match is over).
    v.reveal = room.players.map((p) => ({ slug: p.slug, name: p.name, guesses: (p.guesses || []).map(publicGuess) }));
  }
  return v;
}

async function save(store, room) {
  await store.setJSON(key(room.roomCode), room);
}

export default async function handler(req) {
  const store = getStore(STORE);
  const url = new URL(req.url);
  const sessionUser = await getSessionUser(req);
  if (!sessionUser) return json({ ok: false, error: "Logga in för att spela online." }, 401);
  const slug = sessionUser.slug;
  const name = sessionUser.name;

  if (req.method === "GET") {
    const code = cleanRoomCode(url.searchParams.get("room"));
    if (code.length < 4) return json({ ok: false, error: "Ogiltig rumskod." }, 400);
    let room = await store.get(key(code), { type: "json" }).catch(() => null);
    if (!room) return json({ ok: false, error: "Hittade inget rum med den koden." }, 404);
    if (!room.players.some((p) => p.slug === slug)) return json({ ok: false, error: "Du är inte med i det här rummet.", notMember: true }, 403);
    if (isExpired(room, Date.now())) {
      const release = await acquireMatchLock(store, lockName(code));
      if (release) {
        try {
          room = await store.get(key(code), { type: "json" }).catch(() => null) || room;
          if (applyExpiry(room, Date.now())) await save(store, room);
        } finally { await release(); }
      }
    }
    return json({ ok: true, room: viewFor(room, slug), serverTime: new Date().toISOString() });
  }

  if (req.method !== "POST") return json({ ok: false, error: "Metod stöds inte." }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
  const action = body && body.action;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  if (action === "create") {
    for (let i = 0; i < 20; i++) {
      const code = randomCode();
      const room = {
        mode: "shared_word",
        ...(body && body.lang === "en" ? { lang: "en" } : {}),
        roomCode: code,
        hostSlug: slug,
        status: "lobby",
        round: 1,
        createdAt: now,
        updatedAt: now,
        secret: null,
        players: [{ slug, name, guesses: [], solved: false, gaveUp: false, joinedAt: now }],
      };
      // onlyIfNew: an existing room is never overwritten.
      const res = await store.setJSON(key(code), room, { onlyIfNew: true });
      if (!(res && res.modified === false)) return json({ ok: true, room: viewFor(room, slug) });
    }
    return json({ ok: false, error: "Kunde inte skapa rumskod." }, 500);
  }

  const code = cleanRoomCode(body && body.roomCode);
  if (code.length < 4) return json({ ok: false, error: "Ogiltig rumskod." }, 400);
  let release = null;
  try {
    release = await acquireMatchLock(store, lockName(code));
    if (!release) return json({ ok: false, code: "MATCH_LOCK_BUSY", error: MATCH_LOCK_BUSY_MSG }, 409);
    const room = await store.get(key(code), { type: "json" }).catch(() => null);
    if (!room) return json({ ok: false, error: "Hittade inget rum med den koden." }, 404);
    const expired = applyExpiry(room, nowMs);
    const me = room.players.find((p) => p.slug === slug) || null;

    if (action === "join") {
      if (me && me.left && room.status === "lobby") {
        delete me.left;
        room.updatedAt = now;
        await save(store, room);
        return json({ ok: true, room: viewFor(room, slug) });
      }
      if (me) { if (expired) await save(store, room); return json({ ok: true, room: viewFor(room, slug) }); }
      if (room.status === "lobby" && room.players.length >= MAX_PLAYERS) {
        return json({ ok: false, error: "Rummet är fullt (max " + MAX_PLAYERS + " spelare)." }, 409);
      }
      if (room.status !== "lobby") return json({ ok: false, error: "Matchen har redan börjat eller är slut." }, 409);
      room.players.push({ slug, name, guesses: [], solved: false, gaveUp: false, joinedAt: now });
      room.updatedAt = now;
      await save(store, room);
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (!me) return json({ ok: false, error: "Du är inte med i det här rummet.", notMember: true }, 403);
    if (expired) { await save(store, room); return json({ ok: true, expired: true, room: viewFor(room, slug) }); }

    if (action === "start") {
      if (room.hostSlug !== slug) return json({ ok: false, error: "Bara den som skapade rummet kan starta." }, 403);
      if (room.status !== "lobby") return json({ ok: false, error: "Matchen har redan startat." }, 409);
      if (room.players.length < MIN_PLAYERS) return json({ ok: false, error: "Minst " + MIN_PLAYERS + " spelare behövs." }, 400);
      room.secret = pickSecret(room.prevSecret || null, roomLang(room));
      room.status = "playing";
      room.startedAt = now;
      room.lastActivityAt = now;
      room.updatedAt = now;
      await save(store, room);
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (action === "guess") {
      if (room.status !== "playing") return json({ ok: false, error: room.status === "lobby" ? "Matchen har inte börjat än." : "Matchen är slut." }, 409);
      if (isDone(me)) return json({ ok: false, error: "Du har redan avslutat." }, 409);
      const word = cleanWord(body.guess, roomLang(room));
      if (!word) return json({ ok: false, error: "Skriv ett ord med 4 olika bokstäver." }, 400);
      if (!(roomLang(room) === "en" ? VALID_EN : VALID).has(word)) return json({ ok: false, error: "Ordet finns inte i ordlistan." }, 400);
      if ((me.guesses || []).some((g) => g.word === word)) return json({ ok: false, error: "Du har redan gissat det ordet." }, 400);
      if (me.guesses.length >= MAX_GUESSES) {
        me.gaveUp = true;
      } else {
        const sc = scoreGuess(room.secret, word);
        me.guesses.push({ word, total: sc.total, exact: sc.exact, scoreText: sc.scoreText, isPerfect: sc.isPerfect, at: now });
        if (sc.isPerfect) { me.solved = true; me.solvedAt = now; }
      }
      room.lastActivityAt = now;
      room.updatedAt = now;
      maybeFinish(room, now);
      await save(store, room);
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (action === "give_up" || action === "leave") {
      if (room.status === "lobby") {
        // Leaving the lobby: remove the player. Host leaving closes the lobby.
        if (room.hostSlug === slug) {
          room.status = "finished";
          room.finishedAt = now;
          room.finishReason = "closed";
          computeResults(room);
        } else {
          room.players = room.players.filter((p) => p.slug !== slug);
          room.updatedAt = now;
        }
        await save(store, room);
        return json({ ok: true, left: true, room: room.status === "finished" ? null : viewFor(room, slug) });
      }
      if (room.status === "finished") {
        // Leaving from the result screen: mark as left so the player is not carried into a rematch.
        if (!me.left) {
          me.left = true;
          room.updatedAt = now;
          if (room.players.every((p) => p.left)) {
            room.finishReason = "closed";
          } else if (room.hostSlug === slug) {
            const next = room.players.find((p) => !p.left);
            if (next) room.hostSlug = next.slug;
          }
          await save(store, room);
        }
        return json({ ok: true, left: true, room: room.finishReason === "closed" ? null : viewFor(room, slug) });
      }
      if (room.status === "playing" && !isDone(me)) {
        me.gaveUp = true;
        me.gaveUpAt = now;
        room.lastActivityAt = now;
        room.updatedAt = now;
        maybeFinish(room, now);
        await save(store, room);
      }
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (action === "kick") {
      if (room.hostSlug !== slug) return json({ ok: false, error: "Bara värden kan ta bort spelare." }, 403);
      if (room.status !== "lobby") return json({ ok: false, error: "Spelare kan bara tas bort innan matchen startat." }, 409);
      const target = String((body && body.target) || "");
      if (!target || target === slug) return json({ ok: false, error: "Du kan inte ta bort dig själv." }, 400);
      if (!room.players.some((p) => p.slug === target)) return json({ ok: false, error: "Spelaren är inte med i rummet." }, 404);
      room.players = room.players.filter((p) => p.slug !== target);
      room.updatedAt = now;
      await save(store, room);
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (action === "rematch") {
      if (room.status !== "finished") return json({ ok: false, error: "Matchen är inte slut än." }, 409);
      if (room.finishReason === "closed") return json({ ok: false, error: "Rummet är stängt." }, 409);
      room.prevSecret = room.secret || room.prevSecret || null;
      room.secret = null;
      room.status = "lobby";
      room.round = (room.round || 1) + 1;
      room.createdAt = now;
      room.updatedAt = now;
      room.startedAt = null;
      room.finishedAt = null;
      room.finishReason = null;
      room.results = null;
      room.winnerSlugs = null;
      room.lastActivityAt = null;
      // Keep everyone from the finished round except those who left the result screen.
      room.players = room.players.filter((p) => !p.left);
      if (room.players.length === 0) {
        room.status = "finished";
        room.finishReason = "closed";
        await save(store, room);
        return json({ ok: false, error: "Rummet är stängt." }, 409);
      }
      for (const p of room.players) { p.guesses = []; p.solved = false; p.gaveUp = false; p.closed = false; p.expired = false; delete p.solvedAt; delete p.gaveUpAt; }
      if (!room.players.some((p) => p.slug === room.hostSlug)) room.hostSlug = room.players[0].slug;
      await save(store, room);
      return json({ ok: true, room: viewFor(room, slug) });
    }

    if (action === "state") return json({ ok: true, room: viewFor(room, slug) });
    return json({ ok: false, error: "Okänd åtgärd." }, 400);
  } catch (e) {
    console.error("sharedword failed", e);
    return json({ ok: false, error: "Något gick fel. Försök igen." }, 500);
  } finally {
    if (release) await release();
  }
}

export const config = { path: "/api/sharedword", method: ["GET", "POST"] };
