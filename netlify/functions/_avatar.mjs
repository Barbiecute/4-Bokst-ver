import { getStore } from "@netlify/blobs";

// Player avatars for 4 Bokstäver.
// Store "avatars" (strong consistency):
//   refs/<slug> -> { type: "preset", id, updatedAt } | { type: "img", v, contentType, bytes, updatedAt }
//   img/<slug>  -> raw image bytes (WebP/JPEG/PNG, <= MAX_AVATAR_BYTES), served by /api/avatar
// JSON APIs only carry a tiny reference string: "preset:<id>" or "/api/avatar?slug=<slug>&v=<ts>".

export const AVATAR_STORE = { name: "avatars", consistency: "strong" };
export const MAX_AVATAR_BYTES = 64 * 1024;
export const PRESET_IDS = ["rav","uggla","bjorn","katt","krona","kompass","raket","stjarna","blixt","kaffe","bok","diamant","mane","hjarta","fjall","gran"];

export function getAvatarStore() {
  return getStore(AVATAR_STORE);
}

export function refToAvatar(slug, rec) {
  if (!rec || !slug) return null;
  if (rec.type === "preset" && PRESET_IDS.includes(rec.id)) return "preset:" + rec.id;
  if (rec.type === "img" && rec.v) return "/api/avatar?slug=" + encodeURIComponent(slug) + "&v=" + encodeURIComponent(String(rec.v));
  return null;
}

// A failed read is NOT the same as "no avatar". Lookups return AVATAR_UNKNOWN when the store
// could not be read, and the JSON APIs then leave the avatar field out, so the browser keeps
// showing the avatar it already has instead of falling back to initials for one poll.
export const AVATAR_UNKNOWN = undefined;
export const AVATAR_READ_FAILED = Symbol("avatar-read-failed");

export async function getAvatarFor(slug) {
  if (!slug) return null;
  try {
    const rec = await getAvatarStore().get("refs/" + slug, { type: "json" });
    return refToAvatar(slug, rec);
  } catch {
    return AVATAR_UNKNOWN;
  }
}

export async function getAvatarsFor(slugs) {
  const uniq = [...new Set((slugs || []).filter(Boolean))];
  const out = {};
  await Promise.all(uniq.map(async (s) => { const v = await getAvatarFor(s); out[s] = (v === AVATAR_UNKNOWN) ? AVATAR_READ_FAILED : v; }));
  return out;
}

// Value for a JSON field: string | null (no avatar) | undefined (unknown -> field omitted).
// avatars === null means the whole lookup failed.
export function avatarValue(avatars, slug) {
  if (!slug) return null;
  if (!avatars) return AVATAR_UNKNOWN;
  const v = avatars[slug];
  if (v === AVATAR_READ_FAILED) return AVATAR_UNKNOWN;
  return v || null;
}

// All avatars that have been set (only players who picked one have a key -> cheap list).
// Returns null if the avatar store could not be read at all.
export async function getAllAvatars() {
  const out = {};
  try {
    const store = getAvatarStore();
    const keys = [];
    for await (const page of store.list({ prefix: "refs/", paginate: true })) {
      for (const b of page.blobs) keys.push(b.key);
    }
    const recs = await Promise.all(keys.map((k) => store.get(k, { type: "json" }).catch(() => AVATAR_READ_FAILED)));
    keys.forEach((k, i) => {
      const slug = k.slice("refs/".length);
      if (recs[i] === AVATAR_READ_FAILED) { out[slug] = AVATAR_READ_FAILED; return; }
      const a = refToAvatar(slug, recs[i]);
      if (a) out[slug] = a;
    });
  } catch (e) {
    console.error("getAllAvatars failed", e);
    return null;
  }
  return out;
}
