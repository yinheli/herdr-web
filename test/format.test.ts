import { describe, expect, test } from "bun:test";
import {
  cleanTitle,
  metaLine,
  terminalTitle,
} from "../src/client/format";
import type { TerminalInfo } from "../src/client/types";

function info(overrides: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id: "t1",
    agent: "pi",
    title: "",
    cwd: "/work/app",
    where: "app / 1",
    state: "live",
    status: "idle",
    turn: 0,
    cols: 80,
    rows: 24,
    foreground: "pi",
    statusMs: 0,
    machine: "",
    ...overrides,
  };
}

describe("cleanTitle", () => {
  test("drops agent marks and the separator after them", () => {
    expect(cleanTitle("π - app")).toBe("app");
    expect(cleanTitle("π - task - app")).toBe("task - app");
    expect(cleanTitle("⠋ π - app")).toBe("app");
    expect(cleanTitle("› task")).toBe("task");
    expect(cleanTitle("π - ")).toBe("");
  });

  test("keeps ordinary titles intact", () => {
    expect(cleanTitle("Fix login crash")).toBe("Fix login crash");
    expect(cleanTitle("a - b")).toBe("a - b");
  });
});

describe("terminalTitle", () => {
  test("pi workspace-only title falls back to the workspace", () => {
    expect(terminalTitle(info({ title: "π - app" }))).toBe("app");
  });

  test("pi named session shows the session name", () => {
    expect(terminalTitle(info({ title: "π - release prep - app" }))).toBe(
      "release prep",
    );
  });

  test("other agent titles are preserved", () => {
    expect(
      terminalTitle(
        info({
          agent: "claude",
          title: "Fix the scrolling bug - app",
          cwd: "/work/app",
        }),
      ),
    ).toBe("Fix the scrolling bug - app");
  });

  test("empty title falls back to workspace then agent", () => {
    expect(terminalTitle(info({ title: "" }))).toBe("app");
    expect(terminalTitle(info({ title: "", cwd: "" }))).toBe("pi");
  });
});

describe("metaLine", () => {
  test("includes agent and where without repeating the workspace", () => {
    expect(metaLine(info({ title: "π - app" }))).toBe("pi · app / 1");
  });
});
