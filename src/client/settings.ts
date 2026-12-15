import { api } from "./api";
import { byId, showToast } from "./dom";

const installBtn = byId<HTMLButtonElement>("install-btn");
const installBanner = byId<HTMLButtonElement>("install-banner");
const settingsBtn = byId<HTMLButtonElement>("settings-btn");
const settingsEl = byId<HTMLElement>("settings");
const settingsBackdrop = byId<HTMLElement>("settings-backdrop");
const settingsClose = byId<HTMLButtonElement>("settings-close");
const sheetInstall = byId<HTMLButtonElement>("sheet-install");
const sheetInstallHelp = byId<HTMLButtonElement>("sheet-install-help");
const settingsVersion = byId<HTMLElement>("settings-version");
let hcVersion = "";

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

export function registerSW(): void {
  if (!("serviceWorker" in navigator)) return;
  if (import.meta.env.DEV) {
    // The dev server has no generated worker; drop any old one on this origin.
    void navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((reg) => reg.unregister())))
      .catch(() => {});
    return;
  }
  if (!window.isSecureContext) return;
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
    'script[type="module"][src*="/assets/"]',
  );
  const hash = script?.src.match(/index-([A-Za-z0-9_-]+)\.js/)?.[1];
  return hash ?? (import.meta.env.DEV ? "dev" : "");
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


function wireSettingsEvents(): void {
  settingsBtn.addEventListener("click", openSettings);
  settingsBackdrop.addEventListener("click", closeSettings);
  settingsClose.addEventListener("click", closeSettings);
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
    showToast(
      "Open this address with HTTPS, then add it to your home screen.",
      5000,
    );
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
}

export function initSettings(): void {
  wireSettingsEvents();
  registerSW();
  updateInstallUI();
  void loadHealth();
}

export { closeSettings };
