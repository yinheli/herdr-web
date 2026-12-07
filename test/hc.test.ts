import { describe, expect, test } from "bun:test";
import {
  formatHcError,
  type HcDetail,
  type HcTerminal,
  mergeTerminal,
  sortTerminals,
  type TerminalInfo,
  validId,
} from "../src/hc.ts";

describe("validId", () => {
  test("accepts local and machine-qualified addresses", () => {
    for (const id of ["abc", "a.b_c:d@e+f", "machine/terminal", "a:1/b-2"]) {
      expect(validId(id)).toBe(true);
    }
    expect(validId("a".repeat(128))).toBe(true);
  });

  test("rejects path tricks and junk", () => {
    for (const id of [
      "",
      "-abc",
      "a b",
      "a/b/c",
      "/abc",
      "abc/",
      ".",
      "..",
      "a/..",
      "a/./b",
      "a".repeat(129),
    ]) {
      expect(validId(id)).toBe(false);
    }
  });
});

describe("mergeTerminal", () => {
  test("uses list data when no detail is available", () => {
    const raw: HcTerminal = {
      address: "laptop/abc",
      agent: "claude",
      cwd: "/work",
      state: "idle",
      status: "working",
      turn: 2,
      where: "laptop",
    };
    expect(mergeTerminal(raw, null)).toEqual({
      id: "laptop/abc",
      agent: "claude",
      title: "",
      cwd: "/work",
      where: "laptop",
      state: "idle",
      status: "working",
      turn: 2,
      cols: 80,
      rows: 24,
      foreground: "",
      statusMs: 0,
      machine: "laptop",
    });
  });

  test("prefers structured detail fields", () => {
    const raw: HcTerminal = { address: "remote/two" };
    const detail: HcDetail = {
      address: "remote/two",
      cols: 120,
      rows: 40,
      title: "two",
      state: "working",
      status: { state: "blocked", app: "codex" },
      cwd: "/srv",
      foreground: { cwd: "/srv/app", name: "codex" },
      labels: { where: "build-box" },
      turn: 3,
      status_ms: 1500,
    };
    expect(mergeTerminal(raw, detail)).toEqual({
      id: "remote/two",
      agent: "codex",
      title: "two",
      cwd: "/srv/app",
      where: "build-box",
      state: "working",
      status: "blocked",
      turn: 3,
      cols: 120,
      rows: 40,
      foreground: "codex",
      statusMs: 1500,
      machine: "remote",
    });
  });

  test("accepts string statuses and finished fallback", () => {
    const detail: HcDetail = {
      address: "local/one",
      state: "finished",
      status: "error",
    };
    expect(mergeTerminal({ address: "local/one" }, detail).status).toBe("error");
    expect(
      mergeTerminal({ address: "local/one" }, { address: "local/one", state: "finished" })
        .status,
    ).toBe("finished");
    expect(
      mergeTerminal({ address: "solo" }, { address: "solo", cols: 0, rows: -1 }),
    ).toMatchObject({ cols: 80, rows: 24, machine: "" });
  });
});

describe("sortTerminals", () => {
  const terminal = (
    id: string,
    status: string,
    statusMs = 0,
  ): TerminalInfo => ({
    id,
    agent: "",
    title: "",
    cwd: "",
    where: "",
    state: "",
    status,
    turn: 0,
    cols: 80,
    rows: 24,
    foreground: "",
    statusMs,
    machine: "",
  });

  test("orders by urgency, then recency, then id", () => {
    const sorted = sortTerminals([
      terminal("idle", "idle"),
      terminal("finished", "finished"),
      terminal("working", "working"),
      terminal("done", "done"),
      terminal("error", "error"),
      terminal("blocked", "blocked"),
      terminal("unknown", "weird"),
      terminal("tie-b", "working", 10),
      terminal("tie-a", "working", 10),
    ]).map((t) => t.id);
    expect(sorted).toEqual([
      "blocked",
      "error",
      "done",
      "tie-a",
      "tie-b",
      "working",
      "idle",
      "finished",
      "unknown",
    ]);
  });
});

describe("formatHcError", () => {
  test("extracts structured hc errors", () => {
    expect(
      formatHcError('warning\n{"error":{"message":"boom","hint":"try again"}}'),
    ).toBe("boom (try again)");
    expect(formatHcError('{"error":{"message":"boom"}}')).toBe("boom");
  });

  test("falls back to trimmed text", () => {
    expect(formatHcError("  plain failure \n")).toBe("plain failure");
    expect(formatHcError("{not json}")).toBe("{not json}");
    expect(formatHcError("   ")).toBe("");
  });
});
