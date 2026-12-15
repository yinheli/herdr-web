import { api, AuthError } from "./api";
import { byId, showToast } from "./dom";
import { metaLine, statusLabel, terminalTitle } from "./format";
import type { ListResponse, TerminalInfo } from "./types";

export interface InboxHost {
  openTerminal(id: string): void;
  sendKey(id: string, key: string): void;
}

const GROUPS = [
  {
    key: "needs",
    title: "Needs you",
    match: (info: TerminalInfo) =>
      info.status === "blocked" || info.status === "error",
  },
  { key: "done", title: "Done", match: (info: TerminalInfo) => info.status === "done" },
  {
    key: "working",
    title: "Working",
    match: (info: TerminalInfo) => info.status === "working",
  },
  {
    key: "idle",
    title: "Idle",
    match: (info: TerminalInfo) =>
      !["blocked", "error", "done", "working"].includes(info.status),
  },
] as const;


const inboxView = byId<HTMLElement>("inbox-view");
const inboxSummary = byId<HTMLElement>("inbox-summary");
const liveDot = byId<HTMLElement>("live-dot");
const searchInput = byId<HTMLInputElement>("search");
const searchClear = byId<HTMLButtonElement>("search-clear");
const inboxScroll = byId<HTMLElement>("inbox-scroll");
const inboxList = byId<HTMLElement>("inbox-list");
const inboxEmpty = byId<HTMLElement>("inbox-empty");
const emptyTitle = byId<HTMLElement>("empty-title");
const emptyText = byId<HTMLElement>("empty-text");

let inboxHost: InboxHost = {
  openTerminal: () => {},
  sendKey: () => {},
};
let lastList: TerminalInfo[] = [];
let lastListKey = "";
let lastListAt = 0;
let listLoading = false;
let listTimer: number | undefined;
let listFailures = 0;
let inboxScrolling = false;
let inboxRenderPending = false;
let inboxIdleTimer: number | undefined;
let connectionOk = true;
let searchQuery = "";

const pins = new Set<string>();
const read = new Map<string, number>();

const PINS_KEY = "herdr.pins.v2";
const READ_KEY = "herdr.read.v2";
const CACHE_KEY = "herdr.inbox.v2";

function loadStored(): void {
  try {
    const storedPins: unknown = JSON.parse(localStorage.getItem(PINS_KEY) || "[]");
    if (Array.isArray(storedPins)) {
      for (const value of storedPins) {
        if (typeof value === "string") pins.add(value);
      }
    }
  } catch {}
  try {
    const storedRead: unknown = JSON.parse(localStorage.getItem(READ_KEY) || "{}");
    if (storedRead && typeof storedRead === "object") {
      for (const [id, turn] of Object.entries(storedRead)) {
        if (typeof turn === "number") read.set(id, turn);
      }
    }
  } catch {}
  try {
    const cached: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (
      cached &&
      typeof cached === "object" &&
      "terminals" in cached &&
      Array.isArray(cached.terminals)
    ) {
      lastList = cached.terminals as TerminalInfo[];
      if ("at" in cached && typeof cached.at === "number") lastListAt = cached.at;
    }
  } catch {}
}

function savePins(): void {
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify([...pins]));
  } catch {}
}

function saveRead(): void {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify(Object.fromEntries(read)));
  } catch {}
}

function saveCache(): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ terminals: lastList, at: lastListAt }));
  } catch {}
}

function isUnread(info: TerminalInfo): boolean {
  return info.status === "done" && (read.get(info.id) ?? -1) < info.turn;
}

function markRead(info: TerminalInfo): void {
  if ((read.get(info.id) ?? -1) >= info.turn) return;
  read.set(info.id, info.turn);
  saveRead();
  if (!inboxView.hidden) renderInbox();
}

function togglePin(id: string): void {
  if (pins.has(id)) pins.delete(id);
  else pins.add(id);
  savePins();
  if (!inboxView.hidden) renderInbox();
}

function setConnection(ok: boolean): void {
  connectionOk = ok;
  liveDot.classList.toggle("is-live", ok);
  liveDot.classList.toggle("is-offline", !ok);
  updateInboxSummary();
}

function updateInboxSummary(): void {
  if (!lastList.length) {
    inboxSummary.textContent = connectionOk ? "No agents yet" : "Offline";
    return;
  }
  const needs = lastList.filter((info) => GROUPS[0].match(info)).length;
  const done = lastList.filter((info) => info.status === "done").length;
  const working = lastList.filter((info) => info.status === "working").length;
  const idle = lastList.filter((info) => GROUPS[3].match(info)).length;
  const parts: string[] = [];
  if (needs) parts.push(`${needs} need you`);
  if (done) parts.push(`${done} done`);
  if (working) parts.push(`${working} working`);
  if (idle && !needs) parts.push(`${idle} idle`);
  if (!parts.length) parts.push(`${lastList.length} agent${lastList.length === 1 ? "" : "s"}`);
  inboxSummary.textContent = connectionOk
    ? parts.join(" · ")
    : "Offline · showing last sync";
}

function noteInboxScroll(): void {
  inboxScrolling = true;
  window.clearTimeout(inboxIdleTimer);
  inboxIdleTimer = window.setTimeout(() => {
    inboxScrolling = false;
    if (inboxRenderPending && !inboxView.hidden) {
      inboxRenderPending = false;
      renderInbox();
    }
  }, 220);
}

function renderInbox(): void {
  inboxRenderPending = false;
  const scrollTop = inboxScroll.scrollTop;
  const query = searchQuery.trim().toLowerCase();
  const visible = lastList.filter((info) => {
    if (!query) return true;
    return [
      info.id,
      info.title,
      info.agent,
      info.cwd,
      info.where,
      info.machine,
      statusLabel(info.status),
    ]
      .join(" ")
      .toLowerCase()
      .includes(query);
  });

  inboxList.replaceChildren();
  updateInboxSummary();

  if (!visible.length) {
    inboxEmpty.hidden = false;
    if (!lastList.length) {
      emptyTitle.textContent = "No live agents";
      emptyText.textContent =
        "Start an agent in Herdr or with hc. This Inbox updates itself.";
    } else if (query) {
      emptyTitle.textContent = "No matches";
      emptyText.textContent = "Try another agent, folder or machine.";
    } else {
      emptyTitle.textContent = "Nothing here";
      emptyText.textContent = "Your pinned and live agents will appear here.";
    }
    inboxScroll.scrollTop = scrollTop;
    return;
  }

  inboxEmpty.hidden = true;
  const pinned = visible.filter((info) => pins.has(info.id));
  if (pinned.length) {
    inboxList.append(section("Pinned", pinned));
  }
  for (const group of GROUPS) {
    const items = visible.filter((info) => !pins.has(info.id) && group.match(info));
    if (items.length) inboxList.append(section(group.title, items));
  }
  inboxScroll.scrollTop = scrollTop;
}

function section(title: string, items: TerminalInfo[]): HTMLElement {
  const wrap = document.createElement("section");
  const head = document.createElement("div");
  head.className = "section-head";
  head.innerHTML = `<span>${title}</span><span class="count">${items.length}</span>`;
  wrap.append(head);
  for (const info of items) wrap.append(agentRow(info));
  return wrap;
}

function agentRow(info: TerminalInfo): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "agent-row";
  if (pins.has(info.id)) wrap.classList.add("is-pinned");
  if (isUnread(info)) wrap.classList.add("is-unread");

  const pinAction = document.createElement("div");
  pinAction.className = "swipe-action swipe-pin";
  pinAction.textContent = pins.has(info.id) ? "Unpin" : "Pin";

  const escAction = document.createElement("div");
  escAction.className = "swipe-action swipe-esc";
  escAction.textContent = "Esc";

  const row = document.createElement("button");
  row.type = "button";
  row.className = "row";
  row.dataset.id = info.id;
  row.setAttribute(
    "aria-label",
    `${terminalTitle(info)} — ${statusLabel(info.status)} — open agent`,
  );

  const dot = document.createElement("span");
  dot.className = `dot status-${info.status}`;

  const main = document.createElement("span");
  main.className = "row-main";

  const title = document.createElement("span");
  title.className = "row-title";
  title.dir = "auto";
  title.textContent = terminalTitle(info);

  const meta = document.createElement("span");
  meta.className = "row-meta";
  meta.dir = "auto";
  meta.textContent = metaLine(info) || info.id;

  main.append(title, meta);

  const right = document.createElement("span");
  right.className = "row-right";

  const status = document.createElement("span");
  status.className = `status-pill status-${info.status}`;
  status.textContent = statusLabel(info.status);

  const chevron = document.createElement("span");
  chevron.className = "row-chev";
  chevron.textContent = "›";

  right.append(status, chevron);

  const unread = document.createElement("span");
  unread.className = "unread-dot";
  right.prepend(unread);

  const star = document.createElement("span");
  star.className = "pin-star";
  star.textContent = "★";

  row.append(dot, main, right, star);
  wrap.append(pinAction, escAction, row);
  wireSwipe(wrap, row, info);
  return wrap;
}

function wireSwipe(wrap: HTMLElement, row: HTMLButtonElement, info: TerminalInfo): void {
  let active = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let dx = 0;
  let suppressed = false;

  const reset = () => {
    wrap.classList.remove("is-swiping", "swiping-left", "swiping-right");
    row.style.transform = "";
  };

  row.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    active = true;
    moved = false;
    dx = 0;
    startX = event.clientX;
    startY = event.clientY;
    reset();
  });

  row.addEventListener("pointermove", (event) => {
    if (!active) return;
    dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!moved && Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    if (!moved && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) {
      active = false;
      reset();
      return;
    }
    if (Math.abs(dx) < 8) return;
    moved = true;
    if (row.setPointerCapture) {
      try {
        row.setPointerCapture(event.pointerId);
      } catch {}
    }
    wrap.classList.add("is-swiping");
    wrap.classList.toggle("swiping-right", dx > 0);
    wrap.classList.toggle("swiping-left", dx < 0);
    row.style.transform = `translateX(${Math.max(-130, Math.min(130, dx))}px)`;
  });

  row.addEventListener("pointerup", () => {
    if (!active) return;
    active = false;
    if (moved) {
      suppressed = true;
      window.setTimeout(() => {
        suppressed = false;
      }, 350);
      if (dx > 70) {
        togglePin(info.id);
        showToast(pins.has(info.id) ? "Pinned" : "Unpinned", 1200);
        if ("vibrate" in navigator) navigator.vibrate(8);
      } else if (dx < -70) {
        void inboxHost.sendKey(info.id, "esc");
        showToast("Esc sent", 1200);
        if ("vibrate" in navigator) navigator.vibrate(12);
      }
    }
    reset();
  });

  row.addEventListener("pointercancel", () => {
    active = false;
    reset();
  });

  row.addEventListener("click", (event) => {
    if (suppressed) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    void inboxHost.openTerminal(info.id);
  });
}

async function loadInbox(initial = false): Promise<boolean> {
  if (listLoading) return true;
  listLoading = true;
  try {
    const data = await api<ListResponse>("/api/terminals");
    lastList = data.terminals;
    lastListAt = data.at || Date.now();
    listFailures = 0;
    setConnection(true);
    saveCache();
    const key = data.terminals
      .map((info) =>
        [
          info.id,
          info.agent,
          info.title,
          info.cwd,
          info.where,
          info.status,
          // The row only uses the turn to mark finished work unread.
          info.status === "done" ? info.turn : 0,
        ].join("\u0000"),
      )
      .join("\u0001");
    if (key !== lastListKey || initial) {
      lastListKey = key;
      if (!initial && inboxScrolling) inboxRenderPending = true;
      else renderInbox();
    }
    return true;
  } catch (error) {
    if (error instanceof AuthError) return false;
    listFailures += 1;
    setConnection(false);
    if (inboxScrolling) inboxRenderPending = true;
    else renderInbox();
    return true;
  } finally {
    listLoading = false;
    scheduleList();
  }
}

function scheduleList(): void {
  window.clearTimeout(listTimer);
  listTimer = window.setTimeout(() => {
    listTimer = undefined;
    if (!inboxView.hidden && !document.hidden) void loadInbox();
  }, listFailures ? 4500 : 2200);
}

function updateSearch(): void {
  searchQuery = searchInput.value;
  searchClear.hidden = !searchQuery;
  renderInbox();
}


function wireInboxEvents(): void {
  for (const type of [
    "scroll",
    "touchstart",
    "touchend",
    "pointerdown",
    "pointerup",
  ] as const) {
    inboxScroll.addEventListener(type, noteInboxScroll, { passive: true });
  }
  searchInput.addEventListener("input", updateSearch);
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    updateSearch();
    searchInput.focus();
  });
}

export function initInbox(host: InboxHost): void {
  inboxHost = host;
  loadStored();
  wireInboxEvents();
}

export function pauseInbox(): void {
  window.clearTimeout(listTimer);
  listTimer = undefined;
}

export function resumeInboxView(): void {
  if (inboxRenderPending) {
    inboxRenderPending = false;
    renderInbox();
  }
}

export function resetInbox(): void {
  lastList = [];
  lastListKey = "";
  inboxList.replaceChildren();
}

export {
  loadInbox,
  scheduleList,
  setConnection,
};
