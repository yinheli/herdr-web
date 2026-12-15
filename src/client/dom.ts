import type { TerminalInfo } from "./types";

export function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element as T;
}

const toastEl = byId<HTMLElement>("toast");
let toastTimer: number | undefined;

export function showToast(message: string, ms = 2400): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, ms);
}

export type { TerminalInfo };
