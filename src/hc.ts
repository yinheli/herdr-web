export class HcError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
    this.name = "HcError";
  }
}

const HC_BIN = process.env.HC_BIN || "hc";
export const hcBin = HC_BIN;

// The web server is not a terminal: do not inherit a caller identity, or
// attaching/sending to the terminal that launched the server is refused as self.
export const hcEnv: Record<string, string | undefined> = { ...process.env };
delete hcEnv.HC_TERMINAL_ID;

async function run(
  args: string[],
  timeoutMs = 5000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  let proc: Bun.ReadableSubprocess;
  try {
    proc = Bun.spawn([HC_BIN, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: hcEnv,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new HcError(`cannot start ${HC_BIN}: ${detail}`, 503);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {}
    reject(new HcError(`hc ${args[0]} timed out after ${timeoutMs}ms`, 504));
  }, timeoutMs);

  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]),
      timeout,
    ]);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

export function formatHcError(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(trimmed.slice(start, end + 1)) as {
        error?: { message?: unknown; hint?: unknown };
      };
      if (typeof data.error?.message === "string") {
        return typeof data.error.hint === "string" && data.error.hint
          ? `${data.error.message} (${data.error.hint})`
          : data.error.message;
      }
    } catch {}
  }
  return trimmed;
}

export async function hcJson<T>(args: string[], timeoutMs = 5000): Promise<T> {
  const { stdout, stderr, code } = await run(args, timeoutMs);
  if (code !== 0) {
    throw new HcError(formatHcError(stderr) || `hc exited with code ${code}`);
  }
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new HcError(`invalid JSON from hc: ${stdout.slice(0, 200)}`);
  }
}

export async function hcText(args: string[], timeoutMs = 5000): Promise<string> {
  const { stdout, stderr, code } = await run(args, timeoutMs);
  if (code !== 0) {
    throw new HcError(formatHcError(stderr) || `hc exited with code ${code}`);
  }
  return stdout;
}

export interface TerminalOutput {
  text: string;
  complete: boolean;
  how: string;
}

export async function readTerminal(id: string, lines: number): Promise<TerminalOutput> {
  const raw = await hcText(
    ["read", id, "--lines", String(lines), "--json"],
    4000,
  );
  try {
    const data = JSON.parse(raw) as {
      text?: unknown;
      complete?: unknown;
      how?: unknown;
    };
    return {
      text: typeof data.text === "string" ? data.text : raw,
      complete: data.complete === true,
      how: typeof data.how === "string" ? data.how : "",
    };
  } catch {
    return { text: raw, complete: false, how: "text" };
  }
}

export interface HcTerminal {
  address: string;
  agent?: string;
  cwd?: string;
  state?: string;
  status?: string;
  turn?: number;
  where?: string;
}

export interface HcList {
  terminals: HcTerminal[];
  hidden_finished?: number;
}

export interface HcStatus {
  state?: string;
  app?: string;
}

export interface HcDetail {
  address: string;
  agent?: string;
  cols?: number;
  rows?: number;
  title?: string;
  state?: string;
  status?: HcStatus | string;
  cwd?: string;
  foreground?: { cwd?: string; name?: string; argv?: string[] };
  labels?: Record<string, string>;
  turn?: number;
  status_ms?: number;
}

export interface TerminalInfo {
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

export function mergeTerminal(raw: HcTerminal, detail: HcDetail | null): TerminalInfo {
  const statusObject =
    detail?.status && typeof detail.status === "object"
      ? detail.status
      : undefined;
  const detailStatus =
    statusObject?.state ??
    (typeof detail?.status === "string" ? detail.status : undefined);
  const id = raw.address;
  const slash = id.indexOf("/");
  return {
    id,
    agent: statusObject?.app || raw.agent || detail?.foreground?.name || "shell",
    title: detail?.title || "",
    cwd: detail?.foreground?.cwd || raw.cwd || detail?.cwd || "",
    where: raw.where || detail?.labels?.where || "",
    state: detail?.state || raw.state || "unknown",
    status:
      raw.status ||
      detailStatus ||
      (detail?.state === "finished" ? "finished" : "idle"),
    turn: raw.turn ?? detail?.turn ?? 0,
    cols: detail?.cols && detail.cols > 0 ? detail.cols : 80,
    rows: detail?.rows && detail.rows > 0 ? detail.rows : 24,
    foreground: detail?.foreground?.name || "",
    statusMs: detail?.status_ms ?? 0,
    machine: slash > 0 ? id.slice(0, slash) : "",
  };
}

const PRIORITY: Record<string, number> = {
  blocked: 0,
  error: 1,
  done: 2,
  working: 3,
  idle: 4,
  finished: 5,
};

export function sortTerminals(terminals: TerminalInfo[]): TerminalInfo[] {
  return terminals.sort(
    (a, b) =>
      (PRIORITY[a.status] ?? 9) - (PRIORITY[b.status] ?? 9) ||
      b.statusMs - a.statusMs ||
      a.id.localeCompare(b.id),
  );
}

const LIST_TTL = 700;
let listCache: { at: number; value: HcList } | null = null;
let listPending: Promise<HcList> | null = null;

export async function getList(): Promise<HcList> {
  if (listCache && Date.now() - listCache.at < LIST_TTL) {
    return listCache.value;
  }
  if (listPending) return listPending;

  listPending = (async () => {
    const raw = await hcJson<HcList | HcTerminal[]>(["ls", "--json"], 6000);
    const value: HcList = Array.isArray(raw) ? { terminals: raw } : raw;
    if (!value || !Array.isArray(value.terminals)) {
      throw new HcError("unexpected hc ls output");
    }
    listCache = { at: Date.now(), value };
    return value;
  })().finally(() => {
    listPending = null;
  });

  return listPending;
}

type DetailCache = {
  at: number;
  value: HcDetail | null;
  pending?: Promise<HcDetail | null>;
};

const details = new Map<string, DetailCache>();
const DETAIL_TTL = 4000;

export async function getDetail(
  id: string,
  opts: { fresh?: boolean; timeoutMs?: number } = {},
): Promise<HcDetail | null> {
  const cached = details.get(id);
  if (!opts.fresh && cached && Date.now() - cached.at < DETAIL_TTL) {
    return cached.value;
  }
  if (cached?.pending) return cached.pending;

  const pending = hcJson<HcDetail>(["get", id, "--json"], opts.timeoutMs ?? 2500)
    .then((value) => {
      details.set(id, { at: Date.now(), value });
      return value;
    })
    .catch(() => {
      const value = cached?.value ?? null;
      details.set(id, { at: Date.now(), value });
      return value;
    });

  details.set(id, {
    at: cached?.at ?? 0,
    value: cached?.value ?? null,
    pending,
  });

  return pending;
}

const ID_RE = /^[A-Za-z0-9._:@+-]+(?:\/[A-Za-z0-9._:@+-]+)?$/;

export function validId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 128 &&
    ID_RE.test(id) &&
    !id.startsWith("-") &&
    !id.split("/").some((part) => part === "." || part === "..")
  );
}
