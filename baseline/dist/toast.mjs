// The toast, and the helpers that keep focus on the page after a change.
// The toast's state lives here, and app.mjs reaches it only through what this
// module exports: it reads `toast`, which it can't assign to, and sets where
// focus goes after Undo with setToastReturn. Nothing here reads the log, so
// it needs only the page's #toast, #main and #auth.

const $ = id => document.getElementById(id);

// The toast at the bottom of the page. Its message goes through a status
// region, so screen readers announce it. It can carry an action button, such
// as "Try again". An error stays until it's dismissed or its action succeeds.
// Anything else fades after `duration` ms, but not while the mouse is over it
// or focus is in it.
const TOAST_DURATION = 4000;
// A message that offers something, such as showing weights in another unit, stays longer.
export const OFFER_DURATION = 10_000;
// A message that offers Undo, after a deletion (see deleteWithUndo).
export const UNDO_DURATION = 8000;
export let toast = null; // What the toast shows: { error, duration, acting, target }. Null while it's closed.
let toastTimer;
let toastHover = false;
// Where focus was before it moved into the toast. After Undo, a function
// that finds where it goes instead: the row or goal put back (see deleteWithUndo).
let toastReturn = null;

// `action` is { label, run }. While `run` is working its button does nothing,
// and once it's done the toast closes, unless `run` showed a message of its own.
// Returns what the toast shows, or null if the message was left out.
export function notify(message, { action = null, error = false, duration = TOAST_DURATION } = {}) {
  // A confirmation doesn't push an error out of view, unless it comes from that error's own action.
  if (toast?.error && !error && !toast.acting) return null;
  const element = $("toast");
  const hadFocus = element.contains(document.activeElement);
  const shown = toast = { error, duration, acting: false };
  $("toast-message").textContent = message;
  const buttons = [];
  if (action) {
    buttons.push(toastButton(action.label, async button => {
      if (shown.acting) return;
      shown.acting = true;
      button.setAttribute("aria-disabled", "true");
      try { await action.run(); } catch (failure) { console.error(failure); }
      shown.acting = false;
      button.removeAttribute("aria-disabled");
      if (toast === shown) closeToast();
    }));
  }
  if (error) buttons.push(toastButton("Dismiss", closeToast));
  $("toast-actions").replaceChildren(...buttons);
  element.classList.toggle("has-actions", buttons.length > 0);
  element.classList.add("is-open");
  // Replacing the buttons would drop focus, so it moves to the new ones, or back where it came from.
  if (hadFocus) buttons[0] ? buttons[0].focus() : returnFocus();
  startToastTimer();
  return shown;
}

function toastButton(label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "toast-button";
  button.textContent = label;
  button.addEventListener("click", () => onClick(button));
  return button;
}

export function closeToast() {
  clearTimeout(toastTimer);
  const hadFocus = $("toast").contains(document.activeElement);
  toast = null;
  toastHover = false;
  $("toast").classList.remove("is-open", "has-actions");
  $("toast-message").textContent = "";
  $("toast-actions").replaceChildren();
  if (hadFocus) returnFocus();
}

function returnFocus() {
  const back = typeof toastReturn === "function" ? toastReturn() : toastReturn;
  const target = back?.isConnected && back.checkVisibility?.() !== false ? back : $("main").hidden ? $("auth") : $("main");
  target.focus({ preventScroll: true });
}

// Whether focus has been lost: it's on the body, or on an element that has
// gone from the page or is hidden, as when a dialog's opener goes with a change.
function focusLost() {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected || !active.checkVisibility();
}

// The first of `elements` that's on the page and showing.
export const firstShown = elements => elements.find(element => element?.isConnected && element.checkVisibility()) ?? null;

// Puts focus on the first of `elements` that's showing, but only once it has
// been lost, so it never moves from where the user has since put it.
export function refocus(elements) {
  if (focusLost()) firstShown(elements)?.focus({ preventScroll: true });
}

// The pencil of `date`'s row in `table`, found by `attribute` (data-edit or
// data-waist-edit). If that row isn't shown, the pencil of the row that took
// its place: the next older one, or else the newer one before it. Null when
// the table shows no rows. Rows go newest first.
export function rowButton(table, attribute, date) {
  const buttons = [...table.querySelectorAll("button[" + attribute + "]")].filter(button => button.checkVisibility());
  const day = button => button.getAttribute(attribute);
  return buttons.find(button => day(button) === date) ?? buttons.find(button => day(button) < date) ?? buttons.findLast(button => day(button) > date) ?? null;
}

// Rebuilding a table's rows removes the pencil that has focus, as when a
// dialog opened from it closes and the table shows the change. Focus then
// goes to the same row's pencil, or if the row has gone, the one that took
// its place (see rowButton), or else the first of `fallback()` that's
// showing, so it doesn't drop to the top of the page.
export function rebuildRows(table, attribute, rebuild, fallback) {
  const active = document.activeElement;
  const date = active?.localName === "button" && table.contains(active) ? active.getAttribute(attribute) : null;
  rebuild();
  if (date !== null && !active.isConnected) refocus([rowButton(table, attribute, date), ...fallback()]);
}

function startToastTimer() {
  clearTimeout(toastTimer);
  if (toast && !toast.error && !toastHover && !$("toast").contains(document.activeElement)) toastTimer = setTimeout(closeToast, toast.duration);
}

// After Undo, focus goes from the toast to what `back()` returns, such as
// the restored row's pencil (see deleteWithUndo in app.mjs).
export function setToastReturn(back) {
  toastReturn = back;
}

// The toast holds still while the mouse is over it or focus is in it.
// app.mjs calls this once, as the page starts.
export function watchToast() {
  $("toast").addEventListener("pointerenter", event => {
    if (event.pointerType !== "mouse") return;
    toastHover = true;
    clearTimeout(toastTimer);
  });
  $("toast").addEventListener("pointerleave", event => {
    if (event.pointerType !== "mouse") return;
    toastHover = false;
    startToastTimer();
  });
  $("toast").addEventListener("focusin", event => {
    if (!$("toast").contains(event.relatedTarget)) toastReturn = event.relatedTarget;
    clearTimeout(toastTimer);
  });
  // Once focus has settled somewhere else.
  $("toast").addEventListener("focusout", () => setTimeout(startToastTimer));
}
