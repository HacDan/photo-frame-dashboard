# Home HQ dashboard

A Vite web app. `js/data.js` holds the demo data. The data-service page waits for live Home Assistant data before it draws. The static public demo keeps the demo data.

## Run it in Docker

Run the dashboard on a machine that stays on, such as a home server or NAS, on the same network as the frame and Home Assistant. The image holds no secrets and no family data. Do not use a laptop that sleeps as the always-on host.

1. `cp .env.example .env` and set `HA_URL`, `HA_TOKEN`, `HOMEHQ_KEY`, and `HOMEHQ_PUBLIC_HOST`. Generate the key with `openssl rand -hex 24`. Set `HOMEHQ_PUBLIC_HOST` to the address the frame will use: the Docker host's address on the frame's network (the frame VLAN). Set `HOMEHQ_BIND` to that same address to keep port 8787 off the other network; leave it empty to listen on all interfaces. For Immich family photos, also set `IMMICH_URL`.
2. `cp .data/family.example.json .data/family.json` and edit the people and calendars.
3. `npm run docker:secrets` (or `bash scripts/docker-secrets.sh`) writes `HA_TOKEN` and `HOMEHQ_KEY` to `secrets/ha_token` and `secrets/homehq_key`, Docker secrets. Neither value is printed. When `IMMICH_API_KEY` is set, it also writes `secrets/immich_api_key`; when Immich is off, it writes an empty file, because Compose needs the secret file to exist. When `PIHOLE_PASSWORD` is set, it writes `secrets/pihole_password`; when Pi-hole is off, it writes an empty file. Run it where `.env` is, or copy the files to the Docker host. The `secrets/` directory is mode 700 and git-ignored.
4. `docker compose up -d --build`. Build on the Docker host so the image matches its CPU. For a different CPU, build there or use `docker buildx build --platform linux/amd64 -t home-dashboard:local .`.
5. `docker compose ps` and `docker compose logs -f` show the state. The server prints the frame address with the key hidden.

The container listens on `0.0.0.0:8787` (or `HOMEHQ_PORT`). On the host, Docker publishes that port on `HOMEHQ_BIND` (all interfaces by default). It requires the access key for every request from outside the container. The health check runs inside the container. The access key, the Home Assistant token and the Immich API key are Docker secrets, mounted read-only at `/run/secrets/homehq_key`, `/run/secrets/ha_token` and `/run/secrets/immich_api_key`. The key is also in `.env` for the Vite proxy and frame helper; the token is also in `.env` for the native fallback and the secret helper. None of them is in the image, the compose file, or the container environment. The Docker host still needs `.env` for `HA_URL`, `HOMEHQ_KEY`, `HOMEHQ_PORT`, and `HOMEHQ_PUBLIC_HOST`. Keep Docker access to the host private.

The container runs as user `node` (uid 1000). Keep `.data/family.json` readable by that user. The container must reach `HA_URL`. If the URL uses a name that the container cannot resolve, use the Home Assistant IP address. The log says `Home Assistant: configured`; the first snapshot returns live data or a 502.

`.env`, `.data/`, and `secrets/` are git-ignored. Never commit them. If you change `HA_TOKEN` or `HOMEHQ_KEY`, edit `.env`, run `npm run docker:secrets`, and run `docker compose up -d --force-recreate`. If you change `HOMEHQ_KEY`, set the frame URL again. Updating an existing install that started before Immich? Run `npm run docker:secrets` first: Compose needs `secrets/immich_api_key`, and the script creates an empty file when Immich is off.

To stop it, run `docker compose down`.

## Run it in a Proxmox LXC

You can run the dashboard in an LXC on a Proxmox VE host. The app is one Node process, so the LXC runs it directly under systemd. This needs no Docker daemon, no nested container, and no port mapping. The Docker setup above still works; use one or the other.

Deploy over SSH to the container as root. The container needs internet for the first deploy, because setup installs Node and a few packages. After that, the dashboard and the frame need no internet. On the Mac, run `npm install` once so `npm run build` works.

1. If you do not have a container, create one from this folder:
   ```sh
   ssh root@<proxmox> 'VMID=120 LXC_IP=192.168.1.50/24 GATEWAY=192.168.1.1 bash -s' < deploy/proxmox/create-lxc.sh
   ```
   The create helper is optional. It makes a Debian container; the setup also works on Ubuntu 24.04. The defaults are 1 core, 512 MB RAM, and a 4 GB disk. Set `STORAGE` if the script cannot find storage for containers. Make sure your root SSH key works in the container; use `pct enter <vmid>` on the Proxmox host to add it.
2. Set `HOMEHQ_PUBLIC_HOST` in `.env` to the address that the frame can reach. Use the VLAN address when the frame is on that VLAN.
3. Deploy from this folder:
   ```sh
   LXC_SSH=root@<container> npm run deploy:proxmox
   ```
   The server listens only on `HOMEHQ_PUBLIC_HOST` by default. Pass `LXC_BIND=0.0.0.0` to listen on every interface, or another address to override.    The script builds `dist/`, copies it with `server/`, `.data/family.json`, `.env`, and the Immich key, starts the service, and checks `/api/health`. It prints the frame address with the key hidden. The deploy installs ImageMagick if it is missing; the server uses it to shrink live photos to the frame screen.
4. With the Display on USB, save the frame URL:
   ```sh
   scripts/frame-url.sh --set
   ```
   The script reads `HOMEHQ_PUBLIC_HOST` and `HOMEHQ_KEY` from `.env`, saves `http://<address>:<port>/?key=<key>` in the kiosk, and hides the key in its output.

The health check also shows the frame's memory use and photo count:

```sh
curl -s "http://<address>:8787/api/health?key=<key>"
```

The page posts a report every minute; `frame` is the last one. `photos` is the number of photos the frame holds, `heapMB` is its JavaScript memory, and `peakHeapMB` is the highest value since the data service started. This is not the total memory of the frame: the photos it decodes use memory outside JavaScript, so `images` and `imageMP` count the photos on screen and their megapixels, and `peakImageMP` is the highest value. `ageSec` is the age of the report. It falls to 2 seconds after a reload and rises to about 60 seconds before the next one; past 90 seconds, the frame has crashed or hangs. `server` shows the data service's own memory, its photo count, and the configured Immich batch.

`frameHistory.days` keeps one entry a day, for up to 120 days: the highest `peakHeapMB` and `peakImageMP` seen that day, the photo count, and the number of reports. It survives restarts and deploys. The server writes `frame-history.json` in `HOMEHQ_STATE_DIR`; the Proxmox deploy sets that to `/opt/home-dashboard/state`, outside the release. `frameHistory.savedAt` is the time of the last save, and `lastWriteError` says why a save failed, so a broken state directory is visible in the health output.

The data service also sends a Home Assistant notification in two cases: today's peak is at least 20 MB and 25% above the highest peak of the past week (once a day, and again if it later doubles), or the frame sends no report for 6 minutes. It sends one more when the frame returns. The memory alert needs two earlier days to compare with. `alerts` in the health output shows the service and the last result. Set `HOMEHQ_NOTIFY` to another `notify` service, and change the limits with `HOMEHQ_ALERT_JUMP_MB`, `HOMEHQ_ALERT_JUMP_PCT` and `HOMEHQ_ALERT_SILENT_MIN`. The defaults are in `.env.example`.

### Pause ad blocking

The Home control page has one button that turns off Pi-hole ad blocking on every configured Pi-hole. The pause uses Pi-hole's own timer, so it turns blocking back on by itself, even if the dashboard restarts. Tap the button again to turn blocking back on at once.

Set `PIHOLE_URLS` to the Pi-hole addresses, comma-separated, and `PIHOLE_PASSWORD` to an app password with `app_sudo` enabled. Use the same password on every host. In Pi-hole, use Settings → API → App password, and turn on "Allow app-password authenticated sessions to extend sudo". The admin password also works when 2FA is off. The button is hidden when these values are empty or the password is empty. All configured Pi-holes must answer; the button does nothing if one is down, because the other would still block ads. `HOMEHQ_PIHOLE_PAUSE_MIN` sets the pause length (1–60 minutes; default 5).

For Docker, `npm run docker:secrets` writes `PIHOLE_PASSWORD` to `secrets/pihole_password`; Compose mounts it as a secret. For a native or Proxmox run, put the password in `.env`.

Each deploy writes a release in `/opt/home-dashboard/releases`, points `current` at it, and keeps the last three. A release that fails its health check is moved to `/opt/home-dashboard/failed`, and the old release starts again when there is one. To roll back to the newest other release:

```sh
LXC_SSH=root@<container> npm run deploy:proxmox -- --rollback
```

The service runs as `homehq` with systemd hardening. `.env` is mode 600 and holds the Home Assistant token and the frame key. The Immich key is in `secrets/immich_api_key`, also mode 600. A Proxmox backup of the container includes those secrets, so keep the backups private.

For a frame-only VLAN, set `HOMEHQ_PUBLIC_HOST` to the container's VLAN address. The deploy binds to it by default, so the server listens only there. Pass `LXC_BIND` only to override that. If you turn on the Proxmox firewall for the container, allow TCP 8787 from the frame VLAN only.

If you want Docker inside the LXC, create it with `NESTING=1`, install Docker, and follow the Docker steps above. This adds the Docker daemon and needs nesting, so the direct setup is simpler.

## Develop

1. `npm install`
2. `docker compose up -d --build` for the data service.
3. `npm run dev`, then open <http://127.0.0.1:5173/>.

Vite proxies `/api` to the container and adds the access key from `.env`, so the dev page works without the key in its URL. If the container runs on another machine, set `HOMEHQ_DEV_API=http://<host>:8787` in the shell before `npm run dev`. `npm run build` writes `dist/`.

To run without Docker, stop the container and run `npm run api`. It uses `HOMEHQ_HOST` and `HOMEHQ_KEY` from `.env`; requests from `127.0.0.1` stay open.

## Show it on the frame

The frame must reach the Docker host on the home network. The data service needs a private access key, and the Docker host must stay awake.

1. Set `HOMEHQ_PUBLIC_HOST` in `.env` to the Docker host's LAN address. Reserve that address in the router so it does not change. Allow TCP 8787 (or `HOMEHQ_PORT`) through the Docker host's firewall. Start Docker, or the compose stack, at boot so the container comes back after a reboot. If this helper runs on a different machine from the Docker host, use the same `HOMEHQ_KEY` in that machine's `.env`.
2. Plug in the Display with a USB data cable, then run from `dashboard/`:
   ```sh
   scripts/frame-url.sh --set
   ```
   The script reads `.env` and saves `http://<host>:<port>/?key=<key>` in the kiosk. It hides the key in its output.
3. Open the live URL from another device on the same Wi-Fi to check it: a page without the key is refused.

The frame needs no internet access. It loads the page, fonts, scripts and pictures from the Docker host. NASA, Wikipedia and Immich requests go from the server, never from the frame. On a frame-only VLAN, set `HOMEHQ_PUBLIC_HOST` and `HOMEHQ_BIND` to the Docker host's address on that VLAN, use that IP in the frame URL (no DNS), and allow TCP 8787 from the frame VLAN. With `HOMEHQ_BIND` empty, the container listens on every host interface; in that case, block the port on networks where the frame should not reach it. If you attach the container directly to the frame VLAN (macvlan) so it has its own address there, use the container's VLAN address in `HOMEHQ_PUBLIC_HOST` and the frame URL; `HOMEHQ_BIND` then does not apply. Rerun `scripts/frame-url.sh --set` after you change the host address.

The page and API use plain HTTP on the home LAN, protected by the access key. The frame never receives the Home Assistant token; only the server uses it. Use this only on a network you trust, and change the key if it leaks. The kiosk saves the URL, including the key, so anyone with ADB on the frame can read it. If the Docker host sleeps, changes its LAN address, or the key changes, the frame cannot load the live page until you fix it and rerun the script.

## Build and publish

`npm run build` writes `dist/`. The Docker image builds it in a separate stage. `npm run deploy` deploys `dist/` to Cloudflare Workers. That site is public and has no data service, so it shows the demo data; do not put secrets in it.

## What is live

`js/live.js` replaces people, events, weather, lights, lock, cameras, the media player and the photo rotation. The photo rotation uses two pictures of the day: NASA's Astronomy Picture of the Day and the Wikipedia picture of the day. The server fetches them, holds the Home Assistant token away from the browser, and serves the images from `/api/photo/nasa` and `/api/photo/wikipedia`. The frame loads pictures only from the data service, so it needs no access to NASA or Wikipedia. The server keeps each picture for one hour and keeps the last good picture if a source is down. Set `NASA_API_KEY` in `.env` to use your own NASA API key; without it the server uses the shared `DEMO_KEY`, which is rate limited. `WIKI_LANG` sets the Wikipedia language (`en` by default).

Immich family photos join the same rotation. The server asks Immich for a random batch from the whole library (no album filter) every hour, then serves each preview image from `/api/immich/<id>`. The rotation shows three family photos between each picture of the day, uses the whole batch, then starts a new shuffle; the pictures of the day repeat through it. A family photo shows the date and time it was taken; a pair or collage shows the first photo's. When Immich is down, the server keeps the last good batch and the pictures of the day keep rotating; if no batch has ever loaded, it shows only the pictures of the day. The Immich address and API key stay on the server. Set `IMMICH_URL` in `.env`, and set `IMMICH_API_KEY` for `npm run docker:secrets` or write the key to `secrets/immich_api_key`. The key needs `asset.read` and `asset.view`; Immich before 1.138 needs `all`. Set `immich.count` in `.data/family.json` to change the batch size (default 20, maximum 60).

`js/live.js` replaces people, events, weather, lights, lock, cameras and the media player. Weather shows in Fahrenheit. The Home control page shows the real lights and lock and can switch them. Light groups are left out, so each member light gets its own tile. It also shows real camera snapshots and can play or pause the media player. Scenes still use demo data, as do chores and shopping until their sources are added. The Notes page is local to each display: its nine drawings are stored in `localStorage` and are not sent to the server or synced to other screens. Tap a note on the nine-note board to open it full screen; the board itself is view-only. Each build has a build id. The page checks for a newer build every minute and reloads itself after a deploy; it waits while a note is open, so a drawing is not lost. It also reloads once a night at 3 a.m. to clear memory, and that reload waits for an open note too. On a live page the Today screen hides the demo chores and shopping cards, and the prototype drawer and its tip stay off. The Chores and Shopping pages still show demo data, marked Demo, until those sources are added. The static public demo keeps the drawer and its tip.

Set the camera order and the media player in `.data/family.json`. `cameras` is a list of `camera.` entity ids, or objects with `entity_id` and `name`; if you leave it out, the dashboard shows the first four cameras that have a snapshot. `media_entity` is one `media_player.` entity id; if another player is playing, the card shows that one instead. If both keys are left out, the card uses what Home Assistant reports.

The browser loads snapshots from `/api/camera/<entity_id>` and artwork from `/api/media/art`, and play/pause goes through `/api/control`. The server holds the Home Assistant token for all of them. The camera and artwork URLs carry the dashboard access key in the query string, because an image tag cannot send a header; keep that key private, as you do for the frame URL. Snapshots refresh every 20 seconds. The Home control page shows the first two; the Cameras page shows every camera in the list, including the Ring front door. Tap a camera to enlarge it; the pane stays on until you open another page.

The container page waits for its first live snapshot. If it cannot load one, it shows a "No live data" screen with the time of the last try and a Try again button. It retries every minute. It does not show the demo family. After a good load, a failed refresh keeps the last data and shows a stale bar on every screen, with a Retry button. The screensaver uses the current weather, the next real event and the real lock state; if the weather entity is missing, it labels the gap instead of showing demo values as live.

The public Cloudflare demo is static, so it has no data service and still shows the demo data. Use the container URL for live data. The screensaver clock comes from the display's own clock; the kiosk recovers a frame clock that boots with the wrong date.
