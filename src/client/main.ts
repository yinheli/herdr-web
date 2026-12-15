import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { api, AuthError, setUnauthorizedHandler } from "./api";
import { byId } from "./dom";
import {
  initInbox,
  loadInbox,
  pauseInbox,
  resetInbox,
  resumeInboxView,
  scheduleList,
  setConnection,
} from "./inbox";
import { closeSettings, initSettings } from "./settings";
import {
  closeTerminal,
  initTerminalView,
  openTerminal,
  sendKey,
} from "./terminal";
import type { View } from "./types";

const loginView = byId<HTMLElement>("login-view");
const loginForm = byId<HTMLFormElement>("login-form");
const passwordInput = byId<HTMLInputElement>("password");
const loginButton = byId<HTMLButtonElement>("login-button");
const loginError = byId<HTMLElement>("login-error");
const inboxView = byId<HTMLElement>("inbox-view");
const terminalView = byId<HTMLElement>("terminal-view");
const logoutBtn = byId<HTMLButtonElement>("logout");

let booted = false;
let currentView: View = "login";

function showView(view: View): void {
  currentView = view;
  loginView.hidden = view !== "login";
  inboxView.hidden = view !== "inbox";
  terminalView.hidden = view !== "terminal";
  document.body.dataset.view = view;
  if (view !== "inbox") pauseInbox();
}

function setRoute(path: string): void {
  if (location.hash !== path) {
    history.replaceState(null, "", path);
  }
}

function enterTerminal(id: string): void {
  showView("terminal");
  setRoute(`#/t/${encodeURIComponent(id)}`);
}

function showInbox(): void {
  closeTerminal();
  showView("inbox");
  setRoute("#/");
  resumeInboxView();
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
  pauseInbox();
  closeTerminal();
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
  closeTerminal();
  resetInbox();
  closeSettings();
  showLogin();
}

function wireEvents(): void {
  loginForm.addEventListener("submit", (event) => {
    void submitLogin(event);
  });
  logoutBtn.addEventListener("click", () => {
    void logout();
  });
  window.addEventListener("hashchange", route);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !booted) return;
    if (currentView === "inbox") void loadInbox();
  });
  window.addEventListener("offline", () => setConnection(false));
  window.addEventListener("online", () => {
    if (currentView === "inbox") void loadInbox();
    else setConnection(true);
  });
}

async function boot(): Promise<void> {
  setUnauthorizedHandler(showLogin);
  initSettings();
  initInbox({
    openTerminal: (id) => {
      void openTerminal(id);
    },
    sendKey: (id, key) => {
      void sendKey(id, key);
    },
  });
  initTerminalView({
    enterTerminal,
    showInbox,
    isBooted: () => booted,
  });
  wireEvents();

  const ok = await loadInbox(true);
  if (!ok) return;

  booted = true;
  hideLogin();
  route();
}

void boot();
