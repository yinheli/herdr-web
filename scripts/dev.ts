export {};

const children = [
  Bun.spawn(["bun", "run", "dev:api"], {
    stdout: "inherit",
    stderr: "inherit",
  }),
  Bun.spawn(["bun", "run", "dev:web"], {
    stdout: "inherit",
    stderr: "inherit",
  }),
];

const stop = (): void => {
  for (const child of children) {
    try {
      child.kill();
    } catch {}
  }
};

process.on("SIGINT", () => {
  stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stop();
  process.exit(0);
});

const codes = await Promise.race(children.map((child) => child.exited));
stop();
if (typeof codes === "number" && codes !== 0) process.exit(codes);
