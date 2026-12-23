# VoltRealm Hosting Guide

This guide hosts the game and the multiplayer relay together. One Node.js program serves the game page and the WebSocket relay on the same public address. Players on different networks can then join with one link.

- Game page: `https://<your-host>/`
- Relay for the browser game: `wss://<your-host>` (filled in automatically on the page)
- Health check: `https://<your-host>/health` returns JSON with `ok`, `players`, `clans`, and `maxPlayers`

The server keeps edits and clans in memory. It does not need a database. A restart or an idle sleep clears the edits and clans. Each player's own world still saves on their device.

---

## 1. Build the deploy bundle

Run this in the project folder. It builds the game and writes a small `deploy/` folder with everything a host needs:

```bash
npm install
npm run build
npm run pack:deploy
```

`deploy/` contains:

- `dist/` - the built game (HTML, JS, CSS, WASM)
- `server/multiplayer.cjs` - static file server + WebSocket relay + clan logic
- `package.json`, `package-lock.json` - production dependencies (`ws`)
- `Dockerfile`, `.dockerignore` - container image for hosts that build Docker
- `compose.yaml`, `Caddyfile`, `.env.example` - Docker Compose stack with Caddy (HTTPS + WebSocket proxy)
- `tools/smoke-test.mjs` - pre-cutover test for page, files, relay, chat, and clans
- `render.yaml` - Render Blueprint
- `HOSTING.md` - this guide
- `ORACLE.md` - step-by-step guide for an Oracle Cloud Always Free VM with Docker and Caddy

Do not upload `node_modules/`, `engine/target/`, or `android/`. The bundle does not include them.

Run `npm run pack:deploy` again whenever you change the game or the server. It replaces the generated files in `deploy/` and keeps `deploy/.git` and `deploy/node_modules`, so an existing deploy repository or local test install is not lost.

### Test the bundle on this computer first

```bash
cd deploy
npm ci --omit=dev
npm start
```

Open `http://localhost:4174`. Check `http://localhost:4174/health`. The server uses `PORT` (default `4174`) and listens on `0.0.0.0`, so other devices on the same Wi-Fi can use `http://<your-lan-ip>:4174`.

---

## 2. Put it online

Pick one option. Option A is the fastest from this computer. Option B is free and stays up at a public URL. Option C uses your own server.

### Option A: Railway (direct upload, no Git needed)

Railway runs the Dockerfile in the bundle. It builds and starts the server, then gives you a public HTTPS URL.

1. Build the bundle (section 1).
2. Run these commands:

```bash
cd deploy
npx @railway/cli login
npx @railway/cli init --name voltrealm
npx @railway/cli up
npx @railway/cli domain
```

3. `login` opens a browser. Sign in or create a free account, then return to the terminal.
4. `up` uploads `deploy/`, builds the Docker image, and deploys it. Wait for the build to finish.
5. `domain` prints a public URL such as `https://voltrealm-production-xxxx.up.railway.app`.
6. Open that URL and check `https://<your-url>/health`.

Notes:

- Railway has a Free plan with a monthly usage credit and a 30-day trial for new accounts. Check current limits at `https://railway.com/pricing`. Free services sleep after 5 to 10 minutes without traffic and wake on the next request. Keep the credit limit in mind if you play every day.
- To update later: run `npm run build && npm run pack:deploy` in the source project, then `cd deploy && npx @railway/cli up`.
- `railway up` uses the `deploy/` folder as the upload root. It reads `deploy/.gitignore`, which excludes only `node_modules/`, so `dist/` is included.

### Option B: Render (free web service, needs a Git repo)

Render starts a free Node.js web service from a Git repository. The free plan does not need a credit card.

1. Build the bundle (section 1).
2. Put the **contents of `deploy/` at the root** of a GitHub, GitLab, or Bitbucket repository. `render.yaml`, `dist/`, `server/`, `package.json`, and `package-lock.json` must be at the repository root, not in a subfolder. For a new repository:

```bash
cd deploy
git init -b main
git add .
git commit -m "Deploy VoltRealm game and relay"
git remote add origin https://github.com/<your-account>/<your-repo>.git
git push -u origin main
```

If the repository already has a `main` branch with other files, push the bundle to a **new branch** instead. Do not overwrite `main`. Example:

```bash
cd deploy
git init -b deploy
git add .
git commit -m "Deploy VoltRealm game and relay"
git remote add origin https://github.com/<your-account>/<your-repo>.git
git push -u origin deploy
```

3. Open `https://dashboard.render.com`, choose **New > Blueprint**, and connect the repository. If you pushed to another branch, select that branch (for example `deploy`).
4. Render reads `render.yaml` and shows one free web service named `voltrealm`. Confirm it. Render installs `ws` (`npm ci --omit=dev`), starts `npm start`, and checks `/health`.
5. Wait until the service is **Live**. Its URL looks like `https://voltrealm-xxxx.onrender.com`. Open `https://<your-url>/health`.

#### This project's live Render service (already set up)

- Public link: `https://voltrealm.onrender.com`
- Health check: `https://voltrealm.onrender.com/health`
- Render service: `voltrealm` (ID `srv-dclpsluk1f9s738mach0`), Free plan, Frankfurt
- Source: `https://github.com/Solnivis/CubeHaven`, branch `deploy`. Render does not use `main`.
- Settings: runtime Node, `NODE_VERSION=20.19.2`, `MAX_PLAYERS=16`, build command `npm ci --omit=dev`, start command `npm start`, health check path `/health`.

To publish an update to this live service:

```bash
npm run build && npm run pack:deploy
cd deploy
git add -A
git commit -m "Update VoltRealm server"
git push
```

This service was created from the public repository URL, so a push does not start a deploy by itself. After you push, start the deploy from the Render Dashboard (**Manual Deploy > Deploy latest commit**) or with the Render CLI (install guide: `https://render.com/docs/cli`):

```bash
render deploys create srv-dclpsluk1f9s738mach0 --confirm --wait
```

Then open the health URL and confirm `"ok":true`. A restart clears the edits and clans that the server keeps in memory.

If you prefer to make the service by hand in the Render dashboard:

| Setting | Value |
| --- | --- |
| Type | Web Service |
| Language / runtime | Node |
| Region | Frankfurt (or one near your players) |
| Branch | `main` (or the branch you pushed, for example `deploy`) |
| Build command | `npm ci --omit=dev` |
| Start command | `npm start` |
| Health check path | `/health` |
| Plan | Free |
| Environment variables | `NODE_VERSION=20.19.2`, `MAX_PLAYERS=16` |

Notes:

- Free services spin down after 15 minutes without HTTP requests or WebSocket messages. The next visit takes about 1 minute to wake up. While players are connected, their movement messages keep the service awake.
- The free workspace has 750 instance hours per month. One service that never sleeps uses about 720-744 hours.
- Free instances have 0.1 CPU and 512 MB RAM. `render.yaml` sets `MAX_PLAYERS=16` for that reason. You can raise it up to `64` in `render.yaml` (or in the dashboard) if you accept more lag or use a paid instance. A paid instance or a VPS handles larger groups.
- Render restarts free services without warning, which clears server edits and clans. This is normal.
- When you connect the repository through the Render Dashboard (Option B above), every `git push` to the linked branch deploys again. The live service below was created from a public repository URL, so it needs the extra deploy command shown below.
- To update later: run `npm run build && npm run pack:deploy`, then commit and push the bundle from `deploy/`:

```bash
cd deploy
git add -A
git commit -m "Update VoltRealm server"
git push
```

### Option C: Your own VPS (Docker + HTTPS)

Use this for a server that never sleeps and does not depend on a free plan. You need a Linux server with Docker and SSH access. A domain name is strongly recommended so the game can use HTTPS and `wss://`.

For Oracle Cloud Always Free, follow the complete step-by-step guide in [ORACLE.md](ORACLE.md). It uses `compose.yaml`, `Caddyfile`, and `.env.example` from the bundle, and includes tests to run before switching players over.

Short version for other VPS providers:

1. Build the bundle on this computer (section 1).
2. Copy the bundle to the server:

```bash
scp -r deploy <user>@<server-ip>:/opt/voltrealm
```

3. On the server, build and start the container. This binds it to `127.0.0.1` only, so a web server (Caddy) can put HTTPS in front of it:

```bash
cd /opt/voltrealm
docker build -t voltrealm .
docker run -d --name voltrealm --restart unless-stopped -p 127.0.0.1:4174:4174 -e MAX_PLAYERS=64 voltrealm
curl http://127.0.0.1:4174/health
```

4. Point your domain (for example `play.example.com`) to the server's IP address with an `A` record.
5. Install Caddy on the server (`https://caddyserver.com/docs/install`). Put this in `/etc/caddy/Caddyfile`:

```caddyfile
play.example.com {
    reverse_proxy 127.0.0.1:4174
}
```

6. Reload Caddy: `sudo systemctl reload caddy`. Caddy gets a free TLS certificate and forwards both normal requests and WebSocket upgrades.
7. Open `https://play.example.com` and check `https://play.example.com/health`.

No domain yet? Run the container with `-p 4174:4174`, open TCP port 4174 in the firewall, and use `http://<server-ip>:4174`. The page then uses `ws://<server-ip>:4174`. HTTPS with a domain is safer and works better on phones.

To update later: copy the new `deploy/` to the server, then run `docker build -t voltrealm . && docker rm -f voltrealm` and the `docker run` command again.

> The Dockerfile is a standard Node 20 image. This workspace has no Docker, so it was not built here. Test it with the commands above before you share the link.

---

## 3. Tell players how to join

Send them the public link: `https://<your-host>/`.

1. Open the link in a browser.
2. Pick a world with the **same seed and game mode** as the group. Terrain is created on each device, so different seeds do not match.
3. Open the pause menu (**Esc**) and press **MULTIPLAYER**.
4. The **SERVER ADDRESS** field already shows `wss://<your-host>`. Type a player name and press **CONNECT**.
5. The player list, name tags, block changes, chat, and clans now work online.

For the Android app: the current signed APK does not include multiplayer. After you rebuild and install the APK, open pause > **MULTIPLAYER**, type `wss://<your-host>` in **SERVER ADDRESS** (the app cannot fill it in automatically), and press **CONNECT**.

A saved local server address such as `ws://127.0.0.1:4174` is ignored on the public site. The page fills in its own `wss://` address instead.

---

## 4. Server settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4174` | Port the server listens on. Render, Railway, and other hosts set this for you. Change it only when your host requires it. |
| `MAX_PLAYERS` | `64` | Maximum players in the lobby (minimum 2). Lower it on small free instances. Extras get "Server full". |

The relay speaks the existing binary protocol. The browser client and the Android client both connect to the root path (`/`) with `ws://` or `wss://`. No extra path is needed.

---

## 5. Limits and safety

- There are no accounts or passwords. Names are not unique, and anyone with the link can join. Share the link only with your players.
- The server is one shared lobby. It keeps clans and the last 20,000 block edits in memory only. A restart, deploy, crash, or free-plan sleep clears them.
- Each player's world, inventory, and local clan data save in their own browser or app storage. The server does not save worlds.
- All players must use the same seed and mode for matching terrain. The server does not send the world terrain, only edits, positions, chat, and clan data.
- **Members PvP** is a synced clan setting only. The game has no player-versus-player damage.
- Chat is not filtered or moderated. Messages are limited to 160 characters. Share the link with people you trust.
- The server fits small friend groups. The default limit is 64 connections, but a free 0.1-CPU host cannot handle 64 active players smoothly. Use `MAX_PLAYERS=12` to `16` on Render Free, or use a VPS for bigger groups.
- The server rejects bad frame sizes, long names, and out-of-range positions, but it has no anti-cheat. Clients report their own position, inventory, and block edits.

---

## 6. Troubleshooting

| Problem | Fix |
| --- | --- |
| Page shows "Not found" or a blank page | `dist/` is missing from the host. Run `npm run build && npm run pack:deploy` and upload or push the new `deploy/` contents. `dist/` must be at the repository or upload root. |
| `Connection timed out` | Open the `https://` page first. A sleeping free service takes about 1 minute to wake. Check that `https://<host>/health` returns `{"ok":true,...}`. |
| `WebSocket error. Check the server address.` | On an HTTPS page, the address must start with `wss://`. Type the page's own `wss://<host>` address in the field. The page replaces a saved `ws://127.0.0.1:...` or `ws://localhost:...` address by itself, but it keeps a saved address that points at another public host. |
| Page loads but the game is slow or players lag | Lower `MAX_PLAYERS`, or use a larger instance / VPS. Each player's position is sent about 30 times per second and relayed to every other player. |
| "Server full" on join | The lobby reached `MAX_PLAYERS`. Raise it or ask players to leave. |
| Server seems asleep every time we start | Normal on free plans. Keep one player connected during play. The next join after everyone leaves takes up to 1 minute. |
| Edits or clans disappeared | The server restarted or went to sleep, or a new deploy ran. Edits and clans live in memory only. |
| "That clan name is already used on this server." | Clan names are unique in the live lobby, ignoring case. Pick another name, or wait for the server to restart to clear old clans. |
| `npm ci` fails on the host | Upload `package.json` **and** `package-lock.json` together. Both are in `deploy/`. |
| New build is not visible | Confirm the deploy finished. Reload with Ctrl+F5. `index.html` is not cached, and hashed `assets/*` files update when `dist/` changes. |
| Phone browser connects, but the app does not | The app needs a rebuild to include multiplayer. Check that the app can reach the URL, and use `wss://<host>` for HTTPS sites. |

Check these URLs after every deploy:

```bash
curl https://<your-host>/health
curl -I https://<your-host>/
```

The first should return `"ok":true`. The second should return `200` with `content-type: text/html`.
