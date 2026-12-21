import { getStore } from "@netlify/blobs";
import { getSessionUser } from "./_auth.mjs";
import { sendChallengeEmail } from "./_notifications.mjs";

// Random matchmaking ("Slumpad utmaning").
//   queue/<slug>   -> { slug, name, joinedAt }
//   matched/<slug> -> { roomCode, opponentName, createdAt }   (consumed by that player's next GET)
const MM_STORE = { name: "matchmaking", consistency: "strong" };
const STALE_MS = 15 * 60 * 1000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function listKeys(store, prefix) {
  const keys = [];
  for await (const page of store.list({ prefix, paginate: true })) for (const b of page.blobs) keys.push(b.key);
  return keys;
}

async function readQueue(store) {
  const keys = await listKeys(store, "queue/");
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
      const queue = await readQueue(store);
      const m = await store.get("matched/" + me.slug, { type: "json" }).catch(() => null);
      if (m && m.roomCode && Date.parse(m.createdAt || "") >= Date.now() - STALE_MS) {
        await store.delete("matched/" + me.slug).catch(() => {});
        return json({ ok: true, status: "matched", roomCode: m.roomCode, opponentName: m.opponentName });
      }
      const queued = queue.some((q) => q.slug === me.slug);
      return json({ ok: true, status: queued ? "waiting" : "idle", waitingCount: queue.filter((q) => q.slug !== me.slug).length });
    }
    if (req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
      const action = body && body.action;
      if (action === "cancel") {
        await store.delete("queue/" + me.slug).catch(() => {});
        await store.delete("matched/" + me.slug).catch(() => {});
        return json({ ok: true, status: "idle" });
      }
      if (action === "join") {
        await pruneMatched(store);
        // A pairing that already happened for me wins over re-queueing
        const pending = await store.get("matched/" + me.slug, { type: "json" }).catch(() => null);
        if (pending && pending.roomCode) {
          await store.delete("matched/" + me.slug).catch(() => {});
          await store.delete("queue/" + me.slug).catch(() => {});
          return json({ ok: true, status: "matched", roomCode: pending.roomCode, opponentName: pending.opponentName });
        }
        const queue = await readQueue(store);
        const other = queue.find((q) => q.slug !== me.slug);
        if (other) {
          await store.delete("queue/" + other.slug);
          await store.delete("queue/" + me.slug).catch(() => {});
          const games = getStore({ name: "games", consistency: "strong" });
          const roomCode = await newRoomCode(games);
          const now = new Date().toISOString();
          const game = {
            roomCode,
            matchId: "m-" + roomCode + "-" + Date.now().toString(36),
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
          await store.setJSON("matched/" + other.slug, { roomCode, opponentName: me.name, createdAt: now });
          try { await sendChallengeEmail({ toSlug: other.slug, fromName: me.name, roomCode, isRandom: true }); } catch (e) {}
          return json({ ok: true, status: "matched", roomCode, opponentName: other.name });
        }
        await store.setJSON("queue/" + me.slug, { slug: me.slug, name: me.name, joinedAt: new Date().toISOString() });
        return json({ ok: true, status: "waiting", waitingCount: 0 });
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
