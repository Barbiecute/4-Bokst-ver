import { getSessionUser } from "./_auth.mjs";
import { getEmailStore, getEmailSettings, isValidEmail, emailProviderConfigured } from "./_notifications.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export default async (req) => {
  const me = await getSessionUser(req);
  if (!me) return json({ ok: false, error: "Logga in för att ändra notiser." }, 401);
  try {
    if (req.method === "GET") {
      const s = await getEmailSettings(me.slug);
      return json({ ok: true, ...s, emailProviderConfigured: emailProviderConfigured() });
    }
    if (req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
      const email = String((body && body.email) || "").trim().toLowerCase();
      const store = getEmailStore();
      if (!email) {
        await store.delete("user_emails/" + me.slug).catch(() => {});
        return json({ ok: true, email: "", notifyOnChallenge: false, emailProviderConfigured: emailProviderConfigured() });
      }
      if (!isValidEmail(email)) return json({ ok: false, error: "Ogiltig e-postadress." }, 400);
      const notifyOnChallenge = body.notifyOnChallenge !== false;
      await store.setJSON("user_emails/" + me.slug, { email, notifyOnChallenge, updatedAt: new Date().toISOString() });
      return json({ ok: true, email, notifyOnChallenge, emailProviderConfigured: emailProviderConfigured() });
    }
    return json({ ok: false, error: "Metoden stöds inte." }, 405);
  } catch (e) {
    console.error("notifications failed", e);
    return json({ ok: false, error: "Kunde inte spara notisinställningarna." }, 500);
  }
};

export const config = { path: "/api/notifications", method: ["GET", "POST"] };
