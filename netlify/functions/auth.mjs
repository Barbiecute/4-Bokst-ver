import { getStore } from "@netlify/blobs";
import {
  cleanName,
  slugify,
  hashPassword,
  verifyPassword,
  getAuthStore,
  getSessionUser,
  makeSessionCookie,
  makeLogoutCookie,
  json,
} from "./_auth.mjs";
import { getAvatarFor } from "./_avatar.mjs";

const SCOREBOARD_STORE = { name: "scoreboard", consistency: "strong" };

async function upsertScoreboardPlayer(sbStore, slug, name, now) {
  const key = "players/" + slug;
  const prev = await sbStore.get(key, { type: "json" }).catch(() => null);
  await sbStore.setJSON(key, {
    name,
    firstSeen: (prev && prev.firstSeen) || now,
    lastSeen: now,
  });
  return Boolean(prev);
}

export default async (req) => {
  if (req.method === "GET") {
    try {
      const user = await getSessionUser(req);
      if (user) user.avatar = await getAvatarFor(user.slug);
      return json({ ok: true, user });
    } catch (e) {
      console.error("auth GET failed", e);
      return json({ ok: true, user: null });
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

    try {
      if (action === "logout") {
        return json({ ok: true }, 200, { "set-cookie": makeLogoutCookie() });
      }

      if (action === "register") {
        const name = cleanName(body && body.name);
        if (!name) return json({ ok: false, error: "Skriv ett spelarnamn med minst en bokstav eller siffra." }, 400);
        const slug = slugify(name);
        if (!slug) return json({ ok: false, error: "Ogiltigt spelarnamn." }, 400);

        const password = typeof (body && body.password) === "string" ? body.password : "";
        if (password.length < 4 || password.length > 64) {
          return json({ ok: false, error: "Lösenordet måste vara mellan 4 och 64 tecken." }, 400);
        }

        const authStore = getAuthStore();
        const userKey = "users/" + slug;
        const existing = await authStore.get(userKey, { type: "json" }).catch(() => null);
        if (existing) {
          return json({ ok: false, error: "Det namnet har redan ett lösenord. Logga in istället!" }, 409);
        }

        const { salt, hash } = hashPassword(password);
        const writeRes = await authStore.setJSON(
          userKey,
          { slug, name, salt, hash, createdAt: now },
          { onlyIfNew: true }
        );
        if (writeRes && writeRes.modified === false) {
          return json({ ok: false, error: "Det namnet har redan ett lösenord. Logga in istället!" }, 409);
        }

        const sbStore = getStore(SCOREBOARD_STORE);
        const claimedExisting = await upsertScoreboardPlayer(sbStore, slug, name, now);
        const user = { slug, name, avatar: await getAvatarFor(slug) };
        const cookie = await makeSessionCookie(user);
        return json({ ok: true, user, claimedExisting }, 200, { "set-cookie": cookie });
      }

      if (action === "login") {
        const name = cleanName(body && body.name);
        if (!name) return json({ ok: false, error: "Skriv ditt spelarnamn." }, 400);
        const slug = slugify(name);
        if (!slug) return json({ ok: false, error: "Ogiltigt spelarnamn." }, 400);

        const password = typeof (body && body.password) === "string" ? body.password : "";
        if (!password) return json({ ok: false, error: "Skriv ditt lösenord." }, 400);

        const authStore = getAuthStore();
        const rec = await authStore.get("users/" + slug, { type: "json" }).catch(() => null);
        if (!rec) {
          const sbStore = getStore(SCOREBOARD_STORE);
          const existingPlayer = await sbStore.get("players/" + slug, { type: "json" }).catch(() => null);
          if (existingPlayer) {
            return json(
              {
                ok: false,
                needsClaim: true,
                error: "Det här namnet har inget lösenord än! Växla till ”Skapa konto” för att välja ett lösenord och behålla dina poäng.",
              },
              404
            );
          }
          return json(
            { ok: false, error: "Hittade inget konto med det namnet. Kontrollera stavningen eller skapa ett konto." },
            401
          );
        }

        if (!verifyPassword(password, rec.salt, rec.hash)) {
          return json({ ok: false, error: "Fel lösenord. Försök igen!" }, 401);
        }

        const displayName = rec.name || name;
        const sbStore = getStore(SCOREBOARD_STORE);
        await upsertScoreboardPlayer(sbStore, slug, displayName, now);
        const user = { slug, name: displayName, avatar: await getAvatarFor(slug) };
        const cookie = await makeSessionCookie(user);
        return json({ ok: true, user }, 200, { "set-cookie": cookie });
      }

      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    } catch (e) {
      console.error("auth POST failed", e);
      return json({ ok: false, error: "Något gick fel vid inloggningen." }, 500);
    }
  }

  return json({ ok: false, error: "Metoden stöds inte." }, 405);
};

export const config = { path: "/api/auth", method: ["GET", "POST"] };
