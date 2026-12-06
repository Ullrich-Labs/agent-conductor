// Browser entry for the Now screen. Wires the stream logic (client.ts) to fetch and EventSource,
// renders with view.ts, and handles clicks, posts and the keyboard. State changes only through the
// snapshot and the stream: a post only marks its button as pending (contract section 1).

import type { Id, Op } from "../now/contract.ts";
import { NowClient } from "./client.ts";
import { span } from "./format.ts";
import { browserTransport } from "./transport.ts";
import { actionKey, liveText, noteDraftKey, renderPage, type Pending, type Place, type ViewModel } from "./view.ts";

const root = document.getElementById("app")!;
const brand = document.querySelector(`meta[name="app-name"]`)?.getAttribute("content") ?? "";

const client: NowClient = new NowClient(
  browserTransport(() => client, { snapshot: "/api/now", stream: "/api/now/stream" }), () => Date.now());

// ---- Screen-local state: the open drawer, posts in flight, the note being written ------------------

let openCardId: Id | null = null;
let returnFocusTo: Id | null = null;
let noteFor: ViewModel["noteFor"] = null;
const drafts = new Map<string, string>();
let activityOpen = false;
const announcer = document.getElementById("announce");
let announced = "";
const pending = new Map<string, Pending>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
let lastState: unknown = null;

function clearPending(match: (key: string) => boolean): void {
  for (const key of [...pending.keys()]) {
    if (pending.get(key)!.state === "pending" && match(key)) {
      pending.delete(key);
      clearTimeout(pendingTimers.get(key));
      pendingTimers.delete(key);
    }
  }
}

/** A post's result arrives as a change on the stream; clear the buttons whose object changed. */
function settlePending(ops: readonly Op[]): void {
  for (const op of ops) {
    if (op.op === "need.put" || op.op === "need.drop") {
      const id = op.op === "need.put" ? op.need.id : op.id;
      clearPending((key) => key.startsWith(`need:${id}:`));
    } else if (op.op === "batch.put" || op.op === "batch.drop") {
      const id = op.op === "batch.put" ? op.batch.id : op.id;
      clearPending((key) => key.startsWith(`batch:${id}:`) && !key.includes(":remove:"));
    } else if (op.op === "card.put" || op.op === "card.drop") {
      const id = op.op === "card.put" ? op.card.id : op.id;
      clearPending((key) => key.endsWith(`:remove:${id}`));
    }
  }
}

client.onAccessChange = () => {
  noteFor = null;
  drafts.clear();
  for (const field of root.querySelectorAll<HTMLTextAreaElement>("textarea[data-draft]")) field.value = "";
  for (const timer of pendingTimers.values()) clearTimeout(timer);
  pendingTimers.clear();
  pending.clear();
};

client.onUpdate = (ops) => {
  if (ops) settlePending(ops);
  else if (client.state !== lastState) clearPending(() => true);   // a new snapshot replaced the state
  lastState = client.state;
  render();
};

async function post(key: string, url: string, body: unknown, settlesOnAcceptance = false): Promise<void> {
  const access = client.state?.viewer.access;
  pending.set(key, { state: "pending", text: null });
  render();
  try {
    const response = await fetch(url, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body),
    });
    if (client.state?.viewer.access !== access) return;
    if (response.status === 401) {
      pending.set(key, { state: "failed", text: "You are signed out. Reload the page to sign in." });
    } else if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (client.state?.viewer.access !== access) return;
      pending.set(key, { state: "failed", text: `Not accepted (${response.status})${text ? `: ${text.slice(0, 120)}` : ""}` });
    } else if (settlesOnAcceptance) {
      clearPending((pendingKey) => pendingKey === key);
    } else {
      pendingTimers.set(key, setTimeout(() => {
        if (pending.get(key)?.state === "pending") {
          pending.set(key, { state: "failed", text: "Accepted, but no change has arrived yet." });
          render();
        }
      }, 30_000));
    }
  } catch {
    if (client.state?.viewer.access !== access) return;
    pending.set(key, { state: "failed", text: "The request did not reach the server." });
  }
  render();
}

// ---- Rendering with focus kept --------------------------------------------------------------------

function focusSignature(el: Element | null): string | null {
  if (!(el instanceof HTMLElement) || !root.contains(el)) return null;
  const d = el.dataset;
  const inDrawer = el.closest("[data-drawer]") ? "drawer" : "page";
  return JSON.stringify([inDrawer, el.tagName, d.card ?? null, d.act ?? null, d.need ?? null, d.option ?? null, d.batch ?? null,
    d.command ?? null, el.getAttribute("href"), el.id || null]);
}

function render(): void {
  const state = client.state;
  if (openCardId !== null && !state?.cards.some((c) => c.id === openCardId)) openCardId = null;
  const signature = focusSignature(document.activeElement);
  const textarea = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null;
  const selection = textarea ? [textarea.selectionStart, textarea.selectionEnd] as const : null;
  const scroll = saveScroll();
  const model: ViewModel = {
    view: client.view, state, connection: client.connection, now: client.serverNow(), clockOffset: client.clockOffset,
    openCardId, pending, noteFor, drafts, activityOpen, brand,
  };
  root.innerHTML = renderPage(model);
  document.body.classList.toggle("drawer-open", openCardId !== null);
  restoreScroll(scroll);
  const text = liveText(model);
  if (announcer && text !== announced) { announced = text; announcer.textContent = text; }
  if (signature) {
    for (const el of root.querySelectorAll<HTMLElement>("button, a, select, textarea, [tabindex]")) {
      if (focusSignature(el) === signature) {
        el.focus({ preventScroll: true });
        if (selection && el instanceof HTMLTextAreaElement) el.setSelectionRange(selection[0], selection[1]);
        break;
      }
    }
  }
}

/** A full redraw keeps the scroll positions of the window, the drawer, the board and the activity log. */
function saveScroll(): Record<string, [number, number]> {
  const saved: Record<string, [number, number]> = { window: [window.scrollX, window.scrollY] };
  for (const selector of ["[data-drawer]", ".board", ".log"]) {
    const el = root.querySelector(selector);
    if (el) saved[selector] = [el.scrollLeft, el.scrollTop];
  }
  return saved;
}

function restoreScroll(saved: Record<string, [number, number]>): void {
  for (const [selector, [left, top]] of Object.entries(saved)) {
    if (selector === "window") continue;
    const el = root.querySelector(selector);
    if (el) { el.scrollLeft = left; el.scrollTop = top; }
  }
  window.scrollTo(saved.window[0], saved.window[1]);
}

function focusNote(place: Place): void {
  const scope = place === "drawer" ? root.querySelector("[data-drawer]") : root.querySelector("main");
  (scope?.querySelector(`form[data-place="${place}"] textarea`) as HTMLElement | null)?.focus();
}

/** Elapsed times tick without a full render. */
function refreshElapsed(): void {
  const now = client.serverNow();
  for (const el of root.querySelectorAll<HTMLElement>("[data-since]")) el.textContent = span(now - Number(el.dataset.since));
}

function openDrawer(id: Id): void {
  openCardId = id;
  returnFocusTo = id;
  render();
  (root.querySelector("[data-drawer]") as HTMLElement | null)?.focus();
}

function closeDrawer(): void {
  if (openCardId === null) return;
  openCardId = null;
  noteFor = null;
  render();
  if (returnFocusTo !== null) (root.querySelector(`.card[data-card="${returnFocusTo}"]`) as HTMLElement | null)?.focus();
}

// ---- Events ---------------------------------------------------------------------------------------

root.addEventListener("click", (event) => {
  const target = (event.target as Element).closest<HTMLElement>("[data-act], [data-card]");
  if (!target || (target as HTMLButtonElement).disabled) return;
  const d = target.dataset;
  switch (d.act) {
    case "close": closeDrawer(); return;
    case "decide": {
      const needId = Number(d.need);
      const actionId = actionKey.decide(needId, d.option!);
      const pullRequest = d.pullRequest === undefined ? undefined : JSON.parse(d.pullRequest) as NonNullable<ViewModel["noteFor"]>["pullRequest"];
      if (d.note) {
        const place: Place = target.closest("[data-drawer]") ? "drawer" : "board";
        noteFor = { actionId, place, pullRequest };
        render();
        focusNote(place);
        return;
      }
      // A retry keeps the same cancellation entry open, so it may have no change to send on the stream.
      const retriesCancel = d.option === "look_again" &&
        client.state?.needs.some((need) => need.id === needId && need.kind === "cancel_unclear");
      void post(actionId, `/api/needs/${needId}/decide`, { optionId: d.option, pullRequest }, retriesCancel);
      return;
    }
    case "note-cancel": noteFor = null; render(); return;
    case "command": {
      const batchId = Number(d.batch);
      void post(actionKey.command(batchId, d.command!), `/api/batches/${batchId}/command`, { command: d.command });
      return;
    }
    case "release-hold": {
      const cardId = Number(d.card);
      void post(actionKey.releaseHold(cardId), `/api/cards/${cardId}/command`, { command: "release_hold" });
      return;
    }
    case "remove": {
      const batchId = Number(d.batch);
      const cardId = Number(d.card);
      void post(actionKey.remove(batchId, cardId), `/api/batches/${batchId}/command`, { command: "remove", cardId });
      return;
    }
    case undefined:
      if (d.card) openDrawer(Number(d.card));
      return;
  }
});

root.addEventListener("submit", (event) => {
  const form = event.target as HTMLFormElement;
  if (form.dataset.act !== "note") return;
  event.preventDefault();
  const needId = Number(form.dataset.need);
  const optionId = form.dataset.option!;
  const note = (form.elements.namedItem("note") as HTMLTextAreaElement).value.trim();
  if (!note) return;
  drafts.delete(noteDraftKey(form.dataset.place as Place, actionKey.decide(needId, optionId)));
  const pullRequest = noteFor?.pullRequest;
  noteFor = null;
  void post(actionKey.decide(needId, optionId), `/api/needs/${needId}/decide`, { optionId, note, pullRequest });
});

root.addEventListener("input", (event) => {
  const target = event.target as HTMLTextAreaElement;
  if (target.dataset.draft) drafts.set(target.dataset.draft, target.value);
});

// The activity log stays open or closed across redraws.
root.addEventListener("toggle", (event) => {
  const target = event.target as HTMLDetailsElement;
  if (target.dataset.act === "activity") activityOpen = target.open;
}, true);

function moveBetweenCards(card: HTMLElement, key: string): boolean {
  const lanes = [...root.querySelectorAll<HTMLElement>(".board .lane")];
  const lane = card.closest<HTMLElement>(".lane")!;
  const inLane = [...lane.querySelectorAll<HTMLElement>(".card")];
  const index = inLane.indexOf(card);
  let next: HTMLElement | undefined;
  if (key === "ArrowDown") next = inLane[index + 1];
  if (key === "ArrowUp") next = inLane[index - 1];
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const step = key === "ArrowLeft" ? -1 : 1;
    for (let i = lanes.indexOf(lane) + step; i >= 0 && i < lanes.length; i += step) {
      const cards = [...lanes[i].querySelectorAll<HTMLElement>(".card")];
      if (cards.length) { next = cards[Math.min(index, cards.length - 1)]; break; }
    }
  }
  next?.focus();
  return next !== undefined;
}

document.addEventListener("keydown", (event) => {
  const active = document.activeElement as HTMLElement | null;
  if (event.key === "Escape") {
    if (noteFor !== null) { noteFor = null; render(); event.preventDefault(); return; }
    if (openCardId !== null) { closeDrawer(); event.preventDefault(); }
    return;
  }
  if (event.key === "Tab" && openCardId !== null) {
    const drawer = root.querySelector<HTMLElement>("[data-drawer]");
    if (!drawer) return;
    const focusable = [...drawer.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], textarea, select")];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (active === first || active === drawer)) { last.focus(); event.preventDefault(); }
    else if (!event.shiftKey && active === last) { first.focus(); event.preventDefault(); }
    else if (!drawer.contains(active)) { first.focus(); event.preventDefault(); }
    return;
  }
  if (active?.classList.contains("card") && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
    if (moveBetweenCards(active, event.key)) event.preventDefault();
  }
});

setInterval(() => client.tick(), 1_000);
setInterval(refreshElapsed, 5_000);
render();
client.start();
