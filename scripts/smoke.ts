export {};

const BASE = process.env.HERDR_WEB_URL || "http://127.0.0.1:8787";
const HOME = process.env.HOME || "";
const TEST_NAME = "herdr-web-smoke";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function hc(args: string[]): Promise<string> {
  const proc = Bun.spawn(["hc", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `hc exited ${code}`);
  return stdout;
}

const password =
  process.env.HERDR_WEB_PASSWORD ||
  (await Bun.file(`${HOME}/.config/herdr-web/password`).text()).trim();

check(BASE.startsWith("http"), "HERDR_WEB_URL must start with http");

let created: string | null = null;

try {
  const health = await fetch(`${BASE}/api/health`);
  check(health.ok, "health check failed");

  const unauthorized = await fetch(`${BASE}/api/terminals`);
  check(unauthorized.status === 401, "terminals must require auth");

  const wrong = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "definitely-wrong" }),
  });
  check(wrong.status === 401, "wrong password must be rejected");

  const login = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  check(login.ok, `login failed: ${login.status}`);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  check(cookie, "login did not set a cookie");

  const list = await fetch(`${BASE}/api/terminals`, {
    headers: { cookie },
  });
  check(list.ok, "terminals failed");
  const listed = (await list.json()) as { terminals?: unknown };
  check(Array.isArray(listed.terminals), "terminals response has no array");

  const run = await hc([
    "run",
    "--bg",
    "--name",
    TEST_NAME,
    "--",
    "bash",
  ]);
  created = (JSON.parse(run) as { address: string }).address;
  check(created, "test terminal has no address");

  let found = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(`${BASE}/api/terminals`, {
      headers: { cookie },
    });
    check(response.ok, "terminals failed while polling");
    const body = (await response.json()) as {
      terminals: { id: string }[];
    };
    if (body.terminals.some((terminal) => terminal.id === created)) {
      found = true;
      break;
    }
    await Bun.sleep(300);
  }
  check(found, "new terminal did not appear in the list");

  const detail = await fetch(
    `${BASE}/api/terminal?id=${encodeURIComponent(created)}`,
    { headers: { cookie } },
  );
  check(detail.ok, "terminal detail failed");
  const detailBody = (await detail.json()) as {
    terminal?: { cols?: number; rows?: number };
  };
  check((detailBody.terminal?.cols ?? 0) > 0, "terminal detail has no cols");
  check((detailBody.terminal?.rows ?? 0) > 0, "terminal detail has no rows");

  const cols = detailBody.terminal?.cols ?? 80;
  const rows = detailBody.terminal?.rows ?? 24;
  const streamResponse = await fetch(
    `${BASE}/api/stream?id=${encodeURIComponent(created)}&cols=${cols}&rows=${rows}`,
    { headers: { cookie } },
  );
  check(streamResponse.ok, `stream failed: ${streamResponse.status}`);
  const reader = streamResponse.body?.getReader();
  check(reader, "stream has no body");

  const decoder = new TextDecoder();
  let bytes = 0;
  let buffer = "";
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && bytes === 0) {
    const result = await Promise.race([
      reader.read(),
      Bun.sleep(1000).then(() => null),
    ]);
    if (!result || result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          const message = JSON.parse(line.slice(6)) as {
            type?: unknown;
            data?: unknown;
          };
          if (
            message.type === "data" &&
            typeof message.data === "string"
          ) {
            bytes += Buffer.from(message.data, "base64").byteLength;
          }
        } catch {}
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
  check(bytes > 0, "SSE stream sent no bytes");

  const send = await fetch(`${BASE}/api/send`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ id: created, text: "echo SMOKE-SEND-OK" }),
  });
  check(send.ok, `send failed: ${send.status}`);

  let sent = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const output = await hc(["read", created, "--lines", "80", "--json"]);
    if (
      ((JSON.parse(output) as { text?: string }).text || "").includes(
        "SMOKE-SEND-OK",
      )
    ) {
      sent = true;
      break;
    }
    await Bun.sleep(250);
  }
  check(sent, "sent text did not reach the terminal");

  const key = await fetch(`${BASE}/api/key`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ id: created, keys: ["enter"] }),
  });
  check(key.ok, `key failed: ${key.status}`);

  await reader.cancel();

  console.log("herdr-web smoke: PASS");
} finally {
  if (created) {
    await hc(["kill", created]).catch(() => {});
    await hc(["rm", created]).catch(() => {});
  }
}
