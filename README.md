# Herdr Web

An app-level mobile client for [herdr-core](https://github.com/herdrdev/herdr-core).
It runs next to `hc`, keeps the desktop terminal untouched, and gives the phone
an Inbox-first experience: who needs you, in the real terminal, without the
app store.

No account, no cloud, no Google Play. Pair the phone once; the session lasts a
year and survives server restarts. Notifications and built-in dictation are
deliberately out of scope; use the phone's IME, including its voice input.

## Run

```sh
bun install
bun run start
```

`start` builds the frontend with Vite into `dist/` and serves it from the Bun
API server. On first start a password is generated at
`~/.config/herdr-web/password` (mode 0600) and printed with the LAN addresses.
Open one on the phone and tap Pair once.

For frontend work with hot reload:

```sh
bun run dev
```

This runs the Bun API on `:8787` and the Vite dev server on `:5173` (proxying
`/api` to the API). Open `http://<LAN-IP>:5173` on the phone. The production
build emits content-hashed assets and generates `dist/sw.js` with the matching
cache list, so there is no manual version bump to remember.

Frontend source lives in `src/client/` (`main.ts`, `inbox.ts`, `terminal.ts`,
`settings.ts`, plus small `api` / `dom` / `format` / `types` modules);
styles are imported through Vite from `src/client/style.css`.

Set a stable password if you like:

```sh
HERDR_WEB_PASSWORD='something-long' bun run start
```

### PWA install

The installable app, full-screen mode and offline shell require a secure
context: HTTPS or `localhost`. On a plain `http://LAN-IP` address the app still
works, but the browser will not install it. For the PWA layer, put it behind
Tailscale Serve, Caddy, nginx, or set `TLS_CERT` / `TLS_KEY`.

Once on HTTPS, use the Install button in the Inbox, or the browser's Add to
Home Screen. The service worker caches the shell; API calls are always live.

## What it does

- **Inbox** — every agent grouped as Needs you, Done, Working and Idle, with
  unread dots for finished work, pinning, full-text search across agent,
  folder, machine and id, and automatic refresh. No manual refresh button.
- **Swipe** — swipe a row right to pin/unpin, left to send Esc. Tapping opens
  the terminal.
- **Composer** — write a reply or command; it is sent as one paste + Enter. It
  uses the phone's native keyboard and IME; there is no app-level autocomplete
  that could capture secrets. The paperclip attaches images or files: they are
  uploaded with `hc put`, land beside the terminal (on its machine), and the
  destination path is pasted into the composer so a caption can be added
  before sending. iOS transcodes HEIC photos to JPEG for web uploads.
- **Images** — the terminal view renders sixel and iTerm2 inline images
  (`@xterm/addon-image`). In scrollback history, a line that is just one
  image path (e.g. a screenshot an agent wrote) renders as a tappable
  inline image; tapping opens it full-screen.
- **Terminal** — the exact xterm.js screen, Fit/Zoom, and a key bar
  (Esc, Tab, Ctrl+C, Enter, arrows, y/n). The terminal view is one native
  scroll container, so swiping and wheeling use the browser's own physics.
  In normal buffers, everything scrolled out of view is kept as real DOM
  history above the live screen, with selection and copy. Full-screen agents
  pin the live screen and use the same native scroll gesture to drive the
  app's own scrollable viewport with wheel reports. When the agent's layout is
  wider or taller than the screen, the view fits the agent to the viewport;
  **Wide** restores its original layout for diagrams and other wide output.
  Fitting is a normal resize of the shared terminal, so the agent lays itself
  out for the phone while this view is open; leaving the view restores its
  previous size.
- **Pair once** — the session cookie and hashed session store last a year and
  are written to `~/.config/herdr-web/sessions.json`, so a phone stays paired
  across server restarts.
- **Silent reconnect** — the Inbox retries without banners. The terminal
  reattaches on its own; the screen stays where it was.
- **PWA** — installable standalone shell, safe-area layout, app icon, offline
  shell and standalone display. On HTTP the UI is the same; install is disabled.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP(S) port |
| `HOST` | `0.0.0.0` | Bind address |
| `HERDR_WEB_PASSWORD` | generated | Login/pairing password |
| `HERDR_WEB_PASSWORD_FILE` | `~/.config/herdr-web/password` | Stored password |
| `HERDR_WEB_SESSIONS_FILE` | `~/.config/herdr-web/sessions.json` | Persistent paired devices |
| `HC_BIN` | `hc` | Path to the herdr-core CLI |
| `HC_SESSION` | `default` | herdr-core session (inherited by `hc`) |
| `TLS_CERT` / `TLS_KEY` | unset | Serve HTTPS directly |
| `HERDR_WEB_SECURE_COOKIE` | off | Set the cookie `Secure` behind a TLS proxy |
| `HERDR_WEB_ALLOWED_ORIGIN` | unset | Extra allowed login/logout origin |
| `HERDR_WEB_TRUST_PROXY` | off | Use the first `X-Forwarded-For` hop for login rate limiting |

## Checks

```sh
bun run check      # TypeScript
bun run build      # Vite bundle into dist/ + generated service worker
bun test           # unit and HTTP integration tests (fake hc)
bun run smoke      # auth, list, SSE, send/keys, PWA assets (real server + hc)
```

CI runs `check`, `build` and `test` on every push and pull request. The smoke
script needs a running server and the real `hc`, so it stays manual.

The UX benchmark used during the redesign measured the same phone jobs on the
old and new clients: old login + list + terminal + compose + send versus new
Inbox + one tap. The new path removes the terminal-read, compose, reconnect
and manual-refresh steps. The remaining floor is one gesture
per intent; a one-tap job cannot be made 100× faster, only removed.

## Security model

The server exposes observation and terminal input, but not new terminals, files
or a general command API:

- `GET /api/terminals` -> `hc ls` plus `hc get` details
- `GET /api/terminal?id=...` -> one terminal
- `GET /api/output?id=...&lines=...` -> `hc read` screen/scrollback
- `GET /api/image?path=...` -> read-only image files: extension allowlist,
  magic-byte sniffing, 20 MiB cap, `image/*` content type only
- `GET /api/stream?id=...` -> `hc attach` over SSE (terminal view)
- `POST /api/send` -> `hc send` (text + Enter)
- `POST /api/key` -> `hc keys` (named keys)
- `POST /api/put` -> multipart upload staged to a temp dir, then `hc put`
  beside the terminal; file names are sanitized, 20 MiB cap

There is no endpoint that calls `terminal.run`, `file.*` or `hc exec`. The
terminal is xterm.js. Anyone with the password can read and
operate every terminal visible to this core session, including remote machines.
Treat the password like shell access.

The web app runs on the machine that runs `hc`; the phone must reach it. Put it
behind HTTPS for anything beyond a trusted LAN. Plain HTTP exposes the password
and terminal output in transit.

Terminal font: JetBrains Mono Nerd Font Mono (subset), SIL Open Font License 1.1; see `public/fonts/OFL.txt`.
