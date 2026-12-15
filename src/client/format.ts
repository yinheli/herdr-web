import type { TerminalInfo } from "./types";

const STATUS_LABEL: Record<string, string> = {
  blocked: "Needs you",
  error: "Error",
  done: "Done",
  working: "Working",
  idle: "Idle",
  finished: "Finished",
};

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] || (status ? status : "Shell");
}

export function cleanTitle(title: string): string {
  return title
    .replace(/[\u2800-\u28ff]/g, "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^[π>›»\s]+/u, "")
    .trim();
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "";
}

export function metaLine(info: TerminalInfo): string {
  const parts = [info.agent];
  if (info.machine) parts.push(info.machine);
  if (info.where) parts.push(info.where);
  const dir = basename(info.cwd);
  if (dir && !info.where.includes(dir)) parts.push(dir);
  return parts.filter(Boolean).join(" · ");
}

export function terminalTitle(info: TerminalInfo): string {
  return (
    cleanTitle(info.title) ||
    basename(info.cwd) ||
    info.agent ||
    info.id ||
    "Agent"
  );
}
