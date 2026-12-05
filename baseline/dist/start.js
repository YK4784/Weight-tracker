// Gets Baseline open again, once, when the app fails to start: a module that
// failed to load, or modules from two deploys that don't fit together (see
// sw.js). app.mjs marks <html> with data-started as the last thing it does
// when it first runs. If that hasn't happened once the page has run its
// scripts, this reloads the page with the RECOVER query flag, and the service
// worker answers it from its copy, a whole set of files from one deploy.
//
// It reloads only once. If the page that comes back doesn't start either, it
// stays as it is and shows "Baseline couldn’t open" with a Reload button. A
// flag in sessionStorage, under GUARD, keeps a reload from starting over
// while the flag in the address has gone, and starting clears it. Nothing
// else is touched: changes waiting to sync stay in localStorage.
//
// index.html loads this in the <head>, ahead of app.mjs and not as a module,
// so it runs even when the modules can't.
(() => {
  const RECOVER = "recover";
  const GUARD = "baseline.recovered.v1";
  const root = document.documentElement;
  const url = new URL(location.href);
  // The flag is taken out of the address at once, so the app never sees it.
  const recovering = url.searchParams.has(RECOVER);
  if (recovering) {
    url.searchParams.delete(RECOVER);
    history.replaceState(history.state, "", url.href);
  }

  function recoveredBefore() {
    try { return sessionStorage.getItem(GUARD) !== null; } catch { return false; }
  }

  function showFailure() {
    document.getElementById("auth-loading")?.setAttribute("hidden", "");
    document.getElementById("start-error")?.removeAttribute("hidden");
    document.getElementById("auth")?.setAttribute("aria-busy", "false");
    document.getElementById("start-retry")?.addEventListener("click", () => location.reload());
  }

  function check() {
    if (root.hasAttribute("data-started")) {
      try { sessionStorage.removeItem(GUARD); } catch { /* Nothing was kept. */ }
      return;
    }
    if (recovering || recoveredBefore()) return showFailure();
    // Without storage, the flag in the address alone stops a second reload.
    try { sessionStorage.setItem(GUARD, "1"); } catch { /* See above. */ }
    url.searchParams.set(RECOVER, "1");
    location.replace(url.href);
  }

  // By DOMContentLoaded the app's module has run, or failed to load or link.
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", check, { once: true });
  else check();
})();
