import { getStore } from "@netlify/blobs";
import { getSessionUser } from "./_auth.mjs";
import { sendChallengeEmail } from "./_notifications.mjs";
import { TURN_TIMEOUT_MS, BLITZ_TURN_TIMEOUT_MS, cleanTimeControl } from "./games.mjs";
import { withPairLock, findOngoingMatchForPair, setActivePairRef } from "./_pairs.mjs";

// Random matchmaking ("Slumpad utmaning") with separate queues per time control:
//   queue/<slug>          -> normal (48h/turn) queue { slug, name, joinedAt, timeControl: "normal" }
//   queue-blitz10/<slug>  -> Snabbmatch (10 min/turn) queue { slug, name, joinedAt, timeControl: "blitz10" }
//   queue-blitz10-live/<slug> -> Live Snabbmatch queue (only players who opted into Live; matched only with each other)
//   matched/<slug>        -> { roomCode, opponentName, timeControl, isLive, createdAt } (consumed by next GET)
const MM_STORE = { name: "matchmaking", consistency: "strong" };
const STALE_MS = 15 * 60 * 1000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export function queuePrefixFor(timeControl, isLive = false) {
  if (cleanTimeControl(timeControl) !== "blitz10") return "queue/";
  return isLive ? "queue-blitz10-live/" : "queue-blitz10/";
}
const ALL_QUEUE_PREFIXES = ["queue/", "queue-blitz10/", "queue-blitz10-live/"];
function wantsLive(body) {
  return !!(body && (body.isLive === true || body.live === true));
}

async function listKeys(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) for (const b of page.blobs) keys.push(b.key);
  return keys;
}

async function readQueue(store, timeControl = "normal", isLive = false) {
  const prefix = queuePrefixFor(timeControl, isLive);
  const keys = await listKeys(store, prefix);
  const items = await Promise.all(keys.map((k) => store.get(k, { type: "json" }).then((v) => ({ k, v })).catch(() => ({ k, v: null }))));
  const cutoff = Date.now() - STALE_MS;
  const live = [];
  for (const { k, v } of items) {
    const t = v ? Date.parse(v.joinedAt || "") : NaN;
    if (!v || !v.slug || !isFinite(t) || t < cutoff) await store.delete(k).catch(() => {});
    else live.push(v);
  }
  live.sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)));
  return live;
}

async function pruneMatched(store) {
  const keys = await listKeys(store, "matched/");
  const cutoff = Date.now() - STALE_MS;
  for (const k of keys) {
    const v = await store.get(k, { type: "json" }).catch(() => null);
    if (!v || !(Date.parse(v.createdAt || "") >= cutoff)) await store.delete(k).catch(() => {});
  }
}

async function newRoomCode(games) {
  for (let i = 0; i < 20; i++) {
    let c = "";
    const rnd = crypto.getRandomValues(new Uint8Array(6));
    for (const b of rnd) c += CODE_CHARS[b % CODE_CHARS.length];
    const exists = await games.get("games/" + c, { type: "json" }).catch(() => null);
    if (!exists) return c;
  }
  throw new Error("no room code");
}

const player = (slug, name) => ({ slug, name, joined: true, secret: null, guesses: [], solved: false, gaveUp: false, archived: false });

export default async (req) => {
  const me = await getSessionUser(req);
  if (!me) return json({ ok: false, error: "Logga in för att spela en slumpad utmaning." }, 401);
  const store = getStore(MM_STORE);
  try {
    if (req.method === "GET") {
      const url = new URL(req.url);
      const reqMode = url.searchParams.get("mode");
      const [normalQueue, blitzQueue, blitzLiveQueue] = await Promise.all([readQueue(store, "normal"), readQueue(store, "blitz10"), readQueue(store, "blitz10", true)]);
      const m = await store.get("matched/" + me.slug, { type: "json" }).catch(() => null);
      if (m && m.roomCode && Date.parse(m.createdAt || "") >= Date.now() - STALE_MS) {
        await store.delete("matched/" + me.slug).catch(() => {});
        return json({
          ok: true,
          status: "matched",
          roomCode: m.roomCode,
          opponentName: m.opponentName,
          timeControl: cleanTimeControl(m.timeControl),
          isLive: m.isLive === true,
        });
      }
      const inBlitzLive = blitzLiveQueue.some((q) => q.slug === me.slug);
      const inBlitz = blitzQueue.some((q) => q.slug === me.slug);
      const inNormal = normalQueue.some((q) => q.slug === me.slug);
      const activeMode = (inBlitz || inBlitzLive) ? "blitz10" : (inNormal ? "normal" : cleanTimeControl(reqMode));
      const activeQueue = inBlitzLive ? blitzLiveQueue : (activeMode === "blitz10" ? blitzQueue : normalQueue);
      const queued = inBlitz || inNormal || inBlitzLive;
      return json({
        ok: true,
        status: queued ? "waiting" : "idle",
        timeControl: activeMode,
        isLive: inBlitzLive,
        waitingCount: activeQueue.filter((q) => q.slug !== me.slug).length,
        waitingNormal: normalQueue.filter((q) => q.slug !== me.slug).length,
        waitingBlitz10: blitzQueue.filter((q) => q.slug !== me.slug).length,
        waitingBlitz10Live: blitzLiveQueue.filter((q) => q.slug !== me.slug).length,
      });
    }
    if (req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
      const action = body && body.action;
      if (action === "cancel") {
        await Promise.all([
          store.delete("queue/" + me.slug).catch(() => {}),
          store.delete("queue-blitz10/" + me.slug).catch(() => {}),
          store.delete("queue-blitz10-live/" + me.slug).catch(() => {}),
          store.delete("matched/" + me.slug).catch(() => {}),
        ]);
        return json({ ok: true, status: "idle" });
      }
      if (action === "join") {
        const timeControl = cleanTimeControl(body && (body.timeControl || body.mode));
        // Live is opt-in and only for Snabbmatch: Live players only meet other Live players.
        const isLive = timeControl === "blitz10" && wantsLive(body);
        const turnTimeLimitMs = timeControl === "blitz10" ? BLITZ_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS;
        const myPrefix = queuePrefixFor(timeControl, isLive);
        const otherPrefixes = ALL_QUEUE_PREFIXES.filter((p) => p !== myPrefix);
        await pruneMatched(store);
        // A pairing that already happened for me wins over re-queueing
        const pending = await store.get("matched/" + me.slug, { type: "json" }).catch(() => null);
        if (pending && pending.roomCode) {
          await Promise.all([
            store.delete("matched/" + me.slug).catch(() => {}),
            ...ALL_QUEUE_PREFIXES.map((p) => store.delete(p + me.slug).catch(() => {})),
          ]);
          return json({
            ok: true,
            status: "matched",
            roomCode: pending.roomCode,
            opponentName: pending.opponentName,
            timeControl: cleanTimeControl(pending.timeControl),
            isLive: pending.isLive === true,
          });
        }
        // Leave the other queues so a player is never queued in two at once
        await Promise.all(otherPrefixes.map((p) => store.delete(p + me.slug).catch(() => {})));
        const queue = await readQueue(store, timeControl, isLive);
        const games = getStore({ name: "games", consistency: "strong" });
        const candidates = queue.filter((q) => q && q.slug && q.slug !== me.slug);
        for (const other of candidates) {
          let paired = null;
          try {
            paired = await withPairLock(games, me.slug, other.slug, async () => {
              // Never pair two players who already have an ongoing match
              const existing = await findOngoingMatchForPair(games, me.slug, other.slug);
              if (existing) return null;
              // Re-verify candidate is still waiting in this exact queue
              const stillQueued = await store.get(myPrefix + other.slug, { type: "json" }).catch(() => null);
              if (!stillQueued || stillQueued.slug !== other.slug) return null;
              await store.delete(myPrefix + other.slug);
              await store.delete(myPrefix + me.slug).catch(() => {});
              const roomCode = await newRoomCode(games);
              const now = new Date().toISOString();
              const game = {
                roomCode,
                matchId: "m-" + roomCode + "-" + Date.now().toString(36),
                timeControl,
                turnTimeLimitMs,
                createdAt: now,
                updatedAt: now,
                status: "setup",
                turn: "host",
                chat: [],
                random: true,
                isLive,
                host: player(other.slug, other.name),
                guest: player(me.slug, me.name),
              };
              await games.setJSON("games/" + roomCode, game);
              await setActivePairRef(games, game);
              await store.setJSON("matched/" + other.slug, { roomCode, opponentName: me.name, timeControl, isLive, createdAt: now });
              return { roomCode, opponentName: other.name, timeControl, isLive, otherSlug: other.slug };
            });
          } catch (e) {
            if (e && e.code === "PAIR_LOCK_BUSY") continue;
            throw e;
          }
          if (paired) {
            try { await sendChallengeEmail({ toSlug: paired.otherSlug, fromName: me.name, roomCode: paired.roomCode, isRandom: true }); } catch (e) {}
            return json({ ok: true, status: "matched", roomCode: paired.roomCode, opponentName: paired.opponentName, timeControl: paired.timeControl, isLive: paired.isLive });
          }
        }
        await store.setJSON(myPrefix + me.slug, { slug: me.slug, name: me.name, timeControl, isLive, joinedAt: new Date().toISOString() });
        return json({ ok: true, status: "waiting", timeControl, isLive, waitingCount: 0 });
      }
      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    }
    return json({ ok: false, error: "Metoden stöds inte." }, 405);
  } catch (e) {
    console.error("matchmaking failed", e);
    return json({ ok: false, error: "Matchningen misslyckades. Försök igen." }, 500);
  }
};

export const config = { path: "/api/matchmaking", method: ["GET", "POST"] };
