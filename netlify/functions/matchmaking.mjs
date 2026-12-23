import { getStore } from "@netlify/blobs";
import { getSessionUser } from "./_auth.mjs";
import { sendChallengeEmail } from "./_notifications.mjs";
import { TURN_TIMEOUT_MS, BLITZ_TURN_TIMEOUT_MS, cleanTimeControl } from "./games.mjs";

// Random matchmaking ("Slumpad utmaning") with separate queues per time control:
//   queue/<slug>          -> normal (48h/turn) queue { slug, name, joinedAt, timeControl: "normal" }
//   queue-blitz10/<slug>  -> Snabbmatch (10 min/turn) queue { slug, name, joinedAt, timeControl: "blitz10" }
//   matched/<slug>        -> { roomCode, opponentName, timeControl, createdAt } (consumed by next GET)
const MM_STORE = { name: "matchmaking", consistency: "strong" };
const STALE_MS = 15 * 60 * 1000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export function queuePrefixFor(timeControl) {
  return cleanTimeControl(timeControl) === "blitz10" ? "queue-blitz10/" : "queue/";
}

async function listKeys(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) for (const b of page.blobs) keys.push(b.key);
  return keys;
}

async function readQueue(store, timeControl = "normal") {
  const prefix = queuePrefixFor(timeControl);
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
        waitingCount: activeQueue.filter((q) => q.slug !== me.slug).length,
        waitingNormal: normalQueue.filter((q) => q.slug !== me.slug).length,
        waitingBlitz10: blitzQueue.filter((q) => q.slug !== me.slug).length,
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
          store.delete("matched/" + me.slug).catch(() => {}),
        ]);
        return json({ ok: true, status: "idle" });
      }
      if (action === "join") {
        const timeControl = cleanTimeControl(body && (body.timeControl || body.mode));
        const turnTimeLimitMs = timeControl === "blitz10" ? BLITZ_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS;
        const myPrefix = queuePrefixFor(timeControl);
        const otherPrefix = queuePrefixFor(timeControl === "blitz10" ? "normal" : "blitz10");
        await pruneMatched(store);
        // A pairing that already happened for me wins over re-queueing
        const pending = await store.get("matched/" + me.slug, { type: "json" }).catch(() => null);
        if (pending && pending.roomCode) {
          await Promise.all([
            store.delete("matched/" + me.slug).catch(() => {}),
            store.delete("queue/" + me.slug).catch(() => {}),
            store.delete("queue-blitz10/" + me.slug).catch(() => {}),
          ]);
          return json({
            ok: true,
            status: "matched",
            roomCode: pending.roomCode,
            opponentName: pending.opponentName,
            timeControl: cleanTimeControl(pending.timeControl),
          });
        }
        // Leave the other queue so a player is never queued in both at once
        await store.delete(otherPrefix + me.slug).catch(() => {});
        const queue = await readQueue(store, timeControl);
        const other = queue.find((q) => q.slug !== me.slug);
        if (other) {
          await store.delete(myPrefix + other.slug);
          await store.delete(myPrefix + me.slug).catch(() => {});
          const games = getStore({ name: "games", consistency: "strong" });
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
            host: player(other.slug, other.name),
            guest: player(me.slug, me.name),
          };
          await games.setJSON("games/" + roomCode, game);
          await store.setJSON("matched/" + other.slug, { roomCode, opponentName: me.name, timeControl, createdAt: now });
          try { await sendChallengeEmail({ toSlug: other.slug, fromName: me.name, roomCode, isRandom: true }); } catch (e) {}
          return json({ ok: true, status: "matched", roomCode, opponentName: other.name, timeControl });
        }
        await store.setJSON(myPrefix + me.slug, { slug: me.slug, name: me.name, timeControl, joinedAt: new Date().toISOString() });
        return json({ ok: true, status: "waiting", timeControl, waitingCount: 0 });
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
