import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT, UnsecuredJWT, createRemoteJWKSet, customFetch, exportJWK, generateKeyPair } from "jose";
import { KeysUnavailable, createVerifier } from "../auth.mjs";
import { createHandler } from "../api.mjs";

// Every test here runs without the network: the key set is served by a fake
// fetch, which jose's createRemoteJWKSet calls in place of the real one.
const HOST = "example.clerk.accounts.dev";
const ISSUER = "https://" + HOST;
const PUBLISHABLE_KEY = "pk_test_" + btoa(HOST + "$");
const ORIGIN = "https://baseline.test";
const KID = "ins_key_1";

// Extractable, so a key set of its private key can be served below.
const signing = await generateKeyPair("RS256", { extractable: true });
const other = await generateKeyPair("RS256");
const elliptic = await generateKeyPair("ES256");
const JWKS = { keys: [{ ...(await exportJWK(signing.publicKey)), kid: KID, alg: "RS256", use: "sig" }] };

// A fake fetch that answers each request with `answer()`, and counts them.
function fakeFetch(answer = () => Response.json(JWKS)) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(String(url));
    return answer(init);
  };
  return { fetch, calls };
}

const verifierWith = (fetch, options = {}) => createVerifier(PUBLISHABLE_KEY, { fetch, timeoutDuration: 200, ...options });

// A session token as Clerk signs one; null leaves a claim or header out.
function token({ key = signing.privateKey, kid = KID, alg = "RS256", issuer = ISSUER, sub = "user_1", azp = ORIGIN, expires = "10m" } = {}) {
  const jwt = new SignJWT({ ...(azp !== null && { azp }), ...(sub !== null && { sub }) })
    .setProtectedHeader({ alg, ...(kid !== null && { kid }) })
    .setIssuedAt()
    .setIssuer(issuer);
  if (expires !== null) jwt.setExpirationTime(expires);
  return jwt.sign(key);
}

const requestWith = (authorization, url = ORIGIN + "/api/log") =>
  new Request(url, { headers: authorization === undefined ? {} : { Authorization: authorization } });
const bearer = value => requestWith("Bearer " + value);

test("a valid RS256 token signed by a key in the set returns its sub", async () => {
  const { fetch, calls } = fakeFetch();
  const verifyUser = verifierWith(fetch);
  assert.equal(await verifyUser(bearer(await token())), "user_1");
  // A token without azp is accepted too, as before.
  assert.equal(await verifyUser(bearer(await token({ azp: null }))), "user_1");
  assert.deepEqual(calls, [ISSUER + "/.well-known/jwks.json"]);
});

test("a bad token returns null, never a KeysUnavailable, while the keys are there", async () => {
  const { fetch } = fakeFetch();
  const verifyUser = verifierWith(fetch);
  const hs256 = new TextEncoder().encode("a shared secret that is long enough for HS256");
  const cases = {
    expired: await token({ expires: Math.floor(Date.now() / 1000) - 60 }),
    "wrong issuer": await token({ issuer: "https://evil.clerk.accounts.dev" }),
    "wrong azp": await token({ azp: "https://evil.test" }),
    "signed by another key": await token({ key: other.privateKey }),
    "unknown kid": await token({ key: other.privateKey, kid: "ins_other" }),
    "no kid, signed by another key": await token({ key: other.privateKey, kid: null }),
    "wrong algorithm (HS256)": await token({ key: hs256, alg: "HS256" }),
    "wrong algorithm (ES256)": await token({ key: elliptic.privateKey, alg: "ES256" }),
    "wrong algorithm (none)": new UnsecuredJWT({ sub: "user_1", azp: ORIGIN }).setIssuer(ISSUER).setExpirationTime("10m").encode(),
    "no sub": await token({ sub: null }),
    "empty sub": await token({ sub: "" }),
    "tampered payload": (await token()).replace(/\.([^.]+)\./, (_, payload) => "." + payload.slice(0, -2) + "AA."),
    empty: "",
    garbage: "not a token",
    "three dots": "a.b.c",
    "only dots": "..",
    "bad base64": "%%%.%%%.%%%",
    "json but not a header": btoa("[]") + "." + btoa("{}") + ".sig"
  };
  for (const [name, value] of Object.entries(cases)) {
    assert.equal(await verifyUser(bearer(value)), null, name);
  }
});

test("a request with no bearer token is refused without touching the key set", async () => {
  const { fetch, calls } = fakeFetch();
  const verifyUser = verifierWith(fetch);
  for (const authorization of [undefined, "", "Basic dXNlcjpwYXNz", "bearer " + await token(), "Token abc"]) {
    assert.equal(await verifyUser(requestWith(authorization)), null, String(authorization));
  }
  assert.equal(calls.length, 0);
});

test("when the key set can't be had, verifyUser throws KeysUnavailable, whatever the token", async () => {
  const failures = {
    "a rejected fetch": () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }); },
    // jose's AbortSignal.timeout doesn't keep the process alive, so a timer does.
    "a timeout": init => new Promise((_, reject) => {
      const keepAlive = setInterval(() => {}, 1000);
      init.signal.addEventListener("abort", () => { clearInterval(keepAlive); reject(init.signal.reason); }, { once: true });
    }),
    "a 500": () => new Response("upstream error", { status: 500 }),
    "a 503": () => new Response("", { status: 503 }),
    "a redirect": () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } }),
    "invalid JSON": () => new Response("<html>not json</html>", { headers: { "Content-Type": "text/html" } }),
    "a body that isn't a key set": () => Response.json({ keys: "none" }),
    "a key set of private keys": async () => Response.json({ keys: [{ ...(await exportJWK(signing.privateKey)), kid: KID, alg: "RS256" }] })
  };
  const codes = {};
  for (const [name, answer] of Object.entries(failures)) {
    const verifyUser = verifierWith(fakeFetch(answer).fetch);
    for (const value of [await token(), await token({ key: other.privateKey })]) {
      const error = await verifyUser(bearer(value)).then(() => null, error => error);
      assert.ok(error instanceof KeysUnavailable, name);
      assert.equal(error.name, "KeysUnavailable");
      codes[name] = error.code;
    }
  }
  assert.equal(codes["a rejected fetch"], "ECONNREFUSED");
  assert.equal(codes["a timeout"], "ERR_JWKS_TIMEOUT");
  assert.equal(codes["a 500"], "ERR_JOSE_GENERIC");
  assert.equal(codes["invalid JSON"], "ERR_JOSE_GENERIC");
  assert.equal(codes["a body that isn't a key set"], "ERR_JWKS_INVALID");
  assert.equal(codes["a key set of private keys"], "ERR_JWKS_INVALID");
});

test("once the key set can be had again, tokens are checked again", async () => {
  let down = true;
  const { fetch, calls } = fakeFetch(() => down ? new Response("", { status: 500 }) : Response.json(JWKS));
  const verifyUser = verifierWith(fetch);
  await assert.rejects(verifyUser(bearer(await token())), KeysUnavailable);
  down = false;
  assert.equal(await verifyUser(bearer(await token())), "user_1");
  assert.equal(await verifyUser(bearer(await token({ key: other.privateKey }))), null);
  assert.equal(calls.length, 2);
});

test("an unknown kid is the token's fault while the set answers, and the set's when it can't be fetched again", async () => {
  let down = false;
  const { fetch, calls } = fakeFetch(() => down ? new Response("", { status: 500 }) : Response.json(JWKS));
  const verifyUser = verifierWith(fetch);
  assert.equal(await verifyUser(bearer(await token())), "user_1");
  assert.equal(await verifyUser(bearer(await token({ key: other.privateKey, kid: "ins_other" }))), null);
  assert.equal(calls.length, 1, "within jose's cooldown, the cached set answers an unknown kid");
  down = true;
  // A known kid is still checked against the cached set while the server is down.
  assert.equal(await verifyUser(bearer(await token())), "user_1");

  // With no cooldown, an unknown kid makes jose fetch the set again, and if
  // that fails, the key can't be had, so it isn't the token's fault.
  const cold = fakeFetch(() => down ? new Response("", { status: 500 }) : Response.json(JWKS));
  down = false;
  const keys = createRemoteJWKSet(new URL(ISSUER + "/.well-known/jwks.json"), { [customFetch]: cold.fetch, cooldownDuration: 0 });
  const eager = createVerifier(PUBLISHABLE_KEY, { keys });
  assert.equal(await eager(bearer(await token({ key: other.privateKey, kid: "ins_other" }))), null);
  down = true;
  await assert.rejects(eager(bearer(await token({ key: other.privateKey, kid: "ins_other" }))), KeysUnavailable);
  assert.equal(await eager(bearer(await token())), "user_1");
  assert.equal(cold.calls.length, 3);
});

test("the handler answers 503 with Retry-After when the keys can't be fetched, and logs one line with no token", async () => {
  const handle = createHandler({
    verifyUser: verifierWith(fakeFetch(() => new Response("", { status: 500 })).fetch),
    getStore: () => { throw new Error("The store must not be reached."); }
  });
  const value = await token({ sub: "user_secret_42" });
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  let response;
  try {
    response = await handle(new Request(ORIGIN + "/api/log", { headers: { Authorization: "Bearer " + value } }));
  } finally {
    console.error = original;
  }
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: "Sign-in couldn't be checked just now. Try again." });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[[0-9a-f]{8}\] GET \/api\/log sign-in check failed: KeysUnavailable ERR_JOSE_GENERIC$/);
  assert.ok(!lines[0].includes(value) && !lines[0].includes(value.split(".")[1]), "no token in the log");
  assert.doesNotMatch(lines[0], /user_secret_42|Bearer|authorization/i);
});

test("the handler still answers 401 for a bad token when the keys are there", async () => {
  const handle = createHandler({
    verifyUser: verifierWith(fakeFetch().fetch),
    getStore: () => { throw new Error("The store must not be reached."); }
  });
  const forged = await token({ key: other.privateKey });
  const response = await handle(new Request(ORIGIN + "/api/log", { headers: { Authorization: "Bearer " + forged } }));
  assert.equal(response.status, 401);
  assert.equal((await handle(new Request(ORIGIN + "/api/log"))).status, 401);
});
