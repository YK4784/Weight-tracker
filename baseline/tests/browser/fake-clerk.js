// A stand-in for Clerk, added to the page before its scripts run. startClerk()
// in auth.mjs reuses a window.Clerk that's already there, so the real one is
// never loaded. It has only what app.mjs calls, and one signed-in user, whose
// token the browser tests' API accepts (see fixtures.mjs).
(() => {
  const listeners = new Set();
  const user = {
    id: "user_smoke",
    primaryEmailAddress: { emailAddress: "smoke@example.test" },
    deleteSelfEnabled: false
  };
  const clerk = {
    user,
    session: { getToken: async () => "smoke-token" },
    async load() {},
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
  window.Clerk = clerk;
})();
