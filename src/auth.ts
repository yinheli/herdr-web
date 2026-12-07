import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const PASSWORD_ENV = process.env.HERDR_WEB_PASSWORD;
const CONFIG_DIR = join(homedir(), ".config", "herdr-web");
const PASSWORD_FILE =
  process.env.HERDR_WEB_PASSWORD_FILE || join(CONFIG_DIR, "password");
const SESSIONS_FILE =
  process.env.HERDR_WEB_SESSIONS_FILE || join(CONFIG_DIR, "sessions.json");

const ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

function generatePassword(): string {
  let password = "";
  for (let i = 0; i < 12; i++) {
    password += ALPHABET[randomInt(ALPHABET.length)];
  }
  return password;
}

interface LoadedPassword {
  password: string;
  source: string;
  display: string;
  generated: boolean;
}

function secureDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch {}
}

function readSecret(file: string): string {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return "";
    chmodSync(file, 0o600);
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function writeSecret(file: string, data: string): void {
  const dir = dirname(file);
  secureDir(dir);
  const temp = join(
    dir,
    `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
  chmodSync(file, 0o600);
}

function loadPassword(): LoadedPassword {
  if (PASSWORD_ENV) {
    return {
      password: PASSWORD_ENV,
      source: "HERDR_WEB_PASSWORD",
      display: "from HERDR_WEB_PASSWORD",
      generated: false,
    };
  }

  secureDir(dirname(PASSWORD_FILE));
  const stored = readSecret(PASSWORD_FILE);
  if (stored) {
    return {
      password: stored,
      source: PASSWORD_FILE,
      display: stored,
      generated: false,
    };
  }

  const password = generatePassword();
  writeSecret(PASSWORD_FILE, `${password}\n`);
  return {
    password,
    source: PASSWORD_FILE,
    display: password,
    generated: true,
  };
}

const loaded = loadPassword();
const expectedHash = createHash("sha256").update(loaded.password).digest();

export const passwordInfo = {
  source: loaded.source,
  display: loaded.display,
  generated: loaded.generated,
};

export function checkPassword(input: string): boolean {
  const inputHash = createHash("sha256").update(input).digest();
  return timingSafeEqual(inputHash, expectedHash);
}

const SESSION_COOKIE = "herdr_session";
// A phone should be paired once, not asked again every time the server or the
// phone restarts.
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const sessions = new Map<string, number>();

function loadSessions(): void {
  try {
    const raw = readSecret(SESSIONS_FILE);
    if (!raw) return;
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return;
    const now = Date.now();
    for (const entry of data) {
      if (
        entry &&
        typeof entry === "object" &&
        "hash" in entry &&
        typeof entry.hash === "string" &&
        "exp" in entry &&
        typeof entry.exp === "number" &&
        entry.exp > now
      ) {
        sessions.set(entry.hash, entry.exp);
      }
    }
  } catch {}
}

function saveSessions(): void {
  try {
    const data = [...sessions].map(([hash, exp]) => ({ hash, exp }));
    writeSecret(SESSIONS_FILE, JSON.stringify(data));
  } catch {}
}

loadSessions();

export function createSession(): string {
  const token = randomBytes(32).toString("base64url");
  sessions.set(tokenHash(token), Date.now() + SESSION_TTL_MS);
  saveSessions();
  return token;
}

export function tokenFromRequest(req: Request): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;

  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function isAuthenticated(req: Request): boolean {
  return sessionValid(tokenFromRequest(req));
}

export function sessionValid(token: string | null): boolean {
  if (!token) return false;
  const hash = tokenHash(token);
  const expiry = sessions.get(hash);
  if (!expiry || expiry < Date.now()) {
    if (expiry) {
      sessions.delete(hash);
      saveSessions();
    }
    return false;
  }
  return true;
}

export function deleteSession(req: Request): void {
  const token = tokenFromRequest(req);
  if (token) {
    sessions.delete(tokenHash(token));
    saveSessions();
  }
}

export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

interface LoginAttempt {
  failures: number;
  until: number;
}

const MAX_FAILURES = 8;
const LOCK_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS_ENTRIES = 4096;
const attempts = new Map<string, LoginAttempt>();

function pruneAttempts(now: number): void {
  if (attempts.size <= MAX_ATTEMPTS_ENTRIES) return;
  for (const [key, value] of attempts) {
    if (value.until < now) attempts.delete(key);
  }
  while (attempts.size > MAX_ATTEMPTS_ENTRIES) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
}

export function reserveLoginAttempt(ip: string): boolean {
  const now = Date.now();
  pruneAttempts(now);
  const attempt = attempts.get(ip);
  const failures = attempt && attempt.until >= now ? attempt.failures : 0;
  if (failures >= MAX_FAILURES) return false;
  attempts.set(ip, { failures: failures + 1, until: now + LOCK_MS });
  return true;
}

export function clearFailures(ip: string): void {
  attempts.delete(ip);
}

export function revokeAllSessions(): void {
  sessions.clear();
  saveSessions();
}
