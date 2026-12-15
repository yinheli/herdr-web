import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full, base)));
    else files.push(relative(base, full).split("\\").join("/"));
  }
  return files.sort();
}

const SW_RUNTIME = `
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("herdr-") && key !== VERSION)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(VERSION).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        .catch(() =>
          caches.match("/").then((cached) => cached || caches.match("/index.html")),
        ),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            void caches
              .open(VERSION)
              .then((cache) => cache.put(request, response.clone()));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
`;

function serviceWorkerPlugin(): Plugin {
  let outDir = "";
  return {
    name: "herdr-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const files = await listFiles(outDir);
      const shell = [
        "/",
        ...files.filter((file) => file !== "sw.js").map((file) => `/${file}`),
      ];
      const hash = createHash("sha256");
      for (const asset of shell) {
        hash.update(asset);
        const file = asset === "/" ? "index.html" : asset.slice(1);
        try {
          hash.update(await readFile(join(outDir, file)));
        } catch {}
      }
      const version = `herdr-${hash.digest("hex").slice(0, 10)}`;
      const source =
        `const VERSION = ${JSON.stringify(version)};\n` +
        `const SHELL = ${JSON.stringify(shell, null, 2)};\n` +
        SW_RUNTIME;
      await writeFile(join(outDir, "sw.js"), source);
    },
  };
}

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      // Keep the browser Host header so the API's same-origin check matches.
      "/api": {
        target: "http://127.0.0.1:8787",
      },
    },
  },
  plugins: [serviceWorkerPlugin()],
});
