import { Terminal } from "@xterm/xterm";
import { ImageAddon } from "@xterm/addon-image";
import { api, apiUpload, AuthError } from "./api";
import { byId, showToast } from "./dom";
import { metaLine, statusLabel, terminalTitle } from "./format";
import type { DetailResponse, ReadResponse, TerminalInfo } from "./types";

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
const termAttach = byId<HTMLButtonElement>("term-attach");
const termFile = byId<HTMLInputElement>("term-file");
const zoomOut = byId<HTMLButtonElement>("zoom-out");
const zoomFit = byId<HTMLButtonElement>("zoom-fit");
const zoomIn = byId<HTMLButtonElement>("zoom-in");
const widthToggle = byId<HTMLButtonElement>("width-toggle");
const jumpLatest = byId<HTMLButtonElement>("jump-latest");
const keyNew = byId<HTMLButtonElement>("key-new");
const termHistory = byId<HTMLElement>("term-history");
const termVScroll = byId<HTMLElement>("term-vscroll");

export interface TerminalHost {
  enterTerminal(id: string): void;
  showInbox(): void;
  isBooted(): boolean;
}

let terminalHost: TerminalHost = {
  enterTerminal: () => {},
  showInbox: () => {},
  isBooted: () => true,
};

let currentTerminalId: string | null = null;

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

const PUT_MAX_BYTES = 20 * 1024 * 1024;

function insertComposerText(input: HTMLTextAreaElement, text: string): void {
  const sep = input.value && !/\s$/.test(input.value) ? " " : "";
  input.value = (input.value + sep + text).slice(0, 8192);
  autoGrow(input);
}

async function uploadOne(id: string, file: File): Promise<string | null> {
  if (file.size > PUT_MAX_BYTES) {
    showToast(`${file.name || "file"}: over 20 MiB`, 4000);
    return null;
  }
  const form = new FormData();
  form.set("id", id);
  form.set("file", file, file.name);
  try {
    const res = await apiUpload<{ ok: true; path: string }>("/api/put", form);
    showToast("Attached", 1200);
    return res.path;
  } catch (error) {
    if (!(error instanceof AuthError)) {
      showToast(
        error instanceof Error ? error.message : "Upload failed",
        4000,
      );
    }
    return null;
  }
}

// Upload picks, then paste the landed path into the composer so the user
// can add a caption and send it in one message the agent can act on.
async function uploadFiles(
  files: FileList,
  input: HTMLTextAreaElement,
): Promise<void> {
  const id = currentTerminalId;
  if (!id || !files.length) return;
  termAttach.disabled = true;
  termAttach.setAttribute("aria-busy", "true");
  try {
    for (const file of [...files]) {
      const path = await uploadOne(id, file);
      if (path) insertComposerText(input, path);
    }
  } finally {
    termAttach.disabled = false;
    termAttach.setAttribute("aria-busy", "false");
    if (!document.hidden) input.focus();
  }
}

let terminal: Terminal | null = null;
let imageAddon: ImageAddon | null = null;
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
let screenEl: HTMLElement | null = null;
let cellHeightCache = 0;

// Everything the agent printed, kept in a real DOM list above the live
// terminal. This is what scrolls with the browser's own touch physics.
const transcript: string[] = [];
const TRANSCRIPT_MAX = 4000;
const HISTORY_CHUNK_LINES = 80;
let transcriptCaptured = 0;
let transcriptScreen: string[] = [];
let transcriptTimer: number | undefined;
let pendingHistoryLines: string[] = [];
let historyFlushTimer: number | undefined;
let historyChunk: HTMLElement | null = null;
let historyChunkLines = 0;
let lastUserScrollAt = 0;
let touchActive = false;
// Normal buffers scroll the history DOM natively. Full-screen apps have no
// scrollback of their own, so the live screen is pinned and a virtual scroll
// runway forwards native scroll deltas to the app as wheel reports.
let scrollMode: "history" | "app" = "history";
let appScrollLastTop = 0;
let appScrollAccum = 0;
let appScrollRaf = 0;
let appScrollSuppress = false;

// Opened with ?diag: live state, so a phone that refuses to scroll can say why
// instead of being guessed at.
const diagEl = byId<HTMLElement>("diag");
const diagOn = new URLSearchParams(window.location.search).has("diag");
if (diagOn) diagEl.hidden = false;

function updateDiag(): void {
  if (!diagOn) return;
  const buffer = terminal?.buffer.active;
  diagEl.textContent = [
    `scroll ${Math.round(termScroll.scrollTop)}/${Math.max(0, Math.round(termScroll.scrollHeight - termScroll.clientHeight))} follow ${followOutput}`,
    `history ${transcript.length} pending ${pendingHistoryLines.length} dom ${termHistory.childElementCount}`,
    `vY ${buffer?.viewportY ?? "-"}/${buffer?.baseY ?? "-"} cell ${cellHeightCache.toFixed(1)}`,
    `buf ${buffer?.type ?? "-"} lines ${buffer?.length ?? "-"} baseY ${buffer?.baseY ?? "-"}`,
    `zoom ${zoom.toFixed(2)} mode ${scrollMode} app sup ${appScrollSuppress} ${appScrollLastTop}/${appScrollAccum} outer ${termScroll.clientHeight} client`,
    navigator.userAgent,
  ].join("\n");
}

type WidthMode = "fit" | "wide";
let widthMode: WidthMode = "wide";
let naturalCols = 80;
let naturalRows = 24;
let cellMetricsCache: { width: number; height: number } | null = null;
let refitTimer: number | undefined;
// Ignore the detail echo across the detach/reattach gap after a resize.
let ignoreDetailSizeUntil = 0;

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
    Math.floor((termScroll.clientWidth - 2) / cell.width),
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
  if (terminalView.hidden || !currentTerminalId || !terminal) return;
  window.clearTimeout(refitTimer);
  refitTimer = window.setTimeout(() => {
    refitTimer = undefined;
    if (terminalView.hidden || !currentTerminalId || !terminal) return;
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
  if (!terminalHost.isBooted()) return;
  if (currentTerminalId === id && !terminalView.hidden) return;

  if (currentTerminalId) closeTerminal();

  currentTerminalId = id;
  termInfo = null;
  terminalHost.enterTerminal(id);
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
  transcript.length = 0;
  transcriptCaptured = 0;
  transcriptScreen = [];
  pendingHistoryLines = [];
  historyChunk = null;
  historyChunkLines = 0;
  termHistory.replaceChildren();
  window.clearTimeout(transcriptTimer);
  transcriptTimer = undefined;
  window.clearTimeout(historyFlushTimer);
  historyFlushTimer = undefined;
  if (appScrollRaf) {
    cancelAnimationFrame(appScrollRaf);
    appScrollRaf = 0;
  }
  appScrollAccum = 0;
  scrollMode = "history";
  appScrollSuppress = false;
  termScroll.classList.remove("app-scroll");
  termVScroll.hidden = true;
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
  imageAddon = null;
  terminal?.dispose();
  terminal = null;
  terminalEl.replaceChildren();
  screenEl = null;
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
      terminalView.hidden ||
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

function activeMouseEncoding(): string {
  const core = (
    terminal as unknown as {
      _core?: {
        coreMouseService?: { activeEncoding?: string };
        mouseStateService?: { activeEncoding?: string };
        _inputHandler?: {
          _mouseStateService?: { activeEncoding?: string };
        };
      };
    }
  )._core;
  // xterm 6.1 renamed the internal mouse service; accept both shapes.
  return (
    core?.mouseStateService?.activeEncoding ??
    core?.coreMouseService?.activeEncoding ??
    core?._inputHandler?._mouseStateService?.activeEncoding ??
    "DEFAULT"
  );
}

function wheelReport(up: boolean, x: number, y: number): string {
  if (!terminal || !screenEl) return "";
  const rect = screenEl.getBoundingClientRect();
  const cellW = rect.width / Math.max(1, terminal.cols);
  const cellH = rect.height / Math.max(1, terminal.rows);
  let col = Math.floor((x - rect.left) / cellW);
  let row = Math.floor((y - rect.top) / cellH);
  col = Math.max(0, Math.min(terminal.cols - 1, col));
  row = Math.max(0, Math.min(terminal.rows - 1, row));
  const button = up ? 64 : 65;
  const encoding = activeMouseEncoding();
  if (encoding === "SGR") {
    return `\x1b[<${button};${col + 1};${row + 1}M`;
  }
  if (encoding === "SGR_PIXELS") {
    const px = Math.max(0, Math.round(x - rect.left));
    const py = Math.max(0, Math.round(y - rect.top));
    return `\x1b[<${button};${px};${py}M`;
  }
  if (col > 222 || row > 222) {
    return `\x1b[<${button};${col + 1};${row + 1}M`;
  }
  return `\x1b[M${String.fromCharCode(32 + button, 33 + col, 33 + row)}`;
}

function mouseClickReport(x: number, y: number): string {
  if (!terminal || !screenEl) return "";
  const rect = screenEl.getBoundingClientRect();
  const cellW = rect.width / Math.max(1, terminal.cols);
  const cellH = rect.height / Math.max(1, terminal.rows);
  const col = Math.max(
    0,
    Math.min(terminal.cols - 1, Math.floor((x - rect.left) / cellW)),
  );
  const row = Math.max(
    0,
    Math.min(terminal.rows - 1, Math.floor((y - rect.top) / cellH)),
  );
  const encoding = activeMouseEncoding();
  if (encoding === "SGR") {
    return `\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`;
  }
  if (encoding === "SGR_PIXELS") {
    const px = Math.max(0, Math.round(x - rect.left));
    const py = Math.max(0, Math.round(y - rect.top));
    return `\x1b[<0;${px};${py}M\x1b[<0;${px};${py}m`;
  }
  if (col > 222 || row > 222) {
    return `\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`;
  }
  const tail = `${String.fromCharCode(33 + col, 33 + row)}`;
  return `\x1b[M${String.fromCharCode(32)}${tail}\x1b[M${String.fromCharCode(35)}${tail}`;
}

function sendRawInput(data: string): void {
  const id = currentTerminalId;
  if (!id || !data) return;
  void api("/api/input", {
    method: "POST",
    body: JSON.stringify({ id, data: btoa(data) }),
  }).catch(() => {});
}

function appScrollCenter(): { x: number; y: number } {
  const rect = termScroll.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

function sendAppScrollBatch(lines: number, x: number, y: number): void {
  if (!terminal || lines === 0) return;
  const up = lines > 0;
  const count = Math.min(12, Math.abs(lines));
  let data: string;
  if (terminal.modes.mouseTrackingMode !== "none") {
    const report = wheelReport(up, x, y);
    const opposite = wheelReport(!up, x, y);
    if (!report || !opposite) return;
    // Lead with one opposite report: the direction change resets pi-tui's
    // wheel accelerator, and the rest arrive in the same pty write (<5ms
    // apart) so every report scrolls exactly one line.
    data = opposite + report.repeat(count + 1);
  } else {
    const prefix = terminal.modes.applicationCursorKeysMode ? "O" : "[";
    data = `\x1b${prefix}${up ? "A" : "B"}`.repeat(count);
  }
  sendRawInput(data);
}

// Coalesce native scroll deltas to one batch per frame. Several reports in
// one pty write land under pi-tui's burst threshold, so each report scrolls
// exactly one line instead of accelerating.
function flushAppScroll(): void {
  appScrollRaf = 0;
  if (scrollMode !== "app" || !terminal) {
    appScrollAccum = 0;
    return;
  }
  const cell = Math.max(4, scrollCellHeight());
  const lines = Math.trunc(appScrollAccum / cell);
  if (lines === 0) return;
  appScrollAccum -= lines * cell;
  const at = appScrollCenter();
  sendAppScrollBatch(lines, at.x, at.y);
  if (Math.abs(appScrollAccum) >= cell) {
    appScrollRaf = requestAnimationFrame(flushAppScroll);
  }
}

function queueAppScroll(moved: number): void {
  if (moved === 0) return;
  if (appScrollAccum !== 0 && Math.sign(appScrollAccum) !== Math.sign(moved)) {
    appScrollAccum = 0;
  }
  appScrollAccum += moved;
  const cap = Math.max(80, scrollCellHeight() * 20);
  appScrollAccum = Math.max(-cap, Math.min(cap, appScrollAccum));
  if (!appScrollRaf) appScrollRaf = requestAnimationFrame(flushAppScroll);
}

function updateScrollMode(force = false): void {
  const alt = terminal?.buffer.active.type === "alternate";
  const next: "history" | "app" = alt ? "app" : "history";
  if (!force && next === scrollMode) return;
  scrollMode = next;
  const app = next === "app";
  termScroll.classList.toggle("app-scroll", app);
  termVScroll.hidden = !app;
  if (appScrollRaf) {
    cancelAnimationFrame(appScrollRaf);
    appScrollRaf = 0;
  }
  appScrollAccum = 0;
  if (app) {
    const max = Math.max(0, termScroll.scrollHeight - termScroll.clientHeight);
    const target = Math.floor(max / 2);
    appScrollSuppress = true;
    appScrollLastTop = target;
    termScroll.scrollTop = target;
    requestAnimationFrame(() => {
      appScrollLastTop = termScroll.scrollTop;
      appScrollSuppress = false;
    });
  } else {
    termScroll.scrollTop = termScroll.scrollHeight;
    appScrollLastTop = termScroll.scrollTop;
    appScrollSuppress = false;
  }
  followOutput = true;
  touchActive = false;
  updateJumpButton();
  updateDiag();
}

function handleAppWheel(event: WheelEvent): void {
  if (!terminal) return;
  const unit =
    event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? scrollCellHeight()
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? termScroll.clientHeight
        : 1;
  const moved = -event.deltaY * unit;
  if (moved === 0) return;
  const cell = Math.max(4, scrollCellHeight());
  const lines = Math.max(1, Math.min(3, Math.round(Math.abs(moved) / cell)));
  sendAppScrollBatch(moved > 0 ? lines : -lines, event.clientX, event.clientY);
}

// In fit mode the column count is floored, which can leave a few pixels of
// dead space on the right on narrow phones. Stretching the screen by that tiny
// remainder makes the full-screen app's own scrollbar sit at the screen edge.
function fillTerminalWidth(): void {
  if (!screenEl) return;
  screenEl.style.transform = "";
  if (zoom !== 1 || widthMode !== "fit") return;
  const rect = screenEl.getBoundingClientRect();
  if (rect.width <= 0) return;
  const target = termScroll.clientWidth;
  if (target <= 0) return;
  const scale = target / rect.width;
  if (scale > 1 && scale <= 1.08) {
    screenEl.style.transform = `scaleX(${scale.toFixed(4)})`;
  }
}

function applyZoom(scale: number, persist = true): void {
  const fromBottom =
    termScroll.scrollHeight - termScroll.scrollTop - termScroll.clientHeight;
  zoom = Math.max(0.25, Math.min(2, scale));
  if (persist && currentTerminalId && terminal) {
    localStorage.setItem(
      zoomStorageKey(currentTerminalId),
      JSON.stringify({ z: zoom, c: terminal.cols, r: terminal.rows }),
    );
  }
  invalidateTerminalMetrics();
  terminalEl.style.setProperty("zoom", String(zoom));
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (scrollMode === "history") {
        if (fromBottom <= 4 || followOutput) {
          termScroll.scrollTop = termScroll.scrollHeight;
        } else {
          termScroll.scrollTop = Math.max(
            0,
            termScroll.scrollHeight - termScroll.clientHeight - fromBottom,
          );
        }
      }
      fillTerminalWidth();
      updateJumpButton();
      updateDiag();
    });
  });
}

function scrollAtBottom(tolerance = 4): boolean {
  return (
    termScroll.scrollTop + termScroll.clientHeight >=
    termScroll.scrollHeight - tolerance
  );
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

function invalidateTerminalMetrics(): void {
  cellHeightCache = 0;
}

function updateJumpButton(): void {
  const hidden = scrollMode === "app" ? true : scrollAtBottom();
  if (jumpLatest.hidden !== hidden) jumpLatest.hidden = hidden;
}

function scrollTerminalToBottom(): void {
  followOutput = true;
  terminal?.scrollToBottom();
  if (scrollMode !== "app") {
    termScroll.scrollTop = termScroll.scrollHeight;
  }
  updateJumpButton();
  updateDiag();
}

function scrollTerminalToCursor(): void {
  scrollTerminalToBottom();
}

function initialScroll(): boolean {
  if (!terminal) return false;
  scrollTerminalToBottom();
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
  imageAddon = null;
  terminal?.dispose();
  terminalEl.replaceChildren();
  screenEl = null;
  transcriptScreen = [];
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
  // Render sixel and iTerm2 inline images (imgcat) that agents emit.
  imageAddon = new ImageAddon();
  terminal.loadAddon(imageAddon);
  screenEl = terminalEl.querySelector<HTMLElement>(".xterm-screen");
  invalidateTerminalMetrics();
  scrollSubscription = terminal.onScroll(() => {
    updateDiag();
  });
  writeSubscription = terminal.onWriteParsed(() => {
    updateScrollMode();
    updateJumpButton();
    scheduleTranscript();
  });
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
  fillTerminalWidth();
  updateScrollMode(true);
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
        terminal?.write(bytes, () => {
          if (!initialScrollDone) scheduleInitialScroll();
        });
      } else {
        terminal?.write(bytes, () => {
          if (followOutput && !touchActive) scrollTerminalToBottom();
        });
      }
      scheduleTranscript();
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

function rebuildHistoryDom(): void {
  termHistory.replaceChildren();
  historyChunk = null;
  historyChunkLines = 0;
  if (!transcript.length) return;
  appendHistoryLines(transcript);
}

// A line that is just one image path, optionally quoted, renders as an
// inline image instead of plain text.
const IMAGE_LINE_RE =
  /^["']?((?:~\/|\/|\.\.?\/)\S{1,500}?\.(?:png|jpe?g|gif|webp|bmp))["']?$/i;

function imagePathFromLine(line: string): string | null {
  const match = IMAGE_LINE_RE.exec(line);
  return match ? match[1] : null;
}

function makeImageEl(path: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "term-image";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = path;
  img.src = `/api/image?path=${encodeURIComponent(path)}`;
  img.addEventListener("click", () => {
    const overlay = document.createElement("div");
    overlay.className = "image-overlay";
    const full = document.createElement("img");
    full.src = img.src;
    full.alt = path;
    overlay.append(full);
    overlay.addEventListener("click", () => overlay.remove());
    document.body.append(overlay);
  });
  wrap.append(img);
  return wrap;
}

function appendHistoryLines(lines: string[]): void {
  const buf: string[] = [];
  const flush = (): void => {
    if (!buf.length) return;
    if (!historyChunk || historyChunkLines >= HISTORY_CHUNK_LINES) {
      historyChunk = document.createElement("pre");
      historyChunk.className = "term-history-chunk";
      termHistory.append(historyChunk);
      historyChunkLines = 0;
    }
    historyChunk.textContent = (historyChunk.textContent ?? "") + buf.join("\n") + "\n";
    historyChunkLines += buf.length;
    buf.length = 0;
  };
  for (const line of lines) {
    const path = imagePathFromLine(line);
    if (!path) {
      buf.push(line);
      continue;
    }
    flush();
    termHistory.append(makeImageEl(path));
    // Start a fresh chunk so later text keeps DOM order after the image.
    historyChunk = null;
    historyChunkLines = 0;
  }
  flush();
}

function renderPendingHistory(force = false): void {
  if (!pendingHistoryLines.length) return;
  if (
    !force &&
    (touchActive ||
      (!scrollAtBottom() && performance.now() - lastUserScrollAt < 160))
  ) {
    window.clearTimeout(historyFlushTimer);
    historyFlushTimer = window.setTimeout(() => {
      historyFlushTimer = undefined;
      renderPendingHistory();
    }, 180);
    return;
  }
  window.clearTimeout(historyFlushTimer);
  historyFlushTimer = undefined;
  const lines = pendingHistoryLines;
  pendingHistoryLines = [];
  const wasAtBottom = scrollAtBottom();
  appendHistoryLines(lines);
  if (wasAtBottom && followOutput && !touchActive) {
    scrollTerminalToBottom();
  } else {
    updateJumpButton();
  }
  updateDiag();
}

// Everything the agent printed, kept as real DOM above the live terminal.
// The remote screen is not a history (a full-screen app lives in xterm's
// alternate buffer, which only holds the current screen), so this is the
// scrollback the browser scrolls natively.
function pushTranscript(lines: string[]): void {
  if (!lines.length) return;
  transcript.push(...lines);
  if (transcript.length > TRANSCRIPT_MAX) {
    const drop = transcript.length - TRANSCRIPT_MAX;
    transcript.splice(0, drop);
    pendingHistoryLines = [];
    window.clearTimeout(historyFlushTimer);
    historyFlushTimer = undefined;
    const fromBottom =
      termScroll.scrollHeight - termScroll.scrollTop - termScroll.clientHeight;
    rebuildHistoryDom();
    if (fromBottom <= 4 && followOutput) {
      scrollTerminalToBottom();
    } else {
      termScroll.scrollTop = Math.max(
        0,
        termScroll.scrollHeight - termScroll.clientHeight - fromBottom,
      );
    }
    updateDiag();
    return;
  }
  pendingHistoryLines.push(...lines);
  renderPendingHistory();
}

function scheduleTranscript(): void {
  if (transcriptTimer !== undefined) return;
  transcriptTimer = window.setTimeout(captureTranscript, 60);
}

function captureTranscript(): void {
  window.clearTimeout(transcriptTimer);
  transcriptTimer = undefined;
  if (!terminal) return;
  const buffer = terminal.buffer.active;
  // Full-screen apps scroll their own viewport; history is driven by the
  // virtual scroll runway instead of captured screen frames.
  if (buffer.type === "alternate") return;

  // The live xterm screen is at the bottom of the buffer. Everything above
  // baseY has already scrolled out of view and belongs to the DOM history.
  const baseY = Math.min(buffer.baseY, buffer.length);
  const lines: string[] = [];
  for (let index = transcriptCaptured; index < baseY; index++) {
    const line = buffer.getLine(index);
    lines.push(line ? line.translateToString(true) : "");
  }
  if (baseY > transcriptCaptured) transcriptCaptured = baseY;
  if (lines.length) pushTranscript(lines);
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
      scheduleTranscript();
    });
  } catch {}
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
  termAttach.addEventListener("click", () => {
    if (!termAttach.disabled) termFile.click();
  });
  termFile.addEventListener("change", () => {
    const files = termFile.files;
    termFile.value = "";
    if (files && files.length) void uploadFiles(files, input);
  });
}


function wireTerminalEvents(): void {
  wireComposer(termCompose, termInput);
  wireKeybar(keybar);

  termScroll.addEventListener(
    "wheel",
    (event) => {
      if (!(event.target instanceof Node) || !terminalEl.contains(event.target)) {
        return;
      }
      if (scrollMode === "app" && terminal) {
        event.preventDefault();
        event.stopPropagation();
        handleAppWheel(event);
        return;
      }
      // Normal buffers scroll the native history DOM; only keep xterm's own
      // wheel viewport out of the way.
      if (event.deltaY < 0) followOutput = false;
      event.stopPropagation();
    },
    { passive: false, capture: true },
  );

  termScroll.addEventListener(
    "scroll",
    () => {
      lastUserScrollAt = performance.now();
      if (scrollMode === "app") {
        if (appScrollSuppress) {
          appScrollLastTop = termScroll.scrollTop;
          return;
        }
        const top = termScroll.scrollTop;
        const delta = top - appScrollLastTop;
        const max = termScroll.scrollHeight - termScroll.clientHeight;
        if (max > 0 && (top < 200 || top > max - 200)) {
          const target = Math.floor(max / 2);
          appScrollSuppress = true;
          appScrollLastTop = target;
          termScroll.scrollTop = target;
          requestAnimationFrame(() => {
            appScrollLastTop = termScroll.scrollTop;
            appScrollSuppress = false;
          });
        } else {
          appScrollLastTop = top;
        }
        if (delta !== 0) queueAppScroll(-delta);
        updateDiag();
        return;
      }
      followOutput = scrollAtBottom();
      renderPendingHistory();
      updateJumpButton();
      updateDiag();
    },
    { passive: true },
  );

  const endTouch = (): void => {
    touchActive = false;
    if (scrollMode === "history") {
      followOutput = scrollAtBottom();
      renderPendingHistory(true);
      updateJumpButton();
    }
  };
  // Keep xterm's own document-level touch gestures from swallowing swipes on
  // the live screen; they call preventDefault on touchstart/touchmove when
  // mouse tracking is on, which stops the browser from scrolling this view.
  // Native scrolling and long-press selection still see the touches.
  for (const type of [
    "touchstart",
    "touchmove",
    "touchend",
    "touchcancel",
  ] as const) {
    termScroll.addEventListener(
      type,
      (event) => {
        if (event.target instanceof Node && terminalEl.contains(event.target)) {
          event.stopPropagation();
        }
      },
      { capture: true, passive: true },
    );
  }
  termScroll.addEventListener(
    "touchstart",
    () => {
      touchActive = true;
      lastUserScrollAt = performance.now();
    },
    { passive: true },
  );
  termScroll.addEventListener("touchend", endTouch, { passive: true });
  termScroll.addEventListener("touchcancel", endTouch, { passive: true });

  jumpLatest.addEventListener("click", () => scrollTerminalToCursor());

  terminalEl.addEventListener("click", (event) => {
    if (!currentTerminalId) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.closest(".xterm-screen")) {
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    if (scrollMode === "app" && terminal?.modes.mouseTrackingMode !== "none") {
      const report = mouseClickReport(event.clientX, event.clientY);
      if (report) {
        sendRawInput(report);
        return;
      }
    }
    termInput.focus();
  });

  termBack.addEventListener("click", () => {
    terminalHost.showInbox();
  });

  zoomOut.addEventListener("click", () => applyZoom(zoom - 0.15));
  zoomIn.addEventListener("click", () => applyZoom(zoom + 0.15));
  zoomFit.addEventListener("click", () => {
    if (terminal) applyZoom(currentFitZoom());
  });
  widthToggle.addEventListener("click", switchWidthMode);

  keyNew.addEventListener("click", () => {
    const id = currentTerminalId;
    if (!id) return;
    void sendText(id, "/new");
  });


  window.addEventListener("resize", () => {
    if (!terminalView.hidden) {
      invalidateTerminalMetrics();
      fillTerminalWidth();
      updateJumpButton();
      scheduleRefit();
    }
  });
}

export function initTerminalView(host: TerminalHost): void {
  terminalHost = host;
  wireTerminalEvents();
}

export {
  wireKeybar,
  wireComposer,
  openTerminal,
  closeTerminal,
  sendText,
  sendKey,
  sendKeys,
};
