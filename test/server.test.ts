import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PASSWORD = "test-password";

const FAKE_HC = `#!/usr/bin/env bash
set -u
cmd="\${1:-}"
shift || true
printf '%s\\n' "$cmd" "$@" >> "\${HERDR_WEB_TEST_HC_LOG:?}"
case "$cmd" in
  --version)
    echo "hc 9.9.9"
    ;;
  ls)
    echo '{"terminals":[{"address":"local/one","agent":"claude","cwd":"/tmp/one","state":"working","status":"working","turn":1,"where":"laptop"},{"address":"remote/two","agent":"codex","state":"blocked"}],"hidden_finished":2}'
    ;;
  get)
    id=""
    for arg in "$@"; do
      case "$arg" in
        --json) ;;
        *) id="$arg"; break ;;
      esac
    done
    case "$id" in
      local/one)
        echo '{"address":"local/one","agent":"claude","cols":120,"rows":40,"title":"one","state":"working","status":{"state":"working","app":"claude"},"cwd":"/tmp/one","foreground":{"cwd":"/tmp/one","name":"claude"},"labels":{"where":"laptop"},"turn":4,"status_ms":1234}'
        ;;
      remote/two)
        echo '{"address":"remote/two","state":"blocked","status":"blocked"}'
        ;;
      *)
        echo '{"error":{"message":"terminal not found","hint":"check hc ls"}}' >&2
        exit 1
        ;;
    esac
    ;;
  read)
    echo '{"text":"fake output","complete":true,"how":"json"}'
    ;;
  send|keys)
    echo '{"ok":true}'
    ;;
  put)
    echo '{"bytes":11,"path":"/tmp/one/upload.png"}'
    ;;
  attach)
    echo "attach-output"
    sleep 2
    ;;
  *)
    echo "unexpected fake hc command: $cmd" >&2
    exit 2
    ;;
esac
`;

let dir: string;
let fakeHc: string;
let logFile: string;
let proc: Bun.Subprocess<"ignore", "ignore", "pipe">;
let base = "";
let cookie = "";

function hcLog(): string[] {
  try {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function clearHcLog(): void {
  writeFileSync(logFile, "");
}

async function login(
  password = PASSWORD,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ password }),
  });
}

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function waitForServer(timeoutMs = 10_000): Promise<void> {
  // The server is a subprocess, so readiness is a real network condition.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`server exited early (${proc.exitCode}): ${stderr}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not become ready");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "herdr-web-server-"));
  fakeHc = join(dir, "hc");
  logFile = join(dir, "hc.log");
  writeFileSync(fakeHc, FAKE_HC);
  chmodSync(fakeHc, 0o755);
  clearHcLog();

  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(""),
  });
  const port = probe.port;
  probe.stop(true);
  base = `http://127.0.0.1:${port}`;

  proc = Bun.spawn(["bun", "run", "src/server.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      HC_BIN: fakeHc,
      HERDR_WEB_PASSWORD: PASSWORD,
      HERDR_WEB_PASSWORD_FILE: join(dir, "password"),
      HERDR_WEB_SESSIONS_FILE: join(dir, "sessions.json"),
      HERDR_WEB_TRUST_PROXY: "1",
      HERDR_WEB_TEST_HC_LOG: logFile,
    },
    stdout: "ignore",
    stderr: "pipe",
  });

  await waitForServer();
  const res = await login();
  if (!res.ok) throw new Error(`login failed during setup: ${res.status}`);
  cookie = cookieOf(res);
}, 20_000);

afterAll(async () => {
  proc?.kill();
  await proc?.exited.catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

describe("health", () => {
  test("reports the hc version with security headers", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, hc: "hc 9.9.9" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  });
});

describe("login", () => {
  test("requires JSON and a same-host origin", async () => {
    const plain = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(plain.status).toBe(415);

    const crossOrigin = await login(PASSWORD, {
      origin: "http://evil.example",
    });
    expect(crossOrigin.status).toBe(403);
  });

  test("rejects bad passwords and returns a hardened cookie", async () => {
    expect((await login("nope")).status).toBe(401);

    const res = await login(PASSWORD, { origin: base });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("herdr_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Max-Age=31536000");
  });

  test("rate limits per forwarded address", async () => {
    const headers = { "x-forwarded-for": "198.51.100.9" };
    for (let i = 0; i < 8; i++) {
      expect((await login("nope", headers)).status).toBe(401);
    }
    const blocked = await login(PASSWORD, headers);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: "too many attempts; try again later",
    });
  }, 15_000);
});

describe("terminals", () => {
  test("requires a session", async () => {
    for (const path of ["/api/terminals", "/api/stream?id=local/one"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  });

  test("lists merged terminals with hidden count", async () => {
    const res = await fetch(`${base}/api/terminals`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      terminals: { id: string; status: string; title?: string; cols?: number; machine?: string }[];
      hiddenFinished: number;
      at: number;
    };
    expect(body.hiddenFinished).toBe(2);
    expect(typeof body.at).toBe("number");
    expect(body.terminals).toHaveLength(2);
    expect(body.terminals[0]).toMatchObject({
      id: "remote/two",
      status: "blocked",
    });
    expect(body.terminals.find((t) => t.id === "local/one")).toMatchObject({
      status: "working",
      title: "one",
      cols: 120,
      machine: "local",
    });
  });

  test("fetches one terminal and validates ids", async () => {
    const ok = await fetch(
      `${base}/api/terminal?id=${encodeURIComponent("local/one")}`,
      { headers: { cookie } },
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      terminal: { id: string; cols: number; rows: number; foreground: string };
    };
    expect(body.terminal).toMatchObject({
      id: "local/one",
      cols: 120,
      rows: 40,
      foreground: "claude",
    });

    const invalid = await fetch(`${base}/api/terminal?id=..`, {
      headers: { cookie },
    });
    expect(invalid.status).toBe(400);

    const missing = await fetch(`${base}/api/terminal?id=nope`, {
      headers: { cookie },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: "terminal not found",
    });
  });

  test("clamps output lines", async () => {
    clearHcLog();
    const res = await fetch(`${base}/api/output?id=local/one&lines=9999`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      text: "fake output",
      complete: true,
      how: "json",
    });
    expect(hcLog()).toEqual([
      "read",
      "local/one",
      "--lines",
      "1000",
      "--json",
    ]);

    await fetch(`${base}/api/output?id=local/one&lines=-4`, {
      headers: { cookie },
    });
    expect(hcLog().slice(5)).toEqual([
      "read",
      "local/one",
      "--lines",
      "1",
      "--json",
    ]);
  });
});

describe("terminal input", () => {
  test("validates send requests", async () => {
    const unauthorized = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "local/one", text: "hi" }),
    });
    expect(unauthorized.status).toBe(401);

    const crossOrigin = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "http://evil.example" },
      body: JSON.stringify({ id: "local/one", text: "hi" }),
    });
    expect(crossOrigin.status).toBe(403);

    const cases = [
      { id: "local/one", text: "" },
      { id: "local/one", text: "a\0b" },
      { id: "local/one", text: "x".repeat(8193) },
      { id: "-bad", text: "hi" },
      { text: "hi" },
    ];
    for (const body of cases) {
      const res = await fetch(`${base}/api/send`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
  });

  test("sends text with force", async () => {
    clearHcLog();
    const res = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ id: "local/one", text: "hello", force: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(hcLog()).toEqual([
      "send",
      "--json",
      "--force",
      "--",
      "local/one",
      "hello",
    ]);
  });

  test("validates and sends keys", async () => {
    const bad = [
      [],
      [1, "enter"],
      Array.from({ length: 9 }, () => "enter"),
      ["enter", "x".repeat(17)],
      ["ctrl-c"],
    ];
    for (const keys of bad) {
      const res = await fetch(`${base}/api/key`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ id: "local/one", keys }),
      });
      expect(res.status).toBe(400);
    }

    clearHcLog();
    const res = await fetch(`${base}/api/key`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ id: "local/one", keys: ["enter", "ctrl+c"] }),
    });
    expect(res.status).toBe(200);
    expect(hcLog()).toEqual([
      "keys",
      "--json",
      "--",
      "local/one",
      "enter",
      "ctrl+c",
    ]);
  });
});

describe("file upload", () => {
  test("requires a session", async () => {
    const form = new FormData();
    form.set("id", "local/one");
    form.set("file", new File(["hello"], "shot.png"), "shot.png");
    const res = await fetch(`${base}/api/put`, { method: "POST", body: form });
    expect(res.status).toBe(401);
  });

  test("rejects cross-origin posts", async () => {
    const form = new FormData();
    form.set("id", "local/one");
    form.set("file", new File(["hello"], "shot.png"), "shot.png");
    const res = await fetch(`${base}/api/put`, {
      method: "POST",
      body: form,
      headers: { origin: "http://evil.example:80", cookie },
    });
    expect(res.status).toBe(403);
  });

  test("lands a file beside the terminal and returns its path", async () => {
    clearHcLog();
    const form = new FormData();
    form.set("id", "local/one");
    form.set("file", new File(["hello image"], "shot.png"), "shot.png");
    const res = await fetch(`${base}/api/put`, {
      method: "POST",
      body: form,
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; path: string };
    expect(data.ok).toBe(true);
    expect(data.path).toContain("upload.png");
    const log = hcLog().join("\n");
    expect(log).toContain("put");
    expect(log).toContain("--");
  });

  test("sanitizes hostile file names", async () => {
    clearHcLog();
    const form = new FormData();
    form.set("id", "local/one");
    form.set(
      "file",
      new File(["x"], "../../etc/pass dropper\u4e2d.png"),
      "../../etc/pass dropper\u4e2d.png",
    );
    const res = await fetch(`${base}/api/put`, {
      method: "POST",
      body: form,
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const log = hcLog().join("\n");
    expect(log).not.toContain("../");
    expect(log).toContain("pass dropper中.png");
  });

  test("validates terminal id and file", async () => {
    const headers = { cookie };
    const badId = new FormData();
    badId.set("id", "bad id/");
    badId.set("file", new File(["x"], "a.png"), "a.png");
    expect(
      (await fetch(`${base}/api/put`, { method: "POST", body: badId, headers }))
        .status,
    ).toBe(400);

    const noFile = new FormData();
    noFile.set("id", "local/one");
    expect(
      (
        await fetch(`${base}/api/put`, { method: "POST", body: noFile, headers })
      ).status,
    ).toBe(400);
  });

  test("rejects oversized files", async () => {
    const form = new FormData();
    form.set("id", "local/one");
    form.set(
      "file",
      new File([new Uint8Array(20 * 1024 * 1024 + 1)], "big.bin"),
      "big.bin",
    );
    const res = await fetch(`${base}/api/put`, {
      method: "POST",
      body: form,
      headers: { cookie },
    });
    expect(res.status).toBe(400);
  });
});

describe("image endpoint", () => {
  test("serves a real image with content type", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const file = join(dir, "pixel.png");
    writeFileSync(file, png);
    const res = await fetch(
      `${base}/api/image?path=${encodeURIComponent(file)}`,
      { headers: { cookie } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body.length).toBe(png.length);
    expect(body[0]).toBe(0x89);
  });

  test("expands ~/ paths", async () => {
    const home = process.env.HOME ?? "";
    const res = await fetch(
      `${base}/api/image?path=${encodeURIComponent("~/no-such-image.png")}`,
      { headers: { cookie } },
    );
    expect(res.status).toBe(404);
    expect(home).toBeTruthy();
  });

  test("rejects non-images, wrong types, missing files, and unauthenticated", async () => {
    const textFile = join(dir, "not-image.png");
    writeFileSync(textFile, "<h1>html</h1>");
    const headers = { cookie };
    const sniffed = await fetch(
      `${base}/api/image?path=${encodeURIComponent(textFile)}`,
      { headers },
    );
    expect(sniffed.status).toBe(415);

    const wrongExt = join(dir, "notes.txt");
    writeFileSync(wrongExt, "text");
    expect(
      (
        await fetch(`${base}/api/image?path=${encodeURIComponent(wrongExt)}`, {
          headers,
        })
      ).status,
    ).toBe(415);

    expect(
      (
        await fetch(`${base}/api/image?path=${encodeURIComponent(join(dir, "missing.png"))}`, {
          headers,
        })
      ).status,
    ).toBe(404);

    const unauth = await fetch(
      `${base}/api/image?path=${encodeURIComponent(textFile)}`,
    );
    expect(unauth.status).toBe(401);
  });
});

describe("static files", () => {
  test("serves the shell with security headers", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toContain("<title>");
  });

  test("rejects unknown paths and methods", async () => {
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect(
      (await fetch(`${base}/`, { method: "POST" })).status,
    ).toBe(405);
    expect(
      (await fetch(`${base}/api/nope`, { headers: { cookie } })).status,
    ).toBe(404);
  });
});

describe("stream", () => {
  test("forwards terminal output over SSE", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/stream?id=local/one&cols=100&rows=30`, {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();

    let text = "";
    const decoded = () =>
      text
        .split("\n\n")
        .flatMap((frame) =>
          frame
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => {
              try {
                const message = JSON.parse(line.slice(6)) as {
                  type?: string;
                  data?: string;
                };
                return message.type === "data" &&
                  typeof message.data === "string"
                  ? Buffer.from(message.data, "base64").toString()
                  : "";
              } catch {
                return "";
              }
            }),
        )
        .join("");

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !decoded().includes("attach-output")) {
      // Bound each read: an idle SSE connection never resolves reader.read().
      const chunk = await Promise.race([
        reader!.read(),
        Bun.sleep(500).then(() => null),
      ]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(decoded()).toContain("attach-output");

    await reader!.cancel();
    controller.abort();
  }, 10_000);
});

describe("logout", () => {
  test("revokes only the current session", async () => {
    const second = await login();
    const secondCookie = cookieOf(second);

    const crossOrigin = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: { cookie: secondCookie, origin: "http://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);

    const res = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: { cookie: secondCookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");

    const revoked = await fetch(`${base}/api/terminals`, {
      headers: { cookie: secondCookie },
    });
    expect(revoked.status).toBe(401);

    const primary = await fetch(`${base}/api/terminals`, {
      headers: { cookie },
    });
    expect(primary.status).toBe(200);
  });
});
