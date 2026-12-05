import { ConsentRequired, parseOp } from "./ops.mjs";
import { logError } from "./log.mjs";

const reply = (status, body, headers = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

// Whether the database turned a change down for its data, so sending it again
// can't work: a Postgres SQLSTATE in class 22 (data exception, such as a date
// out of range) or a not-null or check violation. Those answer 422, which the
// app drops from its outbox. Everything else, a deadlock, a serialization
// failure or a lost connection among them, answers 500, which it tries again.
export const badData = error => typeof error?.code === "string" && /^(22[0-9A-Z]{3}|23502|23514)$/.test(error.code);

// GET /api/log returns the signed-in user's log. POST /api/log applies one
// change (see ops.mjs) and returns the updated log. A change that saves data
// gets a 403 until the account has agreed to the health data policy (see
// needsConsent in ops.mjs); reading and deleting don't need the agreement.
export function createHandler({ verifyUser, getStore, now = () => new Date() }) {
  return async function handle(request) {
    if (request.method !== "GET" && request.method !== "POST") return reply(405, { error: "Method not allowed." }, { Allow: "GET, POST" });
    const userId = await verifyUser(request);
    if (!userId) return reply(401, { error: "Sign in to use your log." });
    let change = null;
    if (request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply(400, { error: "Send the change as JSON." }); }
      change = parseOp(body, now());
      if (!change) return reply(400, { error: "That change isn't valid." });
    }
    try {
      return reply(200, await getStore().run(userId, change));
    } catch (error) {
      if (error instanceof ConsentRequired) return reply(403, { error: error.message });
      // Only the kind of error and its code, since a database error can carry
      // the values being saved (see log.mjs). The op is one parseOp knows.
      logError(request.method + " /api/log" + (change ? " " + change.op : ""), error);
      if (badData(error)) return reply(422, { error: "That change isn't valid." });
      return reply(500, { error: "Your log couldn't be reached. Try again." });
    }
  };
}
