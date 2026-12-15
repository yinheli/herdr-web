import { networkInterfaces } from "node:os";
import { extname, resolve, sep } from "node:path";
import {
  checkPassword,
  clearFailures,
  clearSessionCookie,
  createSession,
  deleteSession,
  isAuthenticated,
  passwordInfo,
  reserveLoginAttempt,
  sessionCookie,
  sessionValid,
  tokenFromRequest,
} from "./auth";
import {
  formatHcError,
  getDetail,
  getList,
  hcBin,
  hcEnv,
  hcText,
  HcError,
  mergeTerminal,
  readTerminal,
  sortTerminals,
  validId,
} from "./hc";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const TLS_CERT = process.env.TLS_CERT;
const TLS_KEY = process.env.TLS_KEY;
const SECURE_COOKIES =
  Boolean(TLS_CERT && TLS_KEY) ||
  process.env.HERDR_WEB_SECURE_COOKIE === "1";
const ALLOWED_ORIGIN = process.env.HERDR_WEB_ALLOWED_ORIGIN || "";
const TRUST_PROXY = process.env.HERDR_WEB_TRUST_PROXY === "1";
const DIST_DIR = resolve(import.meta.dir, "..", "dist");

if (Boolean(TLS_CERT) !== Boolean(TLS_KEY)) {
  console.error("Set both TLS_CERT and TLS_KEY, or neither.");
  process.exit(1);
}

let hcVersion = "unknown";
try {
  hcVersion = (await hcText(["--version"], 4000)).trim();
} catch (error) {
  console.error(`Cannot run ${hcBin}: ${error instanceof Error ? error.message : String(error)}`);
  console.error("Install herdr-core, or set HC_BIN to the hc binary.");
  process.exit(1);
}

type AppServer = Bun.Server<undefined>;

interface LiveStream {
  id: string;
  token: string | null;
  close: () => void;
  // Raw bytes into the attached pty: mouse wheel reports and arrow keys from
  // touch scrolling a full-screen app, not whole-page key presses.
  write: (data: Uint8Array) => boolean;
}

const liveStreams = new Set<LiveStream>();

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; "),
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function json(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...headers,
    },
  });
}

function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  if (ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN) return true;
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}

function clientAddress(req: Request, server: AppServer): string {
  if (TRUST_PROXY) {
    const forwarded = req.headers
      .get("x-forwarded-for")
      ?.split(",")[0]
      ?.trim();
    if (forwarded) return forwarded;
  }
  return server.requestIP(req)?.address ?? "unknown";
}

async function requestJson(req: Request): Promise<unknown | null> {
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return null;
  try {
    return await req.json();
  } catch {
    return null;
  }
}

async function handleLogin(req: Request, server: AppServer): Promise<Response> {
  if (!originAllowed(req)) return json({ error: "forbidden" }, 403);

  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return json({ error: "content-type must be application/json" }, 415);
  }

  const length = Number(req.headers.get("content-length") || 0);
  if (length > 4096) return json({ error: "request too large" }, 413);

  const ip = clientAddress(req, server);
  if (!reserveLoginAttempt(ip)) {
    return json({ error: "too many attempts; try again later" }, 429);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid request" }, 400);
  }

  let password = "";
  if (
    typeof body === "object" &&
    body !== null &&
    "password" in body &&
    typeof body.password === "string"
  ) {
    password = body.password;
  }

  if (!checkPassword(password)) {
    await Bun.sleep(350);
    return json({ error: "wrong password" }, 401);
  }

  clearFailures(ip);
  const token = createSession();
  return json(
    { ok: true },
    200,
    { "set-cookie": sessionCookie(token, SECURE_COOKIES) },
  );
}

function handleLogout(req: Request): Response {
  if (!originAllowed(req)) return json({ error: "forbidden" }, 403);
  const token = tokenFromRequest(req);
  deleteSession(req);
  if (token) {
    for (const stream of liveStreams) {
      if (stream.token === token) stream.close();
    }
  }
  return json(
    { ok: true },
    200,
    { "set-cookie": clearSessionCookie(SECURE_COOKIES) },
  );
}

async function handleTerminals(): Promise<Response> {
  const list = await getList();
  const terminals = await Promise.all(
    list.terminals.map(async (raw) =>
      mergeTerminal(raw, await getDetail(raw.address)),
    ),
  );
  sortTerminals(terminals);
  return json({
    terminals,
    hiddenFinished: list.hidden_finished ?? 0,
    at: Date.now(),
  });
}

async function handleTerminal(url: URL): Promise<Response> {
  const id = url.searchParams.get("id") || "";
  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);

  const detail = await getDetail(id, { fresh: true, timeoutMs: 3500 });
  if (!detail) return json({ error: "terminal not found" }, 404);

  return json({ terminal: mergeTerminal({ address: id }, detail) });
}

async function handleSend(req: Request): Promise<Response> {
  if (!originAllowed(req)) return json({ error: "forbidden" }, 403);
  const body = await requestJson(req);
  if (!body || typeof body !== "object") {
    return json({ error: "invalid request" }, 400);
  }

  const id = "id" in body && typeof body.id === "string" ? body.id : "";
  const text =
    "text" in body && typeof body.text === "string" ? body.text : "";
  const force = "force" in body && body.force === true;

  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);
  if (!text || text.length > 8192 || text.includes("\0")) {
    return json({ error: "invalid text" }, 400);
  }

  const args = ["send", "--json"];
  if (force) args.push("--force");
  args.push("--", id, text);
  await hcText(args, 15000);
  return json({ ok: true });
}

async function handleKey(req: Request): Promise<Response> {
  if (!originAllowed(req)) return json({ error: "forbidden" }, 403);
  const body = await requestJson(req);
  if (!body || typeof body !== "object") {
    return json({ error: "invalid request" }, 400);
  }

  const id = "id" in body && typeof body.id === "string" ? body.id : "";
  const raw =
    "keys" in body && Array.isArray(body.keys) ? body.keys : [];
  const keys = raw.filter(
    (key): key is string => typeof key === "string",
  );

  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);
  if (
    keys.length !== raw.length ||
    keys.length < 1 ||
    keys.length > 8 ||
    keys.some((key) => key.length > 16 || !/^[A-Za-z0-9+]+$/.test(key))
  ) {
    return json({ error: "invalid keys" }, 400);
  }

  await hcText(["keys", "--json", "--", id, ...keys], 5000);
  return json({ ok: true });
}

// Raw input for the live pty of one terminal: wheel reports and arrow keys
// from scrolling a full-screen app, one request per frame.
async function handleInput(req: Request): Promise<Response> {
  if (!originAllowed(req)) return json({ error: "forbidden" }, 403);
  const body = await requestJson(req);
  if (!body || typeof body !== "object") {
    return json({ error: "invalid request" }, 400);
  }
  const id = "id" in body && typeof body.id === "string" ? body.id : "";
  const encoded =
    "data" in body && typeof body.data === "string" ? body.data : "";
  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);
  if (!encoded || encoded.length > 4096) {
    return json({ error: "invalid data" }, 400);
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  } catch {
    return json({ error: "invalid data" }, 400);
  }
  if (bytes.length === 0) return json({ error: "empty data" }, 400);
  const token = tokenFromRequest(req);
  const target =
    [...liveStreams].find((live) => live.id === id && live.token === token) ??
    [...liveStreams].find((live) => live.id === id);
  if (!target) return json({ error: "not attached" }, 409);
  if (!target.write(bytes)) return json({ error: "write failed" }, 409);
  return json({ ok: true });
}

async function handleOutput(url: URL): Promise<Response> {
  const id = url.searchParams.get("id") || "";
  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);

  const requested = Number(url.searchParams.get("lines") || 200);
  const lines = Math.max(
    1,
    Math.min(1000, Number.isFinite(requested) ? Math.floor(requested) : 200),
  );
  return json(await readTerminal(id, lines));
}

async function serveStatic(pathname: string): Promise<Response> {
  let relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relative === "favicon.svg") relative = "icon.svg";
  try {
    relative = decodeURIComponent(relative);
  } catch {
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  }
  if (
    !relative ||
    relative.includes("\0") ||
    relative.includes("\\") ||
    relative.split("/").some((part) => part === "..")
  ) {
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  }
  const full = resolve(DIST_DIR, relative);
  if (full !== DIST_DIR && !full.startsWith(DIST_DIR + sep)) {
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  }
  const file = Bun.file(full);
  let exists = await file.exists();
  if (exists) {
    try {
      exists = (await file.stat()).isFile();
    } catch {
      exists = false;
    }
  }
  if (!exists) {
    if (relative === "index.html") {
      return new Response("Missing build. Run `bun run build` first.", {
        status: 503,
        headers: {
          ...SECURITY_HEADERS,
          "content-type": "text/plain; charset=utf-8",
        },
      });
    }
    return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
  }
  const type = MIME[extname(relative).toLowerCase()] ?? "application/octet-stream";
  const immutable = relative.startsWith("assets/");
  return new Response(file, {
    headers: {
      "content-type": type,
      "cache-control": immutable
        ? "public, max-age=31536000, immutable"
        : "no-cache",
      ...SECURITY_HEADERS,
    },
  });
}

function handleStream(req: Request, url: URL): Response {
  const id = url.searchParams.get("id") || "";
  if (!validId(id)) return json({ error: "invalid terminal id" }, 400);

  const requestedCols = Number(url.searchParams.get("cols") || 80);
  const requestedRows = Number(url.searchParams.get("rows") || 24);
  const cols = Math.max(
    1,
    Math.min(1000, Number.isFinite(requestedCols) ? Math.floor(requestedCols) : 80),
  );
  const rows = Math.max(
    1,
    Math.min(1000, Number.isFinite(requestedRows) ? Math.floor(requestedRows) : 24),
  );

  const token = tokenFromRequest(req);
  const encoder = new TextEncoder();
  let proc: Bun.Subprocess | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let authTimer: ReturnType<typeof setInterval> | undefined;
  let live: LiveStream | null = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    clearInterval(authTimer);
    try {
      proc?.kill();
    } catch {}
    try {
      controllerRef?.close();
    } catch {}
    if (live) liveStreams.delete(live);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      const send = (payload: unknown) => {
        if (cleaned) return;
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
          );
        } catch {}
      };

      try {
        proc = Bun.spawn([hcBin, "attach", "--history", "300", id], {
          terminal: {
            cols,
            rows,
            data(_terminal, data) {
              if (!cleaned) {
                send({
                  type: "data",
                  data: Buffer.from(data).toString("base64"),
                });
              }
            },
          },
          env: hcEnv,
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        send({ type: "error", message: `cannot start ${hcBin}: ${message}` });
        send({ type: "end" });
        cleanup();
        return;
      }

      const terminal = proc.terminal;
      if (!terminal) {
        send({ type: "error", message: "terminal pty unavailable" });
        send({ type: "end" });
        cleanup();
        return;
      }

      heartbeat = setInterval(() => {
        if (cleaned) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {}
      }, 15_000);

      authTimer = setInterval(() => {
        if (!sessionValid(token)) cleanup();
      }, 60_000);

      live = {
        id,
        token,
        close: cleanup,
        write: (data) => {
          if (cleaned) return false;
          try {
            terminal.write(data);
            return true;
          } catch {
            return false;
          }
        },
      };
      liveStreams.add(live);

      void (async () => {
        await proc?.exited;
        if (cleaned) return;
        send({ type: "end" });
        cleanup();
      })();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "connection": "keep-alive",
      ...SECURITY_HEADERS,
    },
  });
}

const tls =
  TLS_CERT && TLS_KEY
    ? { cert: Bun.file(TLS_CERT), key: Bun.file(TLS_KEY) }
    : undefined;

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  tls,
  idleTimeout: 0,
  maxRequestBodySize: 64 * 1024,
  async fetch(req, server) {
    const url = new URL(req.url);

    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        return json({ ok: true, hc: hcVersion });
      }

      if (req.method === "POST" && url.pathname === "/api/login") {
        return await handleLogin(req, server);
      }

      if (req.method === "POST" && url.pathname === "/api/logout") {
        return handleLogout(req);
      }

      if (url.pathname.startsWith("/api/")) {
        if (!isAuthenticated(req)) {
          return json({ error: "unauthorized" }, 401);
        }
        if (req.method === "GET" && url.pathname === "/api/terminals") {
          return await handleTerminals();
        }
        if (req.method === "GET" && url.pathname === "/api/terminal") {
          return await handleTerminal(url);
        }
        if (req.method === "GET" && url.pathname === "/api/output") {
          return await handleOutput(url);
        }
        if (req.method === "GET" && url.pathname === "/api/stream") {
          return handleStream(req, url);
        }
        if (req.method === "POST" && url.pathname === "/api/send") {
          return await handleSend(req);
        }
        if (req.method === "POST" && url.pathname === "/api/key") {
          return await handleKey(req);
        }
        if (req.method === "POST" && url.pathname === "/api/input") {
          return await handleInput(req);
        }
        return json({ error: "not found" }, 404);
      }

      if (req.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: SECURITY_HEADERS,
        });
      }

      return await serveStatic(url.pathname);
    } catch (error) {
      if (error instanceof HcError) {
        return json({ error: error.message }, error.status);
      }
      const message =
        error instanceof Error ? error.message : String(error);
      console.error("request failed:", message);
      return json({ error: "internal error" }, 500);
    }
  },
});

function shutdown(): void {
  for (const stream of liveStreams) {
    stream.close();
  }
  server.stop();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const scheme = tls ? "https" : "http";
const urls: string[] = [];
if (HOST === "0.0.0.0" || HOST === "::" || HOST === "") {
  urls.push(`${scheme}://localhost:${PORT}`);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        urls.push(`${scheme}://${entry.address}:${PORT}`);
      }
    }
  }
} else {
  urls.push(`${scheme}://${HOST}:${PORT}`);
}

console.log("");
console.log("Herdr Web");
console.log(`  hc:       ${hcVersion}`);
console.log(`  mode:     inbox / terminal`);
for (const url of [...new Set(urls)]) {
  console.log(`  address:  ${url}`);
}
console.log(`  password: ${passwordInfo.display}`);
if (!process.env.HERDR_WEB_PASSWORD) {
  console.log(`  password file: ${passwordInfo.source}`);
}
console.log("");
console.log("For internet access, put this behind HTTPS (Tailscale, Caddy, or a reverse proxy).");
console.log("");
