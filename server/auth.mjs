import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { CLERK_PUBLISHABLE_KEY } from "../baseline/dist/config.mjs";
import { frontendApiFor } from "../baseline/dist/account.mjs";

// Clerk's signing keys couldn't be had: fetching them failed, timed out,
// answered something other than 200, or returned a key set that isn't one.
// That says nothing about the token, so the API answers 503 and the app tries
// again, rather than 401, which would ask the user to sign in. Its code is the
// cause's (such as ERR_JWKS_TIMEOUT or ECONNREFUSED), for the log.
export class KeysUnavailable extends Error {
  constructor(cause) {
    super("Clerk's signing keys couldn't be fetched.", { cause });
    this.name = "KeysUnavailable";
    const code = cause?.code ?? cause?.cause?.code;
    if (code !== undefined) this.code = code;
  }
}

// What the key set answers when the token, not the set, is at fault: it names
// a key the set doesn't have, or names none and more than one could fit.
const TOKEN_KEY_ERRORS = new Set(["ERR_JWKS_NO_MATCHING_KEY", "ERR_JWKS_MULTIPLE_MATCHING_KEYS"]);

// Clerk signs session tokens with keys it publishes on the app's Frontend API,
// so verifying them needs no secret. CLERK_PUBLISHABLE_KEY in the environment
// overrides the key in config.mjs. `fetch` and `timeoutDuration` are passed to
// jose's createRemoteJWKSet, for tests; `keys` replaces the key set altogether.
export function createVerifier(publishableKey = process.env.CLERK_PUBLISHABLE_KEY || CLERK_PUBLISHABLE_KEY, { fetch, timeoutDuration, keys } = {}) {
  const host = frontendApiFor(publishableKey);
  if (!host) throw new Error("The Clerk publishable key is missing or malformed.");
  const issuer = "https://" + host;
  const remote = keys ?? createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"), {
    ...(fetch && { [customFetch]: fetch }),
    ...(timeoutDuration !== undefined && { timeoutDuration })
  });
  // Every failure to get a key is the key set's, except the two the token causes.
  const getKey = async (header, token) => {
    try {
      return await remote(header, token);
    } catch (error) {
      if (TOKEN_KEY_ERRORS.has(error?.code)) throw error;
      throw new KeysUnavailable(error);
    }
  };

  // Returns the signed-in user's ID, or null when the request has no valid
  // session token. Throws KeysUnavailable when the keys to check it couldn't
  // be had.
  return async function verifyUser(request) {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return null;
    try {
      const { payload } = await jwtVerify(header.slice(7), getKey, { issuer, algorithms: ["RS256"], clockTolerance: 5 });
      // azp is the page that asked Clerk for the token. It must be this site.
      if (payload.azp !== undefined && payload.azp !== new URL(request.url).origin) return null;
      return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
    } catch (error) {
      if (error instanceof KeysUnavailable) throw error;
      // Anything else is the token's: malformed, expired, wrongly signed, for
      // another issuer or algorithm, or naming a key the set doesn't have.
      return null;
    }
  };
}
