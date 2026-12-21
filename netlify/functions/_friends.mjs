import { getStore } from "@netlify/blobs";

// Friends live in their own store so scoreboard/profile rewrites can never wipe them.
//   friends/<slug> -> { slugs: [..], updatedAt }
export const FRIENDS_STORE = { name: "friends", consistency: "strong" };
export const MAX_FRIENDS = 200;

export function getFriendsStore() {
  return getStore(FRIENDS_STORE);
}

export async function getFriendSlugs(slug) {
  if (!slug) return [];
  const rec = await getFriendsStore().get("friends/" + slug, { type: "json" }).catch(() => null);
  return rec && Array.isArray(rec.slugs) ? rec.slugs.filter((s) => typeof s === "string" && s) : [];
}

export async function setFriendSlugs(slug, slugs) {
  const uniq = [...new Set(slugs)].slice(0, MAX_FRIENDS);
  await getFriendsStore().setJSON("friends/" + slug, { slugs: uniq, updatedAt: new Date().toISOString() });
  return uniq;
}
