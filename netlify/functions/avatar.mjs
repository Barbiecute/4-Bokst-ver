import { getSessionUser, json } from "./_auth.mjs";
import { getAvatarStore, refToAvatar, PRESET_IDS, MAX_AVATAR_BYTES } from "./_avatar.mjs";

// GET  /api/avatar?slug=<slug>&v=<ts>  -> uploaded image bytes (immutable per version)
// POST /api/avatar { action: "preset", id } | { action: "upload", dataUrl } | { action: "clear" }
//      Only the logged-in player can change their own avatar.

const ALLOWED = { "image/webp": "webp", "image/jpeg": "jpeg", "image/png": "png" };

function sniff(bytes) {
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  return null;
}

export default async (req) => {
  const store = getAvatarStore();

  if (req.method === "GET") {
    const url = new URL(req.url);
    const slug = String(url.searchParams.get("slug") || "").slice(0, 60);
    if (!slug) return new Response("Missing slug", { status: 400 });
    try {
      const res = await store.getWithMetadata("img/" + slug, { type: "arrayBuffer" });
      if (!res || !res.data) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
      const ct = (res.metadata && ALLOWED[res.metadata.contentType]) ? res.metadata.contentType : "image/webp";
      const versioned = url.searchParams.has("v");
      return new Response(res.data, {
        status: 200,
        headers: {
          "content-type": ct,
          "cache-control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=60",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (e) {
      console.error("avatar GET failed", e);
      return new Response("Error", { status: 500 });
    }
  }

  if (req.method === "POST") {
    const user = await getSessionUser(req);
    if (!user) return json({ ok: false, error: "Logga in för att välja en avatar." }, 401);
    let body;
    try { body = await req.json(); } catch { return json({ ok: false, error: "Ogiltig JSON." }, 400); }
    const action = body && body.action;
    const now = new Date().toISOString();
    const refKey = "refs/" + user.slug;
    try {
      if (action === "preset") {
        const id = String((body && body.id) || "");
        if (!PRESET_IDS.includes(id)) return json({ ok: false, error: "Okänd avatar." }, 400);
        const rec = { type: "preset", id, updatedAt: now };
        await store.setJSON(refKey, rec);
        await store.delete("img/" + user.slug).catch(() => {});
        return json({ ok: true, avatar: refToAvatar(user.slug, rec) });
      }
      if (action === "clear") {
        await store.delete(refKey).catch(() => {});
        await store.delete("img/" + user.slug).catch(() => {});
        return json({ ok: true, avatar: null });
      }
      if (action === "upload") {
        const dataUrl = String((body && body.dataUrl) || "");
        const m = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
        if (!m) return json({ ok: false, error: "Bilden måste vara WebP, JPEG eller PNG." }, 400);
        if (m[2].length > Math.ceil(MAX_AVATAR_BYTES * 4 / 3) + 8) return json({ ok: false, error: "Bilden är för stor (max 64 KB)." }, 413);
        const bytes = Buffer.from(m[2], "base64");
        if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) return json({ ok: false, error: "Bilden är för stor (max 64 KB)." }, 413);
        const ct = sniff(bytes);
        if (!ct || ct !== m[1]) return json({ ok: false, error: "Filen ser inte ut att vara en giltig bild." }, 400);
        const v = Date.now().toString(36);
        await store.set("img/" + user.slug, bytes, { metadata: { contentType: ct } });
        const rec = { type: "img", v, contentType: ct, bytes: bytes.length, updatedAt: now };
        await store.setJSON(refKey, rec);
        return json({ ok: true, avatar: refToAvatar(user.slug, rec) });
      }
      return json({ ok: false, error: "Okänd åtgärd." }, 400);
    } catch (e) {
      console.error("avatar POST failed", e);
      return json({ ok: false, error: "Kunde inte spara avataren." }, 500);
    }
  }

  return json({ ok: false, error: "Metoden stöds inte." }, 405);
};

export const config = { path: "/api/avatar", method: ["GET", "POST"] };
