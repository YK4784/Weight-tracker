// A stand-in for Clerk, added to the page before its scripts run. startClerk()
// in auth.mjs reuses a window.Clerk that's already there, so the real one is
// never loaded. It has only what app.mjs calls, and one signed-in user, whose
// token the browser tests' API accepts (see fixtures.mjs).
//
// A test can start signed out instead: an init script that sets
// window.__fakeClerkSignedOut = true before the page's scripts run. Then
// window.__fakeClerkSignIn() signs the user in, as finishing Clerk's sign-in
// does, and the tab stays signed in on later loads (kept in sessionStorage).
(() => {
  const listeners = new Set();
  const SIGNED_IN_KEY = "fake-clerk.signed-in";
  const user = {
    id: "user_smoke",
    primaryEmailAddress: { emailAddress: "smoke@example.test" },
    deleteSelfEnabled: false
  };
  const session = { getToken: async () => "smoke-token" };
  const signedInHere = () => {
    try { return sessionStorage.getItem(SIGNED_IN_KEY) === "1"; } catch { return false; }
  };
  const clerk = {
    user,
    session,
    // Init scripts all run before the page's, so the flag is set by now.
    async load() {
      if (window.__fakeClerkSignedOut && !signedInHere()) {
        clerk.user = null;
        clerk.session = null;
      }
    },
    // Clerk calls a new listener at once with the current user.
    addListener(listener) {
      listeners.add(listener);
      listener({ user: clerk.user });
      return () => listeners.delete(listener);
    },
    mountSignIn(node) { node.textContent = "Sign in"; },
    unmountSignIn(node) { node.textContent = ""; },
    mountUserButton(node) { node.textContent = "Account"; },
    unmountUserButton(node) { node.textContent = ""; },
    async signOut() {
      clerk.user = null;
      clerk.session = null;
      for (const listener of listeners) listener({ user: null });
    }
  };
  window.__fakeClerkSignIn = () => {
    try { sessionStorage.setItem(SIGNED_IN_KEY, "1"); } catch { /* Signed in for this load only. */ }
    clerk.user = user;
    clerk.session = session;
    for (const listener of listeners) listener({ user });
  };
  window.Clerk = clerk;
})();
