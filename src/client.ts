import { Terminal } from "@xterm/xterm";

interface TerminalInfo {
  id: string;
  agent: string;
  title: string;
  cwd: string;
  where: string;
  state: string;
  status: string;
  turn: number;
  cols: number;
  rows: number;
  foreground: string;
  statusMs: number;
  machine: string;
}

interface ListResponse {
  terminals: TerminalInfo[];
  hiddenFinished: number;
  at: number;
}

interface DetailResponse {
  terminal: TerminalInfo;
}

interface ReadResponse {
  text: string;
  complete: boolean;
  how: string;
}

type View = "login" | "inbox" | "terminal";

const STATUS_LABEL: Record<string, string> = {
  blocked: "Needs you",
  error: "Error",
  done: "Done",
  working: "Working",
  idle: "Idle",
  finished: "Finished",
};

const THEME = {
  background: "#0b0e14",
  foreground: "#d7dce8",
  cursor: "#7aa2f7",
  selectionBackground: "rgba(122, 162, 247, 0.28)",
  black: "#1b2230",
  red: "#f7768e",
  green: "#9ece6a",
  yellow: "#e0af68",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#7dcfff",
  white: "#c0caf5",
  brightBlack: "#414868",
  brightRed: "#ff7a93",
  brightGreen: "#b9f27c",
  brightYellow: "#ff9e64",
  brightBlue: "#7da6ff",
  brightMagenta: "#bb9af7",
  brightCyan: "#0db9d7",
  brightWhite: "#d5d9e6",
};

const TERM_FONT_SIZE = 13;
const TERM_LINE_HEIGHT = 1.2;
const TERM_FONT_FAMILY =
  "'Herdr Mono', 'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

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

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element as T;
}

const loginView = byId<HTMLElement>("login-view");
const loginForm = byId<HTMLFormElement>("login-form");
const passwordInput = byId<HTMLInputElement>("password");
const loginButton = byId<HTMLButtonElement>("login-button");
const loginError = byId<HTMLElement>("login-error");

const inboxView = byId<HTMLElement>("inbox-view");
const installBtn = byId<HTMLButtonElement>("install-btn");
const installBanner = byId<HTMLButtonElement>("install-banner");
const settingsBtn = byId<HTMLButtonElement>("settings-btn");
const inboxSummary = byId<HTMLElement>("inbox-summary");
const liveDot = byId<HTMLElement>("live-dot");
const searchInput = byId<HTMLInputElement>("search");
const searchClear = byId<HTMLButtonElement>("search-clear");
const inboxScroll = byId<HTMLElement>("inbox-scroll");
const inboxList = byId<HTMLElement>("inbox-list");
const inboxEmpty = byId<HTMLElement>("inbox-empty");
const emptyTitle = byId<HTMLElement>("empty-title");
const emptyText = byId<HTMLElement>("empty-text");

const terminalView = byId<HTMLElement>("terminal-view");
const termBack = byId<HTMLButtonElement>("term-back");
const termName = byId<HTMLElement>("term-name");
const termMeta = byId<HTMLElement>("term-meta");
const termStatus = byId<HTMLElement>("term-status");
const termScroll = byId<HTMLElement>("term-scroll");
const terminalEl = byId<HTMLElement>("terminal");
const keybar = byId<HTMLElement>("keybar");
const termCompose = byId<HTMLFormElement>("term-compose");
const termInput = byId<HTMLTextAreaElement>("term-input");
const termSend = byId<HTMLButtonElement>("term-send");
const zoomOut = byId<HTMLButtonElement>("zoom-out");
const zoomFit = byId<HTMLButtonElement>("zoom-fit");
const zoomIn = byId<HTMLButtonElement>("zoom-in");
const widthToggle = byId<HTMLButtonElement>("width-toggle");
const jumpLatest = byId<HTMLButtonElement>("jump-latest");

const settingsEl = byId<HTMLElement>("settings");
const settingsBackdrop = byId<HTMLElement>("settings-backdrop");
const settingsClose = byId<HTMLButtonElement>("settings-close");
const sheetInstall = byId<HTMLButtonElement>("sheet-install");
const sheetInstallHelp = byId<HTMLButtonElement>("sheet-install-help");
const settingsVersion = byId<HTMLElement>("settings-version");
const logoutBtn = byId<HTMLButtonElement>("logout");

const toastEl = byId<HTMLElement>("toast");

class AuthError extends Error {}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "same-origin",
  });

  if (response.status === 401) {
    showLogin();
    throw new AuthError("unauthorized");
  }

  if (!response.ok) {
    let message = response.statusText;
    try {
      const data: unknown = await response.json();
      if (
        data &&
        typeof data === "object" &&
        "error" in data &&
        typeof data.error === "string"
      ) {
        message = data.error;
      }
    } catch {}
    throw new Error(message);
  }

  return (await response.json()) as T;
}

let booted = false;
let currentView: View = "login";
let currentTerminalId: string | null = null;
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
let toastTimer: number | undefined;
let hcVersion = "";

const pins = new Set<string>();
const read = new Map<string, number>();

const PINS_KEY = "herdr.pins.v2";
const READ_KEY = "herdr.read.v2";
const CACHE_KEY = "herdr.inbox.v2";

function showToast(message: string, ms = 2400): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, ms);
}

function statusLabel(status: string): string {
  return STATUS_LABEL[status] || (status ? status : "Shell");
}

function cleanTitle(title: string): string {
  return title
    .replace(/[\u2800-\u28ff]/g, "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^[π>›»\s]+/u, "")
    .trim();
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "";
}

function metaLine(info: TerminalInfo): string {
  const parts = [info.agent];
  if (info.machine) parts.push(info.machine);
  if (info.where) parts.push(info.where);
  const dir = basename(info.cwd);
  if (dir && !info.where.includes(dir)) parts.push(dir);
  return parts.filter(Boolean).join(" · ");
}

function terminalTitle(info: TerminalInfo): string {
  return (
    cleanTitle(info.title) ||
    basename(info.cwd) ||
    info.agent ||
    info.id ||
    "Agent"
  );
}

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
  if (currentView === "inbox") renderInbox();
}

function togglePin(id: string): void {
  if (pins.has(id)) pins.delete(id);
  else pins.add(id);
  savePins();
  if (currentView === "inbox") renderInbox();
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
    if (inboxRenderPending && currentView === "inbox") {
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
        void sendKey(info.id, "esc");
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
    void openTerminal(info.id);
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
    if (currentView === "inbox" && !document.hidden && booted) void loadInbox();
  }, listFailures ? 4500 : 2200);
}

function updateSearch(): void {
  searchQuery = searchInput.value;
  searchClear.hidden = !searchQuery;
  renderInbox();
}

function showView(view: View): void {
  currentView = view;
  loginView.hidden = view !== "login";
  inboxView.hidden = view !== "inbox";
  terminalView.hidden = view !== "terminal";
  document.body.dataset.view = view;
  if (view !== "inbox") {
    window.clearTimeout(listTimer);
    listTimer = undefined;
  }
}

function setRoute(path: string): void {
  if (location.hash !== path) {
    history.replaceState(null, "", path);
  }
}

function showInbox(): void {
  if (currentTerminalId) closeTerminal();
  showView("inbox");
  setRoute("#/");
  if (inboxRenderPending) {
    inboxRenderPending = false;
    renderInbox();
  }
  void loadInbox();
  scheduleList();
}

function route(): void {
  if (!booted) return;
  const hash = location.hash || "#/";
  const terminalMatch = hash.match(/^#\/t\/(.+)$/);
  if (terminalMatch) {
    let id = terminalMatch[1];
    try {
      id = decodeURIComponent(id);
    } catch {}
    if (id) void openTerminal(id);
    else showInbox();
    return;
  }
  const agentMatch = hash.match(/^#\/a\/(.+)$/);
  if (agentMatch) {
    let id = agentMatch[1];
    try {
      id = decodeURIComponent(id);
    } catch {}
    if (id) void openTerminal(id);
    else showInbox();
    return;
  }
  showInbox();
}

function showLogin(): void {
  booted = false;
  window.clearTimeout(listTimer);
  listTimer = undefined;
  if (currentTerminalId) closeTerminal();
  showView("login");
  loginError.hidden = true;
  loginButton.disabled = false;
  loginButton.textContent = "Pair";
  window.setTimeout(() => passwordInput.focus(), 80);
}

function hideLogin(): void {
  loginView.hidden = true;
}

async function submitLogin(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  loginError.hidden = true;
  loginButton.disabled = true;
  loginButton.textContent = "Pairing…";
  try {
    await api<{ ok: true }>("/api/login", {
      method: "POST",
      body: JSON.stringify({ password: passwordInput.value }),
    });
    passwordInput.value = "";
    booted = true;
    hideLogin();
    void loadInbox(true);
    route();
  } catch (error) {
    const message =
      error instanceof Error && error.message !== "unauthorized"
        ? error.message
        : "Wrong password";
    loginError.textContent = message;
    loginError.hidden = false;
    passwordInput.select();
  } finally {
    loginButton.disabled = false;
    loginButton.textContent = "Pair";
  }
}

async function logout(): Promise<void> {
  try {
    await api<{ ok: true }>("/api/logout", { method: "POST" });
  } catch {}
  booted = false;
  if (currentTerminalId) closeTerminal();
  lastList = [];
  lastListKey = "";
  inboxList.replaceChildren();
  closeSettings();
  showLogin();
}

async function sendText(
  id: string,
  text: string,
  force = false,
): Promise<boolean> {
  if (!text) return false;
  try {
    await api<{ ok: true }>("/api/send", {
      method: "POST",
      body: JSON.stringify({ id, text, force }),
    });
    showToast("Sent", 1000);
    return true;
  } catch (error) {
    if (!(error instanceof AuthError)) {
      showToast(error instanceof Error ? error.message : "Send failed", 4000);
    }
    return false;
  }
}

async function sendKey(id: string, key: string): Promise<void> {
  await sendKeys(id, [key]);
}

async function sendKeys(id: string, keys: string[]): Promise<void> {
  if (!id || !keys.length) return;
  try {
    await api<{ ok: true }>("/api/key", {
      method: "POST",
      body: JSON.stringify({ id, keys }),
    });
  } catch (error) {
    if (!(error instanceof AuthError)) {
      showToast(error instanceof Error ? error.message : "Key failed", 4000);
    }
  }
}

async function submitComposer(
  form: HTMLFormElement,
  input: HTMLTextAreaElement,
): Promise<void> {
  const id = currentTerminalId;
  const text = input.value;
  if (!id || !text.trim()) return;
  if (text.length > 8192) {
    showToast("Message is too long", 3000);
    return;
  }
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (button) button.disabled = true;
  try {
    const ok = await sendText(id, text);
    if (ok) {
      input.value = "";
      autoGrow(input);
    }
  } finally {
    if (button) button.disabled = false;
    if (!document.hidden) input.focus();
  }
}

function autoGrow(input: HTMLTextAreaElement): void {
  input.style.height = "auto";
  input.style.height = `${Math.min(132, input.scrollHeight)}px`;
}

let terminal: Terminal | null = null;
let stream: EventSource | null = null;
let termInfo: TerminalInfo | null = null;
let termRetries = 0;
let followOutput = true;
let zoom = 1;
let initialScrollDone = false;
let initialScrollTimer: number | undefined;
let initialScrollFallback: number | undefined;
let termDetailTimer: number | undefined;
let scrollSubscription: { dispose(): void } | null = null;
let writeSubscription: { dispose(): void } | null = null;
let touchScroll: TouchScroll | null = null;
let touchFling = 0;
let touchFlingX = 0;
// Signed pixels the rendered rows are offset from xterm's line-aligned buffer.
// Positive follows a downward finger; kept under one cell so scrolling moves
// pixels continuously while xterm still scrolls by whole lines.
let scrollPixels = 0;
// Pixels the screen is shifted left in wide layouts. Like scrollPixels this is
// a transform, so the clipped screen can pan without native horizontal scroll.
let scrollX = 0;
let screenEl: HTMLElement | null = null;
let cellHeightCache = 0;

type WidthMode = "fit" | "wide";
let widthMode: WidthMode = "wide";
let naturalCols = 80;
let naturalRows = 24;
let cellMetricsCache: { width: number; height: number } | null = null;
let refitTimer: number | undefined;
// Ignore the detail echo across the detach/reattach gap after a resize.
let ignoreDetailSizeUntil = 0;

interface TouchScroll {
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lastAt: number;
  velocity: number;
  velocityX: number;
  axis: "x" | "y" | null;
}

function termCellMetrics(): { width: number; height: number } {
  if (cellMetricsCache) return cellMetricsCache;
  const probe = document.createElement("span");
  probe.textContent = "M".repeat(32);
  probe.style.cssText =
    "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;" +
    `font-family:${TERM_FONT_FAMILY};font-size:${TERM_FONT_SIZE}px;` +
    "line-height:normal;letter-spacing:0";
  document.body.append(probe);
  const rect = probe.getBoundingClientRect();
  probe.remove();
  cellMetricsCache = {
    width: rect.width > 0 ? rect.width / 32 : 7.8,
    // xterm derives the row height from the font's natural line box, not
    // from fontSize * lineHeight.
    height: Math.max(1, Math.floor(rect.height * TERM_LINE_HEIGHT)),
  };
  return cellMetricsCache;
}

function fitTerminalSize(
  cols: number,
  rows: number,
): { cols: number; rows: number } {
  if (termScroll.clientWidth < 40 || termScroll.clientHeight < 40) {
    return { cols, rows };
  }
  const cell = termCellMetrics();
  const fitCols = Math.max(
    20,
    Math.floor((termScroll.clientWidth - 12) / cell.width),
  );
  const fitRows = Math.max(
    12,
    Math.floor((termScroll.clientHeight - 2) / cell.height),
  );
  return {
    cols: Math.min(cols, fitCols),
    rows: Math.min(rows, fitRows),
  };
}

function updateWidthToggle(): void {
  if (!termInfo) {
    widthToggle.hidden = true;
    return;
  }
  const fit = fitTerminalSize(naturalCols, naturalRows);
  const canFit = fit.cols < naturalCols || fit.rows < naturalRows;
  widthToggle.hidden = !canFit;
  if (!canFit) return;
  const wide = widthMode === "wide";
  widthToggle.textContent = wide ? "Reflow" : "Wide";
  widthToggle.classList.toggle("is-wide", wide);
  widthToggle.setAttribute(
    "aria-label",
    wide
      ? "Reflow the agent to this screen"
      : "Show the agent's original wide layout",
  );
}

function applyTerminalSize(cols: number, rows: number): void {
  if (!currentTerminalId || !terminal) return;
  if (terminal.cols === cols && terminal.rows === rows) {
    updateWidthToggle();
    return;
  }
  const id = currentTerminalId;
  closeStream();
  initTerminal(cols, rows);
  ignoreDetailSizeUntil = Date.now() + 1500;
  if (termInfo?.state === "live") connectStream(id);
  else void showFinalOutput(id);
  updateWidthToggle();
}

function switchWidthMode(): void {
  if (!currentTerminalId || !termInfo) return;
  const fit = fitTerminalSize(naturalCols, naturalRows);
  if (fit.cols >= naturalCols && fit.rows >= naturalRows) return;
  if (widthMode === "fit") {
    widthMode = "wide";
    applyTerminalSize(naturalCols, naturalRows);
  } else {
    widthMode = "fit";
    applyTerminalSize(fit.cols, fit.rows);
  }
}

function scheduleRefit(): void {
  if (currentView !== "terminal" || !currentTerminalId || !terminal) return;
  window.clearTimeout(refitTimer);
  refitTimer = window.setTimeout(() => {
    refitTimer = undefined;
    if (currentView !== "terminal" || !currentTerminalId || !terminal) return;
    const fit = fitTerminalSize(naturalCols, naturalRows);
    const canFit = fit.cols < naturalCols || fit.rows < naturalRows;
    if (widthMode === "wide") {
      updateWidthToggle();
      return;
    }
    if (!canFit) {
      widthMode = "wide";
      applyTerminalSize(naturalCols, naturalRows);
      return;
    }
    // Height-only changes (the phone keyboard) must not reflow the agent;
    // a width change (rotation) does.
    if (fit.cols !== terminal.cols) applyTerminalSize(fit.cols, fit.rows);
    else updateWidthToggle();
  }, 250);
}

async function openTerminal(id: string): Promise<void> {
  if (!booted) return;
  if (currentTerminalId === id && currentView === "terminal") return;

  if (currentTerminalId) closeTerminal();

  currentTerminalId = id;
  termInfo = null;
  showView("terminal");
  setRoute(`#/t/${encodeURIComponent(id)}`);
  termName.textContent = "Loading…";
  termMeta.textContent = id;
  setTermStatus("…", "idle");
  setTermEnabled(false);

  try {
    const data = await api<DetailResponse>(
      `/api/terminal?id=${encodeURIComponent(id)}`,
    );
    if (currentTerminalId !== id) return;
    termInfo = data.terminal;
    naturalCols = Math.max(20, data.terminal.cols);
    naturalRows = Math.max(5, data.terminal.rows);
    updateTerminalHeader(termInfo);
    await ensureTerminalFont();
    if (currentTerminalId !== id) return;
    const fit = fitTerminalSize(naturalCols, naturalRows);
    const useFit = fit.cols < naturalCols || fit.rows < naturalRows;
    widthMode = useFit ? "fit" : "wide";
    initTerminal(
      useFit ? fit.cols : naturalCols,
      useFit ? fit.rows : naturalRows,
    );
    connectStream(id);
    ignoreDetailSizeUntil = Date.now() + 1500;
    setTermEnabled(true);
    startTermDetail(id);
    updateWidthToggle();
  } catch (error) {
    if (error instanceof AuthError) return;
    showToast(error instanceof Error ? error.message : "Cannot load terminal");
    termName.textContent = "Cannot load terminal";
    setTermStatus("Error", "error");
  }
}

function closeTerminal(): void {
  currentTerminalId = null;
  termInfo = null;
  termRetries = 0;
  initialScrollDone = false;
  widthMode = "wide";
  naturalCols = 80;
  naturalRows = 24;
  widthToggle.hidden = true;
  window.clearTimeout(refitTimer);
  refitTimer = undefined;
  window.clearTimeout(initialScrollTimer);
  window.clearTimeout(initialScrollFallback);
  window.clearInterval(termDetailTimer);
  termDetailTimer = undefined;
  closeStream();
  scrollSubscription?.dispose();
  scrollSubscription = null;
  writeSubscription?.dispose();
  writeSubscription = null;
  stopTouchScroll();
  terminal?.dispose();
  terminal = null;
  terminalEl.replaceChildren();
  screenEl = null;
  scrollX = 0;
  invalidateTerminalMetrics();
  setTermEnabled(false);
  termInput.value = "";
  termInput.style.height = "auto";
  termName.textContent = "Terminal";
  termMeta.textContent = "";
  setTermStatus("…", "idle");
  jumpLatest.hidden = true;
}

function startTermDetail(id: string): void {
  window.clearInterval(termDetailTimer);
  termDetailTimer = window.setInterval(async () => {
    if (
      document.hidden ||
      currentView !== "terminal" ||
      currentTerminalId !== id
    ) {
      return;
    }
    try {
      const data = await api<DetailResponse>(
        `/api/terminal?id=${encodeURIComponent(id)}`,
      );
      if (currentTerminalId !== id) return;
      termInfo = data.terminal;
      updateTerminalHeader(data.terminal);
      if (
        widthMode === "wide" &&
        !touchScroll &&
        !touchFling &&
        !touchFlingX &&
        Date.now() >= ignoreDetailSizeUntil &&
        terminal &&
        data.terminal.state === "live" &&
        (data.terminal.cols !== terminal.cols || data.terminal.rows !== terminal.rows)
      ) {
        naturalCols = Math.max(20, data.terminal.cols);
        naturalRows = Math.max(5, data.terminal.rows);
        await ensureTerminalFont();
        if (currentTerminalId !== id) return;
        initTerminal(naturalCols, naturalRows);
        connectStream(id);
        updateWidthToggle();
      }
      if (data.terminal.state !== "live" && !stream) {
        window.clearInterval(termDetailTimer);
        termDetailTimer = undefined;
        setTermEnabled(false);
        await showFinalOutput(id);
      }
    } catch (error) {
      if (error instanceof AuthError) return;
    }
  }, 3000);
}

function updateTerminalHeader(info: TerminalInfo): void {
  termName.textContent = terminalTitle(info);
  termMeta.textContent = metaLine(info) || info.id;
  setTermStatus(statusLabel(info.status), info.status);
}

function setTermStatus(label: string, status: string): void {
  termStatus.textContent = label;
  termStatus.className = "status-pill";
  if (status) termStatus.classList.add(`status-${status}`);
}

function setTermEnabled(enabled: boolean): void {
  termInput.disabled = !enabled;
  termSend.disabled = !enabled;
  for (const button of keybar.querySelectorAll<HTMLButtonElement>("button")) {
    button.disabled = !enabled;
  }
}

function zoomStorageKey(id: string): string {
  return `herdr.zoom.v3.${encodeURIComponent(id)}`;
}

function readSavedZoom(id: string, cols: number, rows: number): number | null {
  const raw = localStorage.getItem(zoomStorageKey(id));
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as { z?: unknown; c?: unknown; r?: unknown };
    if (
      typeof data === "object" &&
      data !== null &&
      typeof data.z === "number" &&
      data.c === cols &&
      data.r === rows
    ) {
      return data.z;
    }
  } catch {}
  return null;
}

function currentFitZoom(): number {
  const screen = terminalEl.querySelector<HTMLElement>(".xterm-screen");
  const baseWidth =
    (screen ? parseFloat(screen.style.width) : 0) || (terminal?.cols ?? 80) * 5.4;
  return Math.max(0.25, Math.min(1.2, (termScroll.clientWidth - 20) / baseWidth));
}

function applyZoom(scale: number, persist = true): void {
  scrollPixels = 0;
  scrollX = 0;
  applyScreenTransform();
  invalidateTerminalMetrics();
  const maxBefore = Math.max(1, termScroll.scrollHeight - termScroll.clientHeight);
  const ratio = termScroll.scrollTop / maxBefore;
  zoom = Math.max(0.25, Math.min(2, scale));
  if (persist && currentTerminalId && terminal) {
    localStorage.setItem(
      zoomStorageKey(currentTerminalId),
      JSON.stringify({ z: zoom, c: terminal.cols, r: terminal.rows }),
    );
  }
  terminalEl.style.setProperty("zoom", String(zoom));
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const maxAfter = Math.max(0, termScroll.scrollHeight - termScroll.clientHeight);
      termScroll.scrollTop = ratio * maxAfter;
      updateJumpButton();
    });
  });
}

function terminalAtBottom(): boolean {
  if (!terminal) return true;
  const buffer = terminal.buffer.active;
  return buffer.viewportY >= buffer.baseY;
}

function outerAtBottom(): boolean {
  return (
    termScroll.scrollTop + termScroll.clientHeight >=
    termScroll.scrollHeight - 2
  );
}

function atLiveEdge(): boolean {
  return terminalAtBottom() && outerAtBottom();
}

function cursorVisible(): boolean {
  if (!terminal) return false;
  const buffer = terminal.buffer.active;
  const row = buffer.baseY + buffer.cursorY - buffer.viewportY;
  if (row < 0 || row >= terminal.rows) return false;
  const cell = scrollCellHeight();
  return (
    (row + 1) * cell > termScroll.scrollTop &&
    row * cell < termScroll.scrollTop + termScroll.clientHeight
  );
}

function updateJumpButton(): void {
  const hidden = cursorVisible();
  if (jumpLatest.hidden !== hidden) jumpLatest.hidden = hidden;
}

function scrollTerminalToBottom(): void {
  followOutput = true;
  cancelFling();
  scrollPixels = 0;
  applyScreenTransform();
  terminal?.scrollToBottom();
  requestAnimationFrame(() => {
    termScroll.scrollTop = termScroll.scrollHeight;
    followOutput = atLiveEdge();
    updateJumpButton();
  });
}

function scrollTerminalToCursor(): void {
  if (!terminal) return;
  followOutput = true;
  cancelFling();
  scrollPixels = 0;
  applyScreenTransform();
  terminal.scrollToBottom();
  const cell = scrollCellHeight();
  const max = Math.max(0, termScroll.scrollHeight - termScroll.clientHeight);
  const target =
    (terminal.buffer.active.cursorY + 1) * cell -
    termScroll.clientHeight +
    cell;
  termScroll.scrollTop = Math.max(0, Math.min(max, target));
  followOutput = atLiveEdge();
  updateJumpButton();
}

function scrollCellHeight(): number {
  if (cellHeightCache > 0) return cellHeightCache;
  const rows = Math.max(1, terminal?.rows ?? 24);
  cellHeightCache =
    screenEl && screenEl.offsetHeight > 0
      ? screenEl.getBoundingClientRect().height / rows
      : 16;
  return cellHeightCache;
}

let outerScrollMax = -1;
let horizontalScrollMax = -1;

function maxOuterScroll(): number {
  if (outerScrollMax < 0) {
    outerScrollMax = Math.max(
      0,
      termScroll.scrollHeight - termScroll.clientHeight,
    );
  }
  return outerScrollMax;
}

function invalidateTerminalMetrics(): void {
  cellHeightCache = 0;
  outerScrollMax = -1;
  horizontalScrollMax = -1;
}

function maxHorizontalScroll(): number {
  if (horizontalScrollMax < 0) {
    horizontalScrollMax = Math.max(
      0,
      (screenEl ? screenEl.getBoundingClientRect().width : 0) -
        termScroll.clientWidth,
    );
  }
  return horizontalScrollMax;
}

function applyScreenTransform(): void {
  if (!screenEl) return;
  let y = 0;
  if (scrollPixels !== 0) {
    const cell = scrollCellHeight();
    y = Math.max(-cell, Math.min(cell, scrollPixels));
  }
  scrollX = Math.max(0, Math.min(maxHorizontalScroll(), scrollX));
  const transform = `translate3d(${(-scrollX).toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
  if (screenEl.style.transform !== transform) {
    screenEl.style.transform = transform;
  }
}

function scrollTerminalBy(moved: number): void {
  if (!terminal || moved === 0) return;
  const cell = scrollCellHeight();
  const buffer = terminal.buffer.active;
  scrollPixels += moved;

  if (scrollPixels > 0) {
    // Finger down: reveal older lines. Pan the tall screen first, then offset
    // the rendered rows by the fractional line, then step the scrollback.
    const pan = Math.min(scrollPixels, termScroll.scrollTop);
    if (pan > 0) {
      termScroll.scrollTop -= pan;
      scrollPixels -= pan;
    }
    if (scrollPixels >= cell && buffer.viewportY > 0) {
      const beforeY = buffer.viewportY;
      terminal.scrollLines(-Math.floor(scrollPixels / cell));
      scrollPixels -= (beforeY - buffer.viewportY) * cell;
    }
    if (buffer.viewportY === 0 && termScroll.scrollTop === 0) {
      scrollPixels = 0;
    }
    applyScreenTransform();
    return;
  }

  // Finger up: walk xterm back down to the live screen, then pan the rest.
  const available = Math.max(0, buffer.baseY - buffer.viewportY);
  if (available > 0 && -scrollPixels >= cell) {
    const beforeY = buffer.viewportY;
    terminal.scrollLines(Math.floor(-scrollPixels / cell));
    scrollPixels += (buffer.viewportY - beforeY) * cell;
  }
  if (buffer.viewportY >= buffer.baseY) {
    const max = maxOuterScroll();
    if (termScroll.scrollTop < max) {
      const pan = Math.min(-scrollPixels, max - termScroll.scrollTop);
      if (pan > 0) {
        termScroll.scrollTop += pan;
        scrollPixels += pan;
      }
    }
    if (termScroll.scrollTop >= max) scrollPixels = 0;
  }
  applyScreenTransform();
}

function cancelFling(): void {
  if (touchFling) {
    cancelAnimationFrame(touchFling);
    touchFling = 0;
  }
  if (touchFlingX) {
    cancelAnimationFrame(touchFlingX);
    touchFlingX = 0;
  }
}

function stopTouchScroll(): void {
  touchScroll = null;
  scrollPixels = 0;
  applyScreenTransform();
  cancelFling();
}

function flingTerminal(velocity: number): void {
  if (!terminal || Math.abs(velocity) < 0.05) return;
  let speed = velocity;
  const step = (): void => {
    touchFling = 0;
    if (!terminal || Math.abs(speed) < 0.02) return;
    scrollTerminalBy(speed * 16);
    speed *= 0.94;
    touchFling = requestAnimationFrame(step);
  };
  touchFling = requestAnimationFrame(step);
}

function flingHorizontal(velocity: number): void {
  if (!terminal || Math.abs(velocity) < 0.05) return;
  let speed = velocity;
  const step = (): void => {
    touchFlingX = 0;
    if (!terminal || Math.abs(speed) < 0.02) return;
    const max = maxHorizontalScroll();
    const next = Math.max(0, Math.min(max, scrollX - speed * 16));
    const applied = next - scrollX;
    scrollX = next;
    applyScreenTransform();
    if (Math.abs(applied) < 0.5) return;
    speed *= 0.94;
    touchFlingX = requestAnimationFrame(step);
  };
  touchFlingX = requestAnimationFrame(step);
}

function onTouchStart(event: TouchEvent): void {
  cancelFling();
  touchScroll = null;
  const target = event.target;
  if (!terminal || event.touches.length !== 1) return;
  if (
    target instanceof Element &&
    target.closest(".xterm-scrollable-element > .scrollbar")
  ) {
    stopTouchScroll();
    return;
  }
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return;
  const touch = event.touches[0];
  touchScroll = {
    startX: touch.clientX,
    startY: touch.clientY,
    lastX: touch.clientX,
    lastY: touch.clientY,
    lastAt: event.timeStamp,
    velocity: 0,
    velocityX: 0,
    axis: null,
  };
  // Do not let streaming output scroll the buffer under the finger.
  followOutput = false;
}

function onTouchMove(event: TouchEvent): void {
  if (!terminal || !touchScroll) return;
  if (event.touches.length !== 1) {
    touchScroll = null;
    return;
  }
  const scroll = touchScroll;
  const touch = event.touches[0];
  const totalX = touch.clientX - scroll.startX;
  const totalY = touch.clientY - scroll.startY;

  if (!scroll.axis) {
    // iOS decides on a native scroll/zoom as soon as the finger moves; stop it
    // on the first move so the rest of the gesture stays ours and cancelable.
    if (event.cancelable) event.preventDefault();
    if (Math.abs(totalY) < 6 && Math.abs(totalX) < 6) return;
    scroll.axis = Math.abs(totalY) >= Math.abs(totalX) ? "y" : "x";
  } else if (event.cancelable) {
    event.preventDefault();
  }

  const elapsed = Math.max(1, event.timeStamp - scroll.lastAt);
  scroll.lastAt = event.timeStamp;
  if (scroll.axis === "y") {
    const moved = touch.clientY - scroll.lastY;
    scroll.velocity = scroll.velocity * 0.6 + (moved / elapsed) * 0.4;
    scroll.lastY = touch.clientY;
    scrollTerminalBy(moved);
    return;
  }
  const moved = touch.clientX - scroll.lastX;
  scroll.velocityX = scroll.velocityX * 0.6 + (moved / elapsed) * 0.4;
  scroll.lastX = touch.clientX;
  scrollX = Math.max(
    0,
    Math.min(maxHorizontalScroll(), scrollX - moved),
  );
  applyScreenTransform();
}

function onTouchEnd(event: TouchEvent): void {
  followOutput = atLiveEdge();
  updateJumpButton();
  if (!touchScroll) return;
  const { axis, velocity, velocityX, lastAt } = touchScroll;
  touchScroll = null;
  if (!axis || event.timeStamp - lastAt >= 80) return;
  if (axis === "y" && Math.abs(velocity) >= 0.05) {
    flingTerminal(velocity);
  } else if (axis === "x" && Math.abs(velocityX) >= 0.05) {
    flingHorizontal(velocityX);
  }
}

function initialScroll(): boolean {
  if (!terminal) return false;
  const buffer = terminal.buffer.active;
  const base = buffer.baseY;
  let first = -1;
  let last = -1;
  for (let index = 0; index < terminal.rows; index++) {
    const line = buffer.getLine(base + index);
    if (line && line.translateToString(true).trim()) {
      if (first < 0) first = index;
      last = index;
    }
  }
  if (first < 0) {
    scrollTerminalToBottom();
    return false;
  }
  if (last < terminal.rows * 0.5) {
    scrollPixels = 0;
    applyScreenTransform();
    termScroll.scrollTop = first * scrollCellHeight();
    followOutput = atLiveEdge();
    updateJumpButton();
  } else {
    scrollTerminalToBottom();
  }
  return true;
}

function scheduleInitialScroll(): void {
  window.clearTimeout(initialScrollTimer);
  initialScrollTimer = window.setTimeout(() => {
    if (!initialScrollDone && initialScroll()) {
      initialScrollDone = true;
      window.clearTimeout(initialScrollFallback);
    }
  }, 300);
}

let fontReady: Promise<void> | null = null;

function ensureTerminalFont(): Promise<void> {
  if (!fontReady) {
    fontReady = document.fonts
      ? document.fonts
          .load('13px "Herdr Mono"')
          .then(() => undefined)
          .catch(() => {})
      : Promise.resolve();
  }
  return fontReady;
}

function initTerminal(cols: number, rows: number): void {
  scrollSubscription?.dispose();
  scrollSubscription = null;
  writeSubscription?.dispose();
  writeSubscription = null;
  stopTouchScroll();
  terminal?.dispose();
  terminalEl.replaceChildren();
  screenEl = null;
  invalidateTerminalMetrics();
  followOutput = true;
  initialScrollDone = false;
  window.clearTimeout(initialScrollTimer);
  window.clearTimeout(initialScrollFallback);

  const saved = currentTerminalId
    ? readSavedZoom(currentTerminalId, cols, rows)
    : null;
  zoom = saved ?? 1;

  terminal = new Terminal({
    cols: Math.max(20, cols),
    rows: Math.max(5, rows),
    fontSize: TERM_FONT_SIZE,
    fontFamily: TERM_FONT_FAMILY,
    lineHeight: TERM_LINE_HEIGHT,
    letterSpacing: 0,
    cursorBlink: false,
    cursorStyle: "bar",
    cursorWidth: 1,
    disableStdin: true,
    scrollback: 5000,
    linkHandler: {
      activate: () => {},
      allowNonHttpProtocols: false,
    },
    theme: THEME,
  });

  terminal.open(terminalEl);
  screenEl = terminalEl.querySelector<HTMLElement>(".xterm-screen");
  invalidateTerminalMetrics();
  scrollPixels = 0;
  scrollX = 0;
  applyScreenTransform();
  scrollSubscription = terminal.onScroll(() => {
    followOutput = atLiveEdge();
    updateJumpButton();
  });
  writeSubscription = terminal.onWriteParsed(() => updateJumpButton());
  // Native long-press selection, not xterm's mouse-only selection.
  terminalEl.addEventListener(
    "mousedown",
    (event) => event.stopPropagation(),
    true,
  );
  const textarea = terminalEl.querySelector<HTMLTextAreaElement>(
    ".xterm-helper-textarea",
  );
  if (textarea) {
    textarea.readOnly = true;
    textarea.inputMode = "none";
    textarea.tabIndex = -1;
  }
  applyZoom(zoom, false);
  window.clearTimeout(initialScrollFallback);
  initialScrollFallback = window.setTimeout(() => {
    if (!initialScrollDone) {
      initialScrollDone = true;
      if (!initialScroll()) scrollTerminalToBottom();
    }
  }, 3000);
}

function closeStream(): void {
  if (!stream) return;
  stream.onopen = null;
  stream.onmessage = null;
  stream.onerror = null;
  try {
    stream.close();
  } catch {}
  stream = null;
}

function connectStream(id: string): void {
  closeStream();
  const cols = terminal?.cols ?? 80;
  const rows = terminal?.rows ?? 24;
  const source = new EventSource(
    `/api/stream?id=${encodeURIComponent(id)}&cols=${cols}&rows=${rows}`,
  );
  stream = source;
  let ended = false;

  source.onopen = () => {
    termRetries = 0;
    setTermStatus(statusLabel(termInfo?.status ?? ""), termInfo?.status ?? "");
  };

  source.onmessage = (event) => {
    let message: unknown;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    if (
      "type" in message &&
      message.type === "data" &&
      "data" in message &&
      typeof message.data === "string"
    ) {
      const binary = atob(message.data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
      }
      if (!initialScrollDone) {
        terminal?.write(bytes);
        scheduleInitialScroll();
      } else {
        terminal?.write(bytes, () => {
          if (followOutput) scrollTerminalToBottom();
        });
      }
      return;
    }

    if ("type" in message && message.type === "end") {
      ended = true;
      source.close();
      if (stream === source) stream = null;
      if (currentTerminalId === id) void handleStreamClosed(id);
    }
  };

  source.onerror = () => {
    if (ended || currentTerminalId !== id) return;
    // Network failures reconnect by themselves. A non-200 (proxy 502,
    // revoked session) closes EventSource for good; recover explicitly.
    if (source.readyState === EventSource.CLOSED) {
      if (stream === source) stream = null;
      void handleStreamClosed(id);
      return;
    }
    setTermStatus("Reconnecting", "working");
  };
}

async function handleStreamClosed(id: string): Promise<void> {
  termRetries += 1;
  const delay = Math.min(5000, 700 * termRetries);
  window.setTimeout(async () => {
    if (currentTerminalId !== id) return;
    try {
      const data = await api<DetailResponse>(
        `/api/terminal?id=${encodeURIComponent(id)}`,
      );
      if (currentTerminalId !== id) return;
      termInfo = data.terminal;
      updateTerminalHeader(data.terminal);
      if (data.terminal.state !== "live") {
        window.clearInterval(termDetailTimer);
        termDetailTimer = undefined;
        setTermEnabled(false);
        await showFinalOutput(id);
        return;
      }
    } catch {}
    if (currentTerminalId === id) connectStream(id);
  }, delay);
}

async function showFinalOutput(id: string): Promise<void> {
  try {
    const data = await api<ReadResponse>(
      `/api/output?id=${encodeURIComponent(id)}&lines=500`,
    );
    if (currentTerminalId !== id) return;
    const text = data.text.replace(/\r/g, "").trim() || "(no output retained)";
    setTermEnabled(false);
    terminal?.reset();
    terminal?.write(text.replace(/\n/g, "\r\n"), () => {
      if (followOutput) scrollTerminalToBottom();
    });
  } catch {}
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let installPrompt: BeforeInstallPromptEvent | null = null;

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function updateInstallUI(): void {
  const installable = Boolean(installPrompt) && !isStandalone();
  installBtn.hidden = !installable;
  installBanner.hidden = !installable;
  sheetInstall.hidden = !installable;
  sheetInstallHelp.hidden = installable || isStandalone();
}

async function promptInstall(): Promise<void> {
  if (!installPrompt) {
    closeSettings();
    showToast(
      window.isSecureContext
        ? "Use Add to Home Screen in your browser menu."
        : "Install needs HTTPS (or localhost).",
      4000,
    );
    return;
  }
  const prompt = installPrompt;
  installPrompt = null;
  await prompt.prompt();
  const choice = await prompt.userChoice;
  updateInstallUI();
  if (choice.outcome === "accepted") showToast("Installing…", 1600);
}

function registerSW(): void {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  // A new worker claims the page after an update; reload once so the phone
  // actually runs the new app.js instead of the previous one.
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) window.location.reload();
  });
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function webVersion(): string {
  const script = document.querySelector<HTMLScriptElement>(
    'script[src*="/app.js"]',
  );
  return script?.src.match(/[?&]v=([^&]+)/)?.[1] ?? "";
}

async function loadHealth(): Promise<void> {
  try {
    const data = await api<{ ok: boolean; hc: string }>("/api/health");
    hcVersion = data.hc || "";
    const web = webVersion();
    settingsVersion.textContent = [
      hcVersion ? `hc ${hcVersion}` : "",
      web ? `web v${web}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  } catch {}
}

function openSettings(): void {
  settingsEl.hidden = false;
  updateInstallUI();
}

function closeSettings(): void {
  settingsEl.hidden = true;
}

function wireKeybar(element: HTMLElement): void {
  element.addEventListener("click", (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const button = event.target.closest<HTMLButtonElement>(
      "[data-key], [data-keys]",
    );
    if (!button) return;
    const id = currentTerminalId;
    if (!id) return;
    const keys = button.dataset.keys
      ? button.dataset.keys.split(",")
      : button.dataset.key
        ? [button.dataset.key]
        : [];
    if (keys.length) void sendKeys(id, keys);
  });
}

function wireComposer(
  form: HTMLFormElement,
  input: HTMLTextAreaElement,
): void {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitComposer(form, input);
  });
  input.addEventListener("input", () => autoGrow(input));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
}

function wireEvents(): void {
  loginForm.addEventListener("submit", (event) => {
    void submitLogin(event);
  });

  settingsBtn.addEventListener("click", openSettings);
  settingsBackdrop.addEventListener("click", closeSettings);
  settingsClose.addEventListener("click", closeSettings);
  logoutBtn.addEventListener("click", () => {
    void logout();
  });

  installBtn.addEventListener("click", () => {
    void promptInstall();
  });
  installBanner.addEventListener("click", () => {
    void promptInstall();
  });
  sheetInstall.addEventListener("click", () => {
    void promptInstall();
  });
  sheetInstallHelp.addEventListener("click", () => {
    closeSettings();
    showToast("Open this address with HTTPS, then add it to your home screen.", 5000);
  });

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

  wireComposer(termCompose, termInput);
  wireKeybar(keybar);

  termScroll.addEventListener(
    "scroll",
    () => {
      followOutput = atLiveEdge();
      updateJumpButton();
    },
    { passive: true },
  );

  // xterm only scrolls its buffer for wheel events; a phone swipe has to drive
  // the scrollback itself.
  // Native horizontal scrolling is clipped; keep trackpads working.
  termScroll.addEventListener(
    "wheel",
    (event) => {
      if (!terminal || event.deltaX === 0) return;
      const max = maxHorizontalScroll();
      if (max <= 0) return;
      event.preventDefault();
      scrollX = Math.max(0, Math.min(max, scrollX + event.deltaX));
      applyScreenTransform();
    },
    { passive: false },
  );

  termScroll.addEventListener("touchstart", onTouchStart, { passive: true });
  termScroll.addEventListener("touchmove", onTouchMove, { passive: false });
  termScroll.addEventListener("touchend", onTouchEnd, { passive: true });
  termScroll.addEventListener(
    "touchcancel",
    () => {
      stopTouchScroll();
      followOutput = atLiveEdge();
      updateJumpButton();
    },
    { passive: true },
  );

  jumpLatest.addEventListener("click", () => scrollTerminalToCursor());

  terminalEl.addEventListener("click", (event) => {
    if (!currentTerminalId) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.closest(".xterm-screen")) {
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    termInput.focus();
  });

  termBack.addEventListener("click", () => {
    showInbox();
  });

  zoomOut.addEventListener("click", () => applyZoom(zoom - 0.15));
  zoomIn.addEventListener("click", () => applyZoom(zoom + 0.15));
  zoomFit.addEventListener("click", () => {
    if (terminal) applyZoom(currentFitZoom());
  });
  widthToggle.addEventListener("click", switchWidthMode);

  window.addEventListener("hashchange", route);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !booted) return;
    if (currentView === "inbox") {
      void loadInbox();
    }
  });

  window.addEventListener("offline", () => setConnection(false));
  window.addEventListener("online", () => {
    if (currentView === "inbox") void loadInbox();
    else setConnection(true);
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as BeforeInstallPromptEvent;
    updateInstallUI();
  });

  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    updateInstallUI();
    showToast("Installed", 1600);
  });

  window.addEventListener("resize", () => {
    if (currentView === "terminal") {
      invalidateTerminalMetrics();
      applyScreenTransform();
      updateJumpButton();
      scheduleRefit();
    }
  });
}

async function boot(): Promise<void> {
  loadStored();
  registerSW();
  wireEvents();
  updateInstallUI();
  void loadHealth();

  const ok = await loadInbox(true);
  if (!ok) return;

  booted = true;
  hideLogin();
  route();
}

void boot();



