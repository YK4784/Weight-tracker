// A stand-in for Clerk, added to the page before its scripts run. startClerk()
// in auth.mjs reuses a window.Clerk that's already there, so the real one is
// never loaded. It has only what app.mjs calls, and one signed-in user, whose
// token the browser tests' API accepts (see fixtures.mjs).
//
// A test can start signed out instead: an init script that sets
// window.__fakeClerkSignedOut = true before the page's scripts run. Then
// window.__fakeClerkSignIn() signs the user in, as finishing Clerk's sign-in
// does, and the tab stays signed in on later loads (kept in sessionStorage).
//
// Deleting the account is off, as it is until the Clerk Dashboard turns it on.
// Init scripts can set, before the page's scripts run:
// - window.__fakeClerkDeleteSelf = true, so user.deleteSelfEnabled is true.
// - window.__fakeClerkDeleteFailures = n, so the first n calls to
//   user.delete() reject, as when Clerk can't be reached.
// Each call to user.delete() is counted in window.__fakeClerkDeleted, failed
// or not. One that succeeds signs the user out as Clerk does, and the tab
// stays signed out on later loads.
(() => {
  const listeners = new Set();
  const SIGNED_IN_KEY = "fake-clerk.signed-in";
  const DELETED_KEY = "fake-clerk.deleted";
  const session = { getToken: async () => "smoke-token" };
  const signOut = () => {
    clerk.user = null;
    clerk.session = null;
    for (const listener of listeners) listener({ user: null });
  };
  const user = {
    id: "user_smoke",
    primaryEmailAddress: { emailAddress: "smoke@example.test" },
    deleteSelfEnabled: false,
    async delete() {
      window.__fakeClerkDeleted = (window.__fakeClerkDeleted ?? 0) + 1;
      if (window.__fakeClerkDeleteFailures > 0) {
        window.__fakeClerkDeleteFailures--;
        throw new Error("Fake Clerk couldn't delete the user.");
      }
      try { sessionStorage.setItem(DELETED_KEY, "1"); } catch { /* Signed out for this load only. */ }
      signOut();
    }
  };
  const stored = key => {
    try { return sessionStorage.getItem(key) === "1"; } catch { return false; }
  };
  const clerk = {
    user,
    session,
    // Init scripts all run before the page's, so the flags are set by now.
    async load() {
      user.deleteSelfEnabled = window.__fakeClerkDeleteSelf === true;
      if (stored(DELETED_KEY) || window.__fakeClerkSignedOut && !stored(SIGNED_IN_KEY)) {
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
    async signOut() { signOut(); }
  };
  window.__fakeClerkSignIn = () => {
    try {
      sessionStorage.setItem(SIGNED_IN_KEY, "1");
      sessionStorage.removeItem(DELETED_KEY);
    } catch { /* Signed in for this load only. */ }
    clerk.user = user;
    clerk.session = session;
    for (const listener of listeners) listener({ user });
  };
  window.Clerk = clerk;
})();
