import { getStore } from "@netlify/blobs";
import { getSessionUser, slugify } from "./_auth.mjs";
import { buildBoard } from "./scoreboard.mjs";
import { getAllAvatars, avatarValue } from "./_avatar.mjs";
import { getFriendSlugs, setFriendSlugs } from "./_friends.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// Public, privacy-safe player card (never contains e-mail or auth data)
function card(p, avatars) {
  return {
    slug: p.slug,
    name: p.name || p.slug,
    avatar: avatarValue(avatars, p.slug),
    points: Number(p.points) || 0,
    rating: Number.isFinite(Number(p.rating)) ? Number(p.rating) : 1500,
    rd: Number.isFinite(Number(p.rd)) ? Number(p.rd) : 350,
    provisional: p.provisional !== false,
    wins: Number(p.wins) || 0,
    matchesPlayed: Number(p.matchesPlayed) || 0,
    lastSeen: p.lastSeen || null,
  };
}

async function directory(lang = "sv") {
  const [players, avatars] = await Promise.all([buildBoard(getStore({ name: "scoreboard", consistency: "strong" }), { lang: lang === "en" ? "en" : "sv" }), getAllAvatars()]);
  const map = new Map();
  for (const p of players) map.set(p.slug, card(p, avatars));
  return map;
}

function fold(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export default async (req) => {
  const me = await getSessionUser(req);
  if (!me) return json({ ok: false, error: "Logga in för att se dina vänner." }, 401);

  if (req.method === "GET") {
    try {
      const url = new URL(req.url);
      const q = fold((url.searchParams.get("q") || "").trim()).slice(0, 40);
      const [dir, slugs] = await Promise.all([directory(url.searchParams.get("lang") === "en" ? "en" : "sv"), getFriendSlugs(me.slug)]);
      const friends = slugs.map((s) => dir.get(s) || { slug: s, name: s, avatar: null, points: 0, rating: 1500, rd: 350, provisional: true, wins: 0, matchesPlayed: 0, lastSeen: null })
        .sort((a, b) => a.name.localeCompare(b.name, "sv"));
      const fset = new Set(slugs);
      let suggestions = [...dir.values()].filter((p) => p.slug !== me.slug && !fset.has(p.slug));
      if (q) {
        suggestions = suggestions.filter((p) => fold(p.name).includes(q) || p.slug.includes(q))
          .sort((a, b) => (fold(a.name).startsWith(q) ? 0 : 1) - (fold(b.name).startsWith(q) ? 0 : 1) || b.points - a.points);
      } else {
        suggestions.sort((a, b) => String(b.lastSeen || "").localeCompare(String(a.lastSeen || "")));
      }
      return json({ ok: true, friends, suggestions: suggestions.slice(0, 8) });
    } catch (e) {
      console.error("friends GET failed", e);
      return json({ ok: false, error: "Kunde inte hämta vänner." }, 500);
    }
  }

  if (req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
    const action = body && body.action;
    try {
      const slugs = await getFriendSlugs(me.slug);
      if (action === "add") {
        const target = slugify(body.slug || body.name || "");
        if (!target) return json({ ok: false, error: "Ange en spelare." }, 400);
        if (target === me.slug) return json({ ok: false, error: "Du kan inte lägga till dig själv." }, 400);
        const dir = await directory();
        const authRec = dir.has(target) ? true : await getStore({ name: "auth", consistency: "strong" }).get("users/" + target, { type: "json" }).catch(() => null);
        if (!authRec) return json({ ok: false, error: "Hittade ingen spelare med det namnet." }, 404);
        const list = slugs.includes(target) ? slugs : await setFriendSlugs(me.slug, [...slugs, target]);
        return json({ ok: true, added: target, friends: list });
      }
      if (action === "remove") {
        const target = slugify(body.slug || "");
        const list = slugs.includes(target) ? await setFriendSlugs(me.slug, slugs.filter((s) => s !== target)) : slugs;
        return json({ ok: true, removed: target, friends: list });
      }
      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    } catch (e) {
      console.error("friends POST failed", e);
      return json({ ok: false, error: "Kunde inte uppdatera vänner." }, 500);
    }
  }
  return json({ ok: false, error: "Metoden stöds inte." }, 405);
};

export const config = { path: "/api/friends", method: ["GET", "POST"] };
