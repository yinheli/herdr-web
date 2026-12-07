import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as AuthModule from "../src/auth.ts";

let auth: typeof AuthModule;
let dir: string;
let passwordFile: string;
let sessionsFile: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "herdr-web-auth-"));
  passwordFile = join(dir, "password");
  sessionsFile = join(dir, "sessions.json");
  delete process.env.HERDR_WEB_PASSWORD;
  process.env.HERDR_WEB_PASSWORD_FILE = passwordFile;
  process.env.HERDR_WEB_SESSIONS_FILE = sessionsFile;
  // auth.ts reads its config at module load, so env must be set before import.
  auth = await import("../src/auth.ts");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function cookieRequest(cookie: string): Request {
  return new Request("http://127.0.0.1/api/terminals", {
    headers: { cookie },
  });
}

describe("password", () => {
  test("generates and stores a password on first run", () => {
    expect(auth.passwordInfo.generated).toBe(true);
    expect(auth.passwordInfo.display).toMatch(/^[A-Za-z2-9]{12}$/);
    expect(existsSync(passwordFile)).toBe(true);
    expect(statSync(passwordFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(passwordFile, "utf8").trim()).toBe(
      auth.passwordInfo.display,
    );
  });

  test("checks the password without leaking it", () => {
    expect(auth.checkPassword(auth.passwordInfo.display)).toBe(true);
    expect(auth.checkPassword(auth.passwordInfo.display + "x")).toBe(false);
    expect(auth.checkPassword("")).toBe(false);
  });
});

describe("sessions", () => {
  test("creates, validates and deletes a session", () => {
    const token = auth.createSession();
    const req = cookieRequest(`herdr_session=${token}`);

    expect(auth.tokenFromRequest(req)).toBe(token);
    expect(auth.isAuthenticated(req)).toBe(true);
    expect(auth.sessionValid(token)).toBe(true);
    expect(auth.sessionValid(token + "x")).toBe(false);
    expect(auth.sessionValid(null)).toBe(false);

    auth.deleteSession(req);
    expect(auth.isAuthenticated(req)).toBe(false);
  });

  test("stores only hashes, not bearer tokens", () => {
    const token = auth.createSession();
    const raw = readFileSync(sessionsFile, "utf8");
    const stored = JSON.parse(raw) as { hash: string; exp: number }[];

    expect(stored).toHaveLength(1);
    expect(stored[0].hash).toBe(
      createHash("sha256").update(token).digest("hex"),
    );
    expect(stored[0].exp).toBeGreaterThan(Date.now());
    expect(raw).not.toContain(token);
    auth.revokeAllSessions();
    expect(auth.sessionValid(token)).toBe(false);
  });

  test("parses cookies defensively", () => {
    expect(
      auth.tokenFromRequest(
        new Request("http://x", {
          headers: { cookie: "a=1; herdr_session=abc; b=2" },
        }),
      ),
    ).toBe("abc");
    expect(
      auth.tokenFromRequest(
        new Request("http://x", {
          headers: { cookie: "herdr_session=%E0%A4%A" },
        }),
      ),
    ).toBeNull();
    expect(auth.tokenFromRequest(new Request("http://x"))).toBeNull();
  });

  test("sets hardened cookies", () => {
    const plain = auth.sessionCookie("tok", false);
    expect(plain).toContain("herdr_session=tok");
    expect(plain).toContain("HttpOnly");
    expect(plain).toContain("SameSite=Strict");
    expect(plain).toContain("Path=/");
    expect(plain).toContain("Max-Age=31536000");
    expect(plain).not.toContain("Secure");
    expect(auth.sessionCookie("tok", true)).toContain("Secure");
    expect(auth.clearSessionCookie(true)).toContain("Max-Age=0");
    expect(auth.clearSessionCookie(true)).toContain("Secure");
  });
});

describe("login rate limiting", () => {
  test("locks an address after repeated failures", () => {
    const ip = "203.0.113.7";
    for (let i = 0; i < 8; i++) {
      expect(auth.reserveLoginAttempt(ip)).toBe(true);
    }
    expect(auth.reserveLoginAttempt(ip)).toBe(false);
    expect(auth.reserveLoginAttempt("203.0.113.8")).toBe(true);

    auth.clearFailures(ip);
    expect(auth.reserveLoginAttempt(ip)).toBe(true);
  });
});
