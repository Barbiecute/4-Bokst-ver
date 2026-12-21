import { getStore } from "@netlify/blobs";

// PRIVATE: user e-mail addresses. Never returned by any endpoint except to the owner via /api/notifications.
//   user_emails/<slug> -> { email, notifyOnChallenge, updatedAt }
export const EMAIL_STORE = { name: "user_emails", consistency: "strong" };
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
const SITE = "https://4-bokstaver.netlify.app";

export function getEmailStore() { return getStore(EMAIL_STORE); }
export function isValidEmail(e) { return typeof e === "string" && e.length <= 254 && EMAIL_RE.test(e); }
export function emailProviderConfigured() { return Boolean(process.env.RESEND_API_KEY); }

export async function getEmailSettings(slug) {
  const rec = slug ? await getEmailStore().get("user_emails/" + slug, { type: "json" }).catch(() => null) : null;
  return { email: (rec && rec.email) || "", notifyOnChallenge: !!(rec && rec.notifyOnChallenge && rec.email) };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Never throws. Returns { sent: boolean, reason? }.
export async function sendChallengeEmail({ toSlug, fromName, roomCode, isRandom }) {
  try {
    const key = process.env.RESEND_API_KEY;
    if (!key) return { sent: false, reason: "no-provider" };
    const s = await getEmailSettings(toSlug);
    if (!s.notifyOnChallenge || !isValidEmail(s.email)) return { sent: false, reason: "opted-out" };
    const who = String(fromName || "Någon").slice(0, 40);
    const link = SITE + "/";
    const subject = isRandom ? ("Slumpad match: du möter " + who + " i 4 Bokstäver!") : (who + " utmanar dig i 4 Bokstäver!");
    const intro = isRandom ? ("Du har fått en slumpad motståndare: <strong>" + esc(who) + "</strong>.") : ("<strong>" + esc(who) + "</strong> har utmanat dig.");
    const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:auto;padding:24px;background:#0f213e;color:#e6eefc;border-radius:16px">'
      + '<h1 style="margin:0 0 12px;font-size:22px">4 Bokstäver</h1>'
      + '<p style="font-size:16px;margin:0 0 12px">' + intro + '</p>'
      + '<p style="font-size:18px;font-style:italic;margin:0 0 18px">”Ska jag slå dig i 4-bokstäver?”</p>'
      + (roomCode ? '<p style="margin:0 0 18px;color:#9fb3d1">Rumskod: <strong>' + esc(roomCode) + '</strong></p>' : '')
      + '<a href="' + link + '" style="display:inline-block;background:#3b82f6;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:bold">Öppna 4 Bokstäver</a>'
      + '<p style="font-size:12px;color:#8aa0c2;margin:22px 0 0">Du får detta för att du slagit på e-postnotiser. Stäng av dem under E-postnotiser i spelet.</p></div>';
    const text = (isRandom ? ("Slumpad match mot " + who + "!") : (who + " utmanar dig i 4 Bokstäver!"))
      + "\n\n\"Ska jag slå dig i 4-bokstäver?\"\n" + (roomCode ? ("Rumskod: " + roomCode + "\n") : "") + "\nSpela här: " + link
      + "\n\nStäng av e-postnotiser under E-postnotiser i spelet.";
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ from: process.env.EMAIL_FROM || "4 Bokstäver <onboarding@resend.dev>", to: [s.email], subject, html, text }),
    });
    return { sent: res.ok, reason: res.ok ? undefined : "http-" + res.status };
  } catch (e) {
    console.error("sendChallengeEmail failed", e);
    return { sent: false, reason: "error" };
  }
}
