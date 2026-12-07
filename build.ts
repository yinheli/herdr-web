const minify = process.env.NODE_ENV !== "development";

export {};

const result = await Bun.build({
  entrypoints: ["./src/client.ts"],
  outdir: "./public",
  target: "browser",
  minify,
  naming: "app.[ext]",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await Bun.write(
  "./public/xterm.css",
  Bun.file("./node_modules/@xterm/xterm/css/xterm.css"),
);

console.log("built public/app.js");
