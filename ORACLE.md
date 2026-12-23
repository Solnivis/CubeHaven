# Moving VoltRealm to Oracle Cloud Always Free

This guide moves the game and relay from Render to an Oracle Cloud Always Free machine. It uses Docker and Caddy. The guide tests everything on the new machine **before** you switch players over. Keep Render live until the end.

Final setup:

- `app` container: the Node server with the game files and the WebSocket relay. It listens on internal port `4174` only. The internet cannot connect to port `4174`.
- `caddy` container: the public web server. It listens on ports `80` and `443`, gets a free HTTPS certificate for your domain, and forwards normal requests and WebSocket traffic to `app`.
- `compose.yaml`: starts both containers.
- `Caddyfile`: Caddy settings.
- `.env.example`: copy it to `.env` and edit `DOMAIN` and `MAX_PLAYERS`.

No world data moves. Each player's world saves on their device. Server edits and clans are in memory only.

---

## 0. What you need

- An Oracle Cloud account. Sign-up needs a card and a phone number for identity checks. Always Free resources do not charge you if you stay inside the free limits.
- An SSH key on this computer. You already have `~/.ssh/id_ed25519` and `~/.ssh/id_ed25519.pub`. You can use that key, or make a new one with `ssh-keygen -t ed25519 -f ~/.ssh/voltrealm_key`.
- Optional but strongly recommended: a domain name. Without a domain you can test with `http://<server-ip>`. For real players, use HTTPS (`https://` and `wss://`), because phones and browsers work better with it.

Allow about 30 minutes.

---

## 1. Create the Always Free VM in Oracle Cloud

1. Sign in at `https://cloud.oracle.com`. Pick the home region near your players. You cannot change the home region later.
2. Open the menu and go to **Compute > Instances**, then press **Create instance**.
3. Name it `voltrealm`.
4. Under **Image and shape**, press **Edit**:
   - **Image**: Canonical **Ubuntu 24.04**.
   - **Shape**: pick an **Always Free eligible** shape:
     - `VM.Standard.A1.Flex` (Arm): set **1 OCPU** and **6 GB memory** (or 2 OCPU / 12 GB, the full 2026 Always Free allowance). Arm capacity is often full. If it is not available, use the AMD micro.
     - `VM.Standard.E2.1.Micro` (AMD): 1/8 OCPU and 1 GB memory. This is enough for a small group with `MAX_PLAYERS` set to 16-32.
   - Do not pick a shape that is not marked **Always Free eligible**.
5. Under **Networking**, keep **Create VCN with internet connectivity** (the default). Make sure **Assign a public IPv4 address** is **Yes**.
6. Under **Add SSH keys**, choose **Paste public keys** and paste the output of this command from this computer:

```bash
cat ~/.ssh/id_ed25519.pub
```

7. Keep the default boot volume (about 50 GB, inside the free 200 GB).
8. Press **Create**. Wait until the instance shows **Running**, then copy its **Public IP address**.
9. Open the firewall in Oracle. On the instance page, open **Primary VNIC > Subnet > Security Lists > Default Security List** and press **Add Ingress Rules** for each row:

| Source CIDR | IP Protocol | Destination Port Range | Notes |
| --- | --- | --- | --- |
| `0.0.0.0/0` | TCP | `80` | HTTP + certificate check |
| `0.0.0.0/0` | TCP | `443` | HTTPS + WSS |
| `0.0.0.0/0` | UDP | `443` | Faster HTTPS (HTTP/3) |

Keep the existing SSH rule on port `22`. Do **not** open port `4174`.

10. Connect from this computer:

```bash
ssh -i ~/.ssh/id_ed25519 ubuntu@<SERVER_IP>
```

Use the key that matches the public key you pasted. The default user for Ubuntu images is `ubuntu`.

---

## 2. Prepare Ubuntu on the VM

These commands run on the VM.

### 2a. Add swap (needed for the 1 GB AMD micro)

```bash
free -h
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

On an Ampere machine with 6 GB or more, this is optional.

### 2b. Open ports 80 and 443 in Ubuntu

Oracle's Ubuntu images allow only SSH by default in their local firewall too. Open the ports and save the rules:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent
sudo netfilter-persistent save
```

If `-I INPUT 6` gives an index error, use `-I INPUT 1` instead. You need both firewalls open: the Oracle Security List from step 1 and these Ubuntu rules.

### 2c. Install Docker Engine and the Compose plugin

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"
newgrp docker
docker --version
docker compose version
```

If `docker` still says "permission denied", close the SSH session, reconnect, and run `docker ps` again.

---

## 3. Get the server files on the VM

The hosting bundle lives in the public GitHub repository on the `deploy` branch. It already contains `dist/`, `server/`, `Dockerfile`, `compose.yaml`, `Caddyfile`, `.env.example`, and this guide.

```bash
cd ~
git clone --branch deploy --single-branch https://github.com/Solnivis/CubeHaven.git voltrealm
cd voltrealm
ls -la
cp .env.example .env
nano .env
```

For the first IP test, set:

```dotenv
DOMAIN=:80
MAX_PLAYERS=32
```

Press **Ctrl+O**, then **Enter** to save, and **Ctrl+X** to exit. `DOMAIN=:80` makes Caddy serve plain HTTP on port 80, so you can test before you have a domain.

---

## 4. Start the game and relay

```bash
cd ~/voltrealm
docker compose up -d --build
docker compose ps
docker compose logs --tail=40 app caddy
curl -s http://127.0.0.1/health
```

The first build takes 1-3 minutes. Both `app` and `caddy` should show `Up` (app should be `healthy`). The last command should print JSON with `"ok":true`, for example:

```json
{"ok":true,"players":0,"clans":0,"maxPlayers":32}
```

The game is now reachable at `http://<SERVER_IP>/` from the internet. Port `4174` is not published, so `http://<SERVER_IP>:4174/health` should fail. That is correct.

---

## 5. Test before you switch players over

Render stays live during all of these tests.

### 5a. Automated smoke test

Run this from this computer in the project folder (`cubehaven-web`):

```bash
curl -sS http://<SERVER_IP>/health
node tools/smoke-test.mjs http://<SERVER_IP>
```

The smoke test checks the health endpoint, the game page, the JS, CSS, and WASM files, two players seeing each other, global chat, a temporary clan (create, invite, accept, clan chat, disband), and that both test players leave and the clan is removed. It sends no block edits, so it does not leave changes on the server. It should end with `18/18 checks passed`.

You can also run it from the VM without installing Node:

```bash
cd ~/voltrealm
docker run --rm --network host -v "$PWD/tools/smoke-test.mjs:/smoke-test.mjs:ro" node:20-bookworm-slim node --experimental-websocket /smoke-test.mjs http://127.0.0.1
```

### 5b. Manual game test from two networks

1. On a phone with Wi-Fi off (mobile data) and on a computer, open `http://<SERVER_IP>/`. Both must load through the internet.
2. On both, create or pick a world with the **same seed and game mode** (for example Creative, seed `42`).
3. On both, press **Esc** (or the pause button), press **MULTIPLAYER**, and check that **SERVER ADDRESS** shows `ws://<SERVER_IP>`. If the field shows another saved address, replace it with `ws://<SERVER_IP>`. Enter a player name and press **CONNECT**.
4. Check that each player sees the other player, name tag, and player list.
5. Break and place a block on one side. It must appear on the other side.
6. Send a global chat message.
7. Create a clan (needs 2 Iron Ingots) and invite the other player. Accept with **Y**. Check the `[CLAN]` tag and clan chat with **Tab**.
8. Disconnect one player. The other player must disappear from the list, and the local clan must still work offline.

If these pass, the new server is ready for a domain and HTTPS.

---

## 6. Add HTTPS with a domain

Skip this only if you are still testing with the IP address. Real players should use HTTPS.

1. At your DNS provider, add an **A** record for your domain (for example `play.example.com`) that points to `<SERVER_IP>`. Set TTL to 300 seconds if you can. Remove any `AAAA` record for that name. If you use Cloudflare, set the record to **DNS only** (gray cloud) first, so Caddy can get the certificate.
2. On the VM, edit `.env`:

```bash
cd ~/voltrealm
nano .env
```

Change `DOMAIN=:80` to your hostname:

```dotenv
DOMAIN=play.example.com
MAX_PLAYERS=32
```

3. Apply the change and watch Caddy get the certificate:

```bash
docker compose up -d
docker compose logs -f caddy
```

Wait for a line like `certificate obtained successfully`. Press **Ctrl+C** to stop the log view. If Caddy reports errors, see section 9.

4. Test from this computer:

```bash
curl -sS https://play.example.com/health
node tools/smoke-test.mjs https://play.example.com
```

`http://play.example.com` should redirect to `https://play.example.com` by itself.

5. Open `https://play.example.com` on two devices on different networks (phone on mobile data, computer on Wi-Fi). Press pause, then **MULTIPLAYER**. The **SERVER ADDRESS** field must show `wss://play.example.com`; if it shows an old saved address, replace it. Run the same manual checks as in step 5b.

For an `is-a.dev` name, open a pull request in the `is-a-dev/register` repository that sets an `A` record to `<SERVER_IP>` (or a `CNAME` if you use one) and wait for a maintainer to merge it.

---

## 7. Switch players over

Do this only after both automated and manual tests pass on the final HTTPS address.

1. Keep Render running at `https://voltrealm.onrender.com` as a fallback. Do not delete it yet.
2. Send players the new link (for example `https://play.example.com`).
3. Players who used the Render link before must do one small step: open pause > **MULTIPLAYER**, replace the saved **SERVER ADDRESS** with `wss://<new host>`, and press **CONNECT**. The game remembers the new address. The page on `onrender.com` still points to the old server.
4. If you move a domain that currently points to Render, change its DNS record to `<SERVER_IP>` and wait for the old DNS cache to expire. Remove the custom domain in Render after the move so only Oracle serves it. Players with `wss://<your-domain>` saved reach Oracle automatically after DNS updates.
5. Edits and clans on the Render server do not copy. Each player's world still saves on their own device, and local clans sync to the new server by name. A restart or cutover clears server-side edits and clans.
6. If something goes wrong, roll back: share the old Render link again, or point the domain back to Render (`CNAME` to `voltrealm.onrender.com`). Render still works.
7. After a few days with no problems, you can delete the Render service in the Render Dashboard or leave it as a sleeping backup.

---

## 8. Day-to-day on the Oracle VM

```bash
cd ~/voltrealm
docker compose ps                         # container status
docker compose logs --tail=100            # recent logs
docker compose logs -f app caddy          # follow logs (Ctrl+C to stop)
docker compose restart app                # restart only the game server
docker compose up -d --build              # rebuild and start after an update
docker compose down                       # stop containers (keeps Caddy certificates)
docker compose up -d                      # start again
curl -s https://play.example.com/health   # health check from the VM
```

To publish a game or server update:

1. On this computer, run `npm run build && npm run pack:deploy`.
2. Commit and push the changes in `deploy/` to the `deploy` branch.
3. On the VM: `cd ~/voltrealm && git pull && docker compose up -d --build`.
4. Run `node tools/smoke-test.mjs https://<your-host>` from this computer (or the Docker smoke test from step 5a).

A deploy or restart clears edits and clans kept in server memory. Each player's world still saves on their device.

System updates:

```bash
sudo apt-get update && sudo apt-get upgrade -y
sudo reboot   # only if the update asks for it
```

After a reboot, Docker starts the containers again because of `restart: unless-stopped`. Check `docker compose ps` and the health URL.

No game data needs a backup on the server. Caddy keeps its certificates in the `caddy_data` volume.

---

## 9. Troubleshooting

| Problem | Check and fix |
| --- | --- |
| SSH connection times out | Is the instance **Running**? Is the public IP correct? Does the Security List allow TCP 22? Check key permissions: `chmod 600 ~/.ssh/id_ed25519`. |
| `http://<SERVER_IP>/health` times out | Open TCP 80 in the Oracle Security List and in Ubuntu (`sudo iptables -L INPUT -n --line-numbers`). Check `docker compose ps`: both containers must be Up. |
| `docker: permission denied` | Run `newgrp docker`, or log out of SSH and log in again. |
| `DOMAIN is required` when running `docker compose` | You did not create `.env`. Run `cp .env.example .env` in `~/voltrealm` and edit it. |
| Caddy cannot get a certificate | Check that DNS points to `<SERVER_IP>` (`dig +short play.example.com`). Remove `AAAA` records. If you use Cloudflare, set the record to **DNS only** (gray cloud). Check that TCP 80 and 443 and UDP 443 are open in both firewalls. Then run `docker compose restart caddy` and check `docker compose logs caddy`. |
| `http://<IP>/` shows a redirect after you set a domain | Normal. Caddy sends HTTP to HTTPS. Use `https://<domain>`. |
| App container is unhealthy or keeps restarting | Check `docker compose logs app`. On a 1 GB machine, add swap, lower `MAX_PLAYERS`, and check `free -h` and `docker stats`. |
| Docker build is killed | The 1 GB AMD micro ran out of memory. Add swap (step 2a), run `docker compose build`, then `docker compose up -d`. |
| Browser says WebSocket error on the HTTPS site | The address must start with `wss://`. Reload the page so the field shows `wss://<domain>`, or type it. Run `node tools/smoke-test.mjs https://<domain>` to check the relay through Caddy. |
| Players still connect to the old Render server | Their browser saved the Render address. Open pause > **MULTIPLAYER**, set the new `wss://` address once, and press **CONNECT**. Send them the new link directly. |
| Server does not work after a VM reboot | Check `docker compose ps`. If containers are down, run `docker compose up -d` in `~/voltrealm`. Check that the Oracle Security List and Ubuntu iptables rules are still present. |

---

## 10. Limits and safety

- Oracle may reclaim an Always Free VM that stays idle for 7 days (CPU, network, and memory use all under 20%). A game that gets regular play is not idle, but check your instance now and then.
- Stay inside Always Free limits. Do not choose a paid shape or add paid storage. In December 2026 the Always Free Arm allowance is 2 OCPU and 12 GB total; the AMD allowance is two 1 GB micro VMs.
- Open only ports 80 and 443 (plus SSH 22, ideally limited to your own IP). Port 4174 stays private inside the Docker network.
- The game has no accounts or passwords. Anyone with the link can join. Share it with your players only.
- Server edits and clans are in memory only. A restart, reboot, deploy, or crash clears them. Worlds save per player on each device.
- Members PvP is only a synced setting. The game has no player-versus-player damage.
- The phone APK still needs a rebuild to include multiplayer, and phone players type `wss://<your-host>` by hand.
