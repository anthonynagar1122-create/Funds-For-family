// Firebase sign-in key cache (SEC-03 / T-SEC-04).
//
// A signed-in request names its key by `kid`. Before this cache, a token with a made-up `kid`
// made the Worker refetch Google's key list on every request, so anyone could turn our API into
// an outbound request amplifier and slow down real sign-ins. Now:
// - the key list is cached for Google's max-age (at most 6 hours);
// - an unknown kid triggers at most one forced refetch per REFETCH_INTERVAL_MS, shared by all
//   requests (Google rotates keys hours before using them, so a real new kid is found quickly);
// - a kid still unknown after a refetch is remembered as unknown for UNKNOWN_KID_TTL_MS and
//   rejected without any network call; that memory is bounded to MAX_UNKNOWN_KIDS entries;
// - concurrent fetches share one in-flight request.
export const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
export const REFETCH_INTERVAL_MS = 60_000;
export const UNKNOWN_KID_TTL_MS = 60_000;
export const MAX_UNKNOWN_KIDS = 256;

export function createJwksCache({ fetchImpl = (...args) => fetch(...args), now = () => Date.now(), onUnavailable } = {}) {
  let keys = [];
  let expiresAt = 0;
  let lastFetchAt = -Infinity;
  let inflight = null;
  const unknownKids = new Map();

  function load() {
    if (inflight) return inflight;
    lastFetchAt = now();
    inflight = (async () => {
      const res = await fetchImpl(FIREBASE_JWKS_URL, { headers: { accept: "application/json" } });
      if (!res.ok) throw onUnavailable ? onUnavailable() : new Error("jwks_unavailable");
      const body = await res.json();
      const maxAge = Number((res.headers.get("cache-control") ?? "").match(/max-age=(\d+)/)?.[1] ?? 3600);
      keys = Array.isArray(body?.keys) ? body.keys : [];
      expiresAt = now() + Math.min(maxAge, 21600) * 1000;
      unknownKids.clear();
      return keys;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  function rememberUnknown(kid) {
    if (unknownKids.size >= MAX_UNKNOWN_KIDS) unknownKids.delete(unknownKids.keys().next().value);
    unknownKids.set(kid, now() + UNKNOWN_KID_TTL_MS);
  }

  return {
    async findKey(kid) {
      if (!(expiresAt > now() && keys.length)) await load();
      let jwk = keys.find((key) => key.kid === kid);
      if (jwk) return jwk;
      const knownUnknownUntil = unknownKids.get(kid);
      if (knownUnknownUntil !== undefined && knownUnknownUntil > now()) return null;
      if (now() - lastFetchAt >= REFETCH_INTERVAL_MS) {
        await load();
        jwk = keys.find((key) => key.kid === kid);
        if (jwk) return jwk;
      }
      rememberUnknown(kid);
      return null;
    },
  };
}
