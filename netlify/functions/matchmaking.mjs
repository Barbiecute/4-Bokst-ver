import { getStore } from "@netlify/blobs";
import { getSessionUser } from "./_auth.mjs";
import { sendChallengeEmail } from "./_notifications.mjs";
import { TURN_TIMEOUT_MS, BLITZ_TURN_TIMEOUT_MS, cleanTimeControl } from "./games.mjs";
import { withPairLock, findOngoingMatchForPair, setActivePairRef, createRoomWithGeneratedCode } from "./_pairs.mjs";

// Random matchmaking ("Slumpad utmaning") with separate queues per time control:
//   queue/<slug>          -> normal (48h/turn) queue { slug, name, joinedAt, timeControl: "normal" }
//   queue-blitz10/<slug>  -> Snabbmatch (10 min/turn) queue { slug, name, joinedAt, timeControl: "blitz10" }
//   queue-blitz10-live/<slug> -> legacy Live Snabbmatch queue (older clients). Snabbmatch is always Live now,
//                                so both Snabbmatch queues are treated as ONE queue.
//   matched/<slug>        -> { roomCode, opponentName, timeControl, isLive, createdAt } (consumed by next GET)
const MM_STORE = { name: "matchmaking", consistency: "strong" };
const STALE_MS = 15 * 60 * 1000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// Kept for compatibility: Snabbmatch always uses the shared Snabbmatch queue now.
export function queuePrefixFor(timeControl, isLive = false) {
  if (cleanTimeControl(timeControl) !== "blitz10") return "queue/";
  return "queue-blitz10/";
}
const BLITZ_PREFIXES = ["queue-blitz10/", "queue-blitz10-live/"];
function prefixesFor(timeControl) {
  return cleanTimeControl(timeControl) === "blitz10" ? BLITZ_PREFIXES : ["queue/"];
}
const ALL_QUEUE_PREFIXES = ["queue/", "queue-blitz10/", "queue-blitz10-live/"];

async function listKeys(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) for (const b of page.blobs) keys.push(b.key);
  return keys;
}

async function readQueue(store, timeControl = "normal") {
  // Snabbmatch: merge the current queue and the legacy Live queue into one.
  const keys = (await Promise.all(prefixesFor(timeControl).map((p) => listKeys(store, p)))).flat();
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

const player = (slug, name) => ({ slug, name, joined: true, secret: null, guesses: [], solved: false, gaveUp: false, archived: false });

export default async (req) => {
  const me = await getSessionUser(req);
  if (!me) return json({ ok: false, error: "Logga in för att spela en slumpad utmaning." }, 401);
  const store = getStore(MM_STORE);
  try {
    if (req.method === "GET") {
      const url = new URL(req.url);
      const reqMode = url.searchParams.get("mode");
      const [normalQueue, blitzQueue] = await Promise.all([readQueue(store, "normal"), readQueue(store, "blitz10")]);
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
      const inBlitz = blitzQueue.some((q) => q.slug === me.slug);
      const inNormal = normalQueue.some((q) => q.slug === me.slug);
      const activeMode = inBlitz ? "blitz10" : (inNormal ? "normal" : cleanTimeControl(reqMode));
      const activeQueue = activeMode === "blitz10" ? blitzQueue : normalQueue;
      const queued = inBlitz || inNormal;
      return json({
        ok: true,
        status: queued ? "waiting" : "idle",
        timeControl: activeMode,
        isLive: inBlitz,
        waitingCount: activeQueue.filter((q) => q.slug !== me.slug).length,
        waitingNormal: normalQueue.filter((q) => q.slug !== me.slug).length,
        waitingBlitz10: blitzQueue.filter((q) => q.slug !== me.slug).length,
        waitingBlitz10Live: 0,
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
        // Snabbmatch is always Live; all Snabbmatch players share one queue.
        const isLive = timeControl === "blitz10";
        const turnTimeLimitMs = timeControl === "blitz10" ? BLITZ_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS;
        const myPrefixes = prefixesFor(timeControl);
        const myPrefix = myPrefixes[0];
        const otherPrefixes = ALL_QUEUE_PREFIXES.filter((p) => !myPrefixes.includes(p));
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
              // Re-verify candidate is still waiting in this queue (either Snabbmatch prefix)
              let stillQueued = null;
              for (const p of myPrefixes) {
                const v = await store.get(p + other.slug, { type: "json" }).catch(() => null);
                if (v && v.slug === other.slug) { stillQueued = v; break; }
              }
              if (!stillQueued) return null;
              await Promise.all(myPrefixes.flatMap((p) => [store.delete(p + other.slug).catch(() => {}), store.delete(p + me.slug).catch(() => {})]));
              const now = new Date().toISOString();
              const buildGame = (roomCode) => ({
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
              });
              // Atomic create with a server-generated code: never overwrites an existing room,
              // retries with a new random code on collision.
              const game = await createRoomWithGeneratedCode(games, buildGame);
              const roomCode = game.roomCode;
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
        // Move myself out of the legacy Live queue so I am queued only once
        await Promise.all(myPrefixes.slice(1).map((p) => store.delete(p + me.slug).catch(() => {})));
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
