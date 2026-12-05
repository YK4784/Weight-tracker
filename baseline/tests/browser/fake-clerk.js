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
//
// The UserButton is an avatar button that opens its menu, built from the
// options the app mounts it with, as Clerk's is: Manage account, which opens
// the profile (counted in window.__fakeClerkProfileOpened), then the app's
// customMenuItems, then Clerk's own Sign out. An option of
// appearance.elements styles the item its key names, so
// userButtonPopoverActionButton__signOut: { display: "none" } hides Sign out.
// As in Clerk, a custom item with onClick needs mountIcon and unmountIcon, or
// it's dropped with a console error. Choosing an item closes the menu, and so
// do Escape and the avatar button, which then has focus again. An init script
// that sets window.__fakeClerkMultiSession = true adds, as Clerk's
// multi-session mode does, its Sign out of all accounts after Sign out.
//
// clerk.signOut(callback) runs as @clerk/clerk-js@6's does: the user turns
// undefined while the session ends, and the listeners hear so, then the
// callback runs and is awaited, and only then is the user null and the
// listeners told. (Clerk also tells the browser's other tabs before the
// callback runs; they find out with no callback at all.) Without a callback,
// Clerk reloads the page, so here the listeners just hear the user is null,
// as they would after the reload. window.__fakeClerkEndSession() ends the
// session as one that expires does, or one ended from Clerk's account page
// or in another tab: the listeners hear the user is null, and no callback runs.
// window.__fakeClerkSwitchTo({ id, email }) signs another account in instead.
// A test can hold signOut(callback) just before its callback, as Clerk's
// request to its server would: window.__fakeClerkHoldSignOut set to a promise
// is awaited there, once.
(() => {
  const listeners = new Set();
  const SIGNED_IN_KEY = "fake-clerk.signed-in";
  const DELETED_KEY = "fake-clerk.deleted";
  const session = { getToken: async () => "smoke-token" };
  const endSession = () => {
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
      endSession();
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
    mountUserButton(node, options = {}) { mountUserButton(node, options); },
    unmountUserButton(node) {
      for (const unmount of node.__fakeClerkUnmount ?? []) unmount();
      node.__fakeClerkUnmount = null;
      node.textContent = "";
    },
    openUserProfile() { window.__fakeClerkProfileOpened = (window.__fakeClerkProfileOpened ?? 0) + 1; },
    async signOut(callback) {
      if (typeof callback !== "function") {
        endSession();
        return;
      }
      clerk.user = undefined;
      clerk.session = undefined;
      for (const listener of listeners) listener({ user: undefined });
      const hold = window.__fakeClerkHoldSignOut;
      window.__fakeClerkHoldSignOut = null;
      await hold;
      await callback();
      endSession();
    }
  };
  // An element's styles from appearance.elements: an object of CSS
  // properties, or class names, as Clerk takes either.
  const styled = (element, key, elements) => {
    const style = elements?.[key];
    if (typeof style === "string") element.classList.add(...style.split(/\s+/).filter(Boolean));
    else if (style) Object.assign(element.style, style);
    return element;
  };
  // Clerk's classes: the element's key, and the key with its id.
  const button = (key, id, label) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "cl-" + key + " cl-" + key + "__" + id;
    item.textContent = label;
    return item;
  };
  function mountUserButton(node, { appearance, customMenuItems = [] }) {
    const elements = appearance?.elements;
    const unmounts = [];
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cl-userButtonTrigger";
    trigger.textContent = "Account";
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    const menu = document.createElement("div");
    menu.className = "cl-userButtonPopoverCard";
    menu.setAttribute("role", "dialog");
    menu.setAttribute("aria-label", "Account menu");
    Object.assign(menu.style, {
      position: "fixed", top: "56px", right: "16px", zIndex: "10", display: "none", gap: "4px", padding: "8px",
      background: "var(--auth-surface)", color: "var(--auth-ink)", border: "1px solid var(--auth-ink)", borderRadius: "12px"
    });
    const actions = document.createElement("div");
    actions.className = "cl-userButtonPopoverActions cl-userButtonPopoverActions__singleSession";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", "Account actions");
    actions.style.display = "contents";
    menu.append(actions);
    const isOpen = () => menu.style.display !== "none";
    const close = ({ focus = true } = {}) => {
      if (!isOpen()) return;
      menu.style.display = "none";
      trigger.setAttribute("aria-expanded", "false");
      if (focus) trigger.focus();
    };
    const open = () => {
      menu.style.display = "grid";
      trigger.setAttribute("aria-expanded", "true");
      [...actions.children].find(item => getComputedStyle(item).display !== "none")?.focus();
    };
    trigger.addEventListener("click", () => (isOpen() ? close() : open()));
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") close();
    });
    // A press outside closes it, leaving focus where the press puts it.
    const outside = event => {
      if (!node.contains(event.target)) close({ focus: false });
    };
    document.addEventListener("pointerdown", outside, true);
    unmounts.push(() => document.removeEventListener("pointerdown", outside, true));
    const add = (item, action) => {
      item.addEventListener("click", () => {
        action();
        close();
      });
      actions.append(item);
    };
    add(styled(button("userButtonPopoverActionButton", "manageAccount", "Manage account"), "userButtonPopoverActionButton__manageAccount", elements), () => clerk.openUserProfile());
    customMenuItems.forEach((custom, index) => {
      if (!custom.label || !custom.onClick || !custom.mountIcon || !custom.unmountIcon) {
        console.error("Clerk: Invalid custom menu item:", custom);
        return;
      }
      const id = "custom-menutItem-" + index;
      const item = styled(button("userButtonPopoverCustomItemButton", id, ""), "userButtonPopoverCustomItemButton__" + id, elements);
      const icon = document.createElement("div");
      icon.setAttribute("aria-hidden", "true");
      Object.assign(icon.style, { display: "inline-block", width: "16px", height: "16px", marginRight: "8px", verticalAlign: "middle" });
      custom.mountIcon(icon);
      unmounts.push(() => custom.unmountIcon(icon));
      item.append(icon, custom.label);
      add(item, () => custom.onClick());
    });
    // Without a callback Clerk's own Sign out reloads the page once the
    // session has ended. Here the listeners hear of it, as they would after
    // the reload.
    add(styled(button("userButtonPopoverActionButton", "signOut", "Sign out"), "userButtonPopoverActionButton__signOut", elements), () => clerk.signOut());
    if (window.__fakeClerkMultiSession === true) {
      add(styled(button("userButtonPopoverActionButton", "signOutAll", "Sign out of all accounts"), "userButtonPopoverActionButton__signOutAll", elements), () => clerk.signOut());
    }
    node.__fakeClerkUnmount = unmounts;
    node.replaceChildren(trigger, menu);
  }
  window.__fakeClerkSignIn = () => {
    try {
      sessionStorage.setItem(SIGNED_IN_KEY, "1");
      sessionStorage.removeItem(DELETED_KEY);
    } catch { /* Signed in for this load only. */ }
    clerk.user = user;
    clerk.session = session;
    for (const listener of listeners) listener({ user });
  };
  window.__fakeClerkEndSession = endSession;
  // Another account signs in in place of the user, as switching accounts in
  // Clerk's multi-session mode does, for this load only. Its token names it,
  // and the browser tests' API accepts it as that account (see fixtures.mjs).
  window.__fakeClerkSwitchTo = ({ id, email }) => {
    clerk.user = { id, primaryEmailAddress: { emailAddress: email }, deleteSelfEnabled: false, async delete() {} };
    clerk.session = { getToken: async () => "smoke-token:" + id };
    for (const listener of listeners) listener({ user: clerk.user });
  };
  window.Clerk = clerk;
})();
