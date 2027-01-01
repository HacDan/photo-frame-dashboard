# Home HQ dashboard

A Vite web app. `js/data.js` holds the demo data. The data-service page waits for live Home Assistant data before it draws. The static public demo keeps the demo data.

## Run it in Docker

Run the dashboard on a machine that stays on, such as a home server or NAS, on the same network as the frame and Home Assistant. The image holds no secrets and no family data. Do not use a laptop that sleeps as the always-on host.

1. `cp .env.example .env` and set `HA_URL`, `HA_TOKEN`, `HOMEHQ_KEY`, and `HOMEHQ_PUBLIC_HOST`. Generate the key with `openssl rand -hex 24`. Set `HOMEHQ_PUBLIC_HOST` to the address the frame will use: the Docker host's address on the frame's network (the frame VLAN). Set `HOMEHQ_BIND` to that same address to keep port 8787 off the other network; leave it empty to listen on all interfaces. For Immich family photos, also set `IMMICH_URL`.
2. `cp .data/family.example.json .data/family.json` and edit the people and calendars.
3. `npm run docker:secrets` (or `bash scripts/docker-secrets.sh`) writes `HA_TOKEN` and `HOMEHQ_KEY` to `secrets/ha_token` and `secrets/homehq_key`, Docker secrets. Neither value is printed. When `IMMICH_API_KEY` is set, it also writes `secrets/immich_api_key`; when Immich is off, it writes an empty file, because Compose needs the secret file to exist. When `PIHOLE_PASSWORD` is set, it writes `secrets/pihole_password`; when Pi-hole is off, it writes an empty file. Run it where `.env` is, or copy the files to the Docker host. The `secrets/` directory is mode 700 and git-ignored.
4. `docker compose up -d --build`. Build on the Docker host so the image matches its CPU. For a different CPU, build there or use `docker buildx build --platform linux/amd64 -t home-dashboard:local .`. Compose keeps the frame history and the dashboard-only shopping quantities in the `state` named volume at `/app/state`; `docker compose down` keeps it, and `docker compose down -v` deletes it.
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

The `push` block shows whether push is on, its connection state, the last event time, and the number of frame streams. `frameHistory.days` keeps one entry a day, for up to 120 days: the highest `peakHeapMB` and `peakImageMP` seen that day, the photo count, and the number of reports. It survives restarts and deploys. The server writes `frame-history.json` in `HOMEHQ_STATE_DIR`; the Proxmox deploy sets that to `/opt/home-dashboard/state`, outside the release. `frameHistory.savedAt` is the time of the last save, and `lastWriteError` says why a save failed, so a broken state directory is visible in the health output.

### Pause ad blocking

The Home control page has one button that turns off Pi-hole ad blocking on every configured Pi-hole. The pause uses Pi-hole's own timer, so it turns blocking back on by itself, even if the dashboard restarts. Tap the button again to turn blocking back on at once.

Set `PIHOLE_URLS` to the Pi-hole addresses, comma-separated, and `PIHOLE_PASSWORD` to an app password with `app_sudo` enabled. Use the same password on every host. In Pi-hole, use Settings → API → App password, and turn on "Allow app-password authenticated sessions to extend sudo". The admin password also works when 2FA is off. The button is hidden when these values are empty or the password is empty. All configured Pi-holes must answer; the button does nothing if one is down, because the other would still block ads. `HOMEHQ_PIHOLE_PAUSE_MIN` sets the pause length (1–60 minutes; default 5).

For Docker, `npm run docker:secrets` writes `PIHOLE_PASSWORD` to `secrets/pihole_password`; Compose mounts it as a secret. For a native or Proxmox run, put the password in `.env`.

### Home controls

The Home tab follows the Home 2.0 dashboard. It shows a house status row, lights and fans by room, routines, the nap timer, safety sensors, the house alarm, the front door and the media player. Switch lights are shown as lights; the bedroom fan outlet is a switch fan; `fan.tasmota` has a speed slider. Alarm modes come from the panel's supported features and need a one-second hold. Routines and the nap timer run Home Assistant scripts. The front door card shows the live camera, last activity, battery and chime switch.

Set the `home` block in `.data/family.json` to change the entities. The defaults match the Home 2.0 dashboard. `light_switches` and `fan_switches` are switch entities with names; `light_names` renames light entities; `fans` are fan entities; `alarm_entity` is the alarm panel; `routines` list `id`, `name`, `script` and `icon`; `nap_timer` and `nap_script` control the nap timer; `front_door` sets the camera, last activity, battery, chime and doorbell press event; `safety` sets the leak sensors and smoke detector list; `doors` sets the door sensors; `outside_lights` sets the outside light. The server accepts only the configured switches, fans, alarm, scripts and chime.

### Doorbell live view

When Home Assistant records a doorbell press, the frame opens a full-screen front-door live view. A press is a fresh ring on the configured doorbell press event (`home.front_door.doorbell`, default `event.front_door_ding`), or a fresh `ding` on the configured front-door last-activity sensor (`home.front_door.last_activity`, default `sensor.front_door_last_activity`). The sensor path keeps the view working when Ring's live push is down and Home Assistant only sees the press through polling. The view uses the configured front-door camera (`home.front_door.camera`, default `camera.front_door_live_view`), refreshes that snapshot every 3 seconds, and closes after 30 seconds or when **Dismiss** is tapped. Another press restarts the 30 seconds. Old restored timestamps, unchanged states, recovery of an old press and non-ring events are ignored. The view opens from any screen, including the screensaver and night screen. This uses camera snapshots, not a video stream. When the push stream is unavailable, a recent press in the snapshot still opens the view.

### Media and TV remote

The Media tab shows the two living room players, Living Room TV (`media_player.living_room_tv`) and Living Room Shield (`media_player.shield_2`). Both cards show the current title or app and artwork when Home Assistant has it, with a letter or TV fallback when it does not. The TV card has a source picker (from the player's `source_list`), a remote pad for Home, Back, arrows and OK, Play/Pause, Mute, Power and volume step buttons. The Shield card has a volume slider, Play/Pause, Mute and Power. The Shield uses `volume_set` because Google Cast accepts a level. The Roku TV accepts only volume steps and mute, so its card uses step buttons and never sends `volume_set`. Controls a player does not support are hidden or disabled. The Kitchen Display is not part of the dashboard. Set `media_players` in `.data/family.json` to change the list; each item has `entity_id`, `name` and an optional `remote`. The server accepts only these players, the Home tab's `media_entity`, and the configured TV remote; any other entity is refused. The Home tab media card still uses `media_entity` and never shows a player outside that allowlist.

### Chores

The Chores tab on a live page uses Home Assistant's `todo.chores` to-do list. The existing household automation keeps it in sync with `input_text.chores`, so chores added in either place show on the frame. Set `chores_todo` in `.data/family.json` to use another `todo` entity. The public demo keeps its sample routines and chores.

Tap a chore to check it off. Tap it again to put it back. Each finished chore earns 1 star for the person who did it. The tab shows a lane for each family member, a **Take turns** lane and an **Anyone** lane. Person lanes show their total stars and a Mon–Sun grid of this week's stars.

Use the person button on a chore to assign it to one person, **Take turns**, or **Anyone**. Take turns rotates through the people in `.data/family.json` order and advances when the chore is checked off. Undo on the same day puts the turn back. Anyone chores ask **Who did it?** when checked off; **Mark done without a star** records the chore with no star.

At the start of a new day (in the Home Assistant time zone), completed chores go back on the list when the dashboard syncs with Home Assistant. A chore completed in Home Assistant gives credit by its assignment: a person gets the star, Take turns gives the star to the current turn and advances, and Anyone earns no star. Undo in Home Assistant removes today's star.

Assignments, turns, stars, today's completions and 120 days of daily history live in `HOMEHQ_STATE_DIR/chores.json` (the Proxmox deploy uses `/opt/home-dashboard/state`). The server sends `/api/chores` `GET` to read the live view (including `items`, `stars`, `week`, `today` and `updated`) and `POST` with a JSON `action`: `setDone` (`id`, `done`, optional `by` for an Anyone chore) or `assign` (`id`, `assign` set to a person id, `rotate` or `any`). Changes send a `chores` event on `/api/events`. The Today chores card shows the live list and done count, and opens the Chores tab. If the chore list cannot load, the tab says so and offers **Try again**.

### Shared shopping list

The Shopping tab on a live page and the phone page use the built-in Home Assistant **Shopping list** as one shared list for the household. The household shops at two stores: **Grocery** and **Costco** in Colchester. Each item has a store tag, so the frame and phone show a tab for each store with its own filtered list, add box and checked items. The frame and phone also keep a separate area order for each store, because the two trips follow different routes.

Home Assistant stores the item names and checked state in the `Shopping list` to-do list (`todo.shopping_list`). The dashboard keeps quantities, item times and store tags in `HOMEHQ_STATE_DIR/shopping-qty.json`, and per-store area orders in `HOMEHQ_STATE_DIR/shopping-areas.json` (the Proxmox deploy uses `/opt/home-dashboard/state`). Quantities, store tags and store orders stay on the dashboard and do not show in Home Assistant. Items added in Home Assistant default to Grocery. The same item name can be on both store lists at once; adding an active item with the same name to the same store increases its quantity.

The frame and phone group items by store area. The default order is Produce, Bakery, Meat & Fish, Dairy & Eggs, Pantry, Frozen, Snacks, Household, then Other. Set `shopping_areas` in `.data/family.json` to set the default order for both stores. For example, `["Produce", "Dairy & Eggs", "Frozen", "Household"]` puts those areas first; areas you leave out follow in the default order. Use the area names from the list above; `Dairy` and `Meat` also work. Unknown area names are ignored, and the server logs a warning.

Use **Store order** on the frame or the phone page to change the order for the active store without editing files or redeploying. The server saves each store's order separately in `shopping-areas.json`, so it stays across restarts and deploys and shows on every open screen. Use **Reset to default**, then **Save order**, to put the `shopping_areas` order back for that store. `Other` is always last. Saving both stores at the default order removes the saved file.

In Home Assistant, add the built-in **Shopping list** integration: Settings → Devices & services → Add integration → Shopping list. If Home Assistant cannot read the list, `/api/shopping` returns an error and the screens keep the last list.

Anyone with the dashboard key can add an item to the active store, change the quantity, check an item off, add a checked item back, clear checked items for the active store, or undo the clear. Each active item has a small **→ Costco** or **→ Grocery** button that moves it to the other store; use it for items added in Home Assistant that belong on the Costco list. Adding a name that is already active in the same store increases its quantity. Adding the name of a checked item in the same store puts it back on the list with quantity 1. The list holds up to 300 items, and each quantity is 1 to 99.

Changes made in Home Assistant (the To-do list, the phone widget, or Assist voice) show on the frame and phone page at once. The server listens for Home Assistant's `shopping_list_updated` event on its push connection and reads the list again. When the push connection returns, it reads the list again. GET requests and the screens' normal polls also refresh the list, so a missed event does not stay on screen.

Family members can open the phone page at `http://<address>:<port>/shop?key=<key>` on a phone. It uses the same access key as the frame. The phone page shows the same store tabs, usual items and name suggestions as the frame, so common items take one tap on the active store. The frame and every open phone page update at once when anyone changes the list. The server sends the full list as a `shopping` event on `/api/events`, and polling stays as a backup. The server sends `/api/shopping` `GET` to read the list and `POST` with a JSON `action` to change it: `add` (`name`, optional `store`), `set` (`id`, and `done` and/or `qty`, or `delta` to step the quantity), `clearDone` (optional `store` to clear only that store; without `store` it clears all checked items), `restore` (`items` from the clear result), `setAreas` (`areas` and optional `store`), or `setStore` (`id`, `store`). The view includes `stores` with each store's `id`, `name`, `place`, `areas` and `defaultAreas`; the older top-level `areas` and `defaultAreas` hold the Grocery order. The phone page and `/shop.html` need the key, like the rest of the dashboard.

On each phone, install the Home Assistant Companion app and sign in with that person's own Home Assistant user. Add a To-do List widget for the `Shopping list` entity to the home screen. On iPhone, Settings → Companion app → Reminders Sync can link Apple Reminders to the list two-way (for example, a list named `Groceries`). Allow notification access on Android for live widget updates. Voice works through Assist: "Add milk to my shopping list". Quantities are only on the frame and phone page.

The Today shopping card shows the open item count for Grocery and Costco and the two newest items with their store names. Tapping it opens the Shopping tab.

If the old empty `todo.groceries` local to-do list still exists in Home Assistant, the dashboard does not use it. The shared list is `todo.shopping_list`.

### Tonight's dinner

The Today dinner card shows tonight's meal from the meal planner calendar. By default it reads `calendar.meal_planner`; set `meal_calendar` in `.data/family.json` to use another calendar in the `calendars` list. An event on that day whose title starts with `Dinner` or `Supper` wins over other events on the same day. A leading `Dinner:` or `Dinner -` prefix is removed from the displayed meal name. The card says the meal is not planned yet when there is no event. Meal-plan events stay out of the Next up banner and the person lanes, so the same dinner does not show twice. There is no cook field.

### Next up banner

The Today screen's top card shows the next event for the family. It uses the next timed event later today (ordered by leave-by time), then today's all-day events, then the next event in the coming week. It shows the event title, who it is for, and the live Home or Away status of each tracked person on the event. A timed event within 100 minutes shows a countdown; otherwise it shows its start time. An event with a travel time shows the leave-in or leave-by hint. Extra all-day events show as `+N more`. Tapping the card opens the event.

### Today photo

The Today photo tile opens the Photos tab on the same photo that is on the tile, with its date, time and place. It does not jump to another photo in the rotation. The next and previous buttons then continue through the photos normally.

### Calendar

The Calendar tab defaults to Day, which shows one labelled lane per person. The time grid runs 6 AM to 11 PM and expands to show events earlier or later that day, up to midnight. Upcoming shows the next seven days, grouped by day, with finished events hidden and all-day events first. Each event in Upcoming shows its time range and calendar name, and the event sheet shows dates, source calendar, location and notes. The other views are 3 Day, Week and Month. Set `name` and `color` on each entry in `calendars` in `.data/family.json`; the defaults match the Home 2.0 dashboard (Family, David, Rachael, Home, Bills, Birthdays, B School, C School, E School, Meals and Recurring). Adding events still works in demo mode only.

### Play Dance Mode

The Today screen has a Dance Mode button for the living room speaker. It plays Bluey's "Dance Mode" from Spotify on `media_player.living_room_home_mini`. The server calls Home Assistant; the browser never sees Spotify credentials.

The button uses Spotcast when it is installed. Spotcast can start the Spotify Cast app on an idle Google speaker, which the official Spotify integration cannot do. Install [Spotcast](https://github.com/Mincka/spotcast) through [HACS](https://hacs.xyz/), add a Spotify developer application, and complete its one-time Spotify login. Spotcast needs Spotify Premium. The Spotify application uses `https://my.home-assistant.io/redirect/oauth` as its redirect URI. Put its client ID and secret in Settings → Devices & services → Application credentials.

Without Spotcast, the button falls back to the official Spotify integration. It wakes the speaker, selects it as the source, and plays the track. The speaker must already be in the Spotify device list for that path.

Set the button in `.data/family.json`:

```json
"music_button": {
  "speaker_entity": "media_player.living_room_home_mini",
  "source": "Living Room speaker",
  "track": "spotify:track:34oa5y5p5SyWk7GfjdeNJY",
  "artist": "Bluey",
  "label": "Dance Mode"
}
```

`speaker_entity` is the Cast speaker. `source` is optional; it is the name in the Spotify device list. `track` must be a Spotify URI. The card shows "Spotify not set up" until Spotcast or the Spotify integration is ready. A tap while it is playing starts the song again.

Each deploy writes a release in `/opt/home-dashboard/releases`, points `current` at it, and keeps the last three. A release that fails its health check is moved to `/opt/home-dashboard/failed`, and the old release starts again when there is one. To roll back to the newest other release:

```sh
LXC_SSH=root@<container> npm run deploy:proxmox -- --rollback
```

The service runs as `homehq` with systemd hardening. `.env` is mode 600 and holds the Home Assistant token and the frame key. The Immich key is in `secrets/immich_api_key`, also mode 600. A Proxmox backup of the container includes those secrets, so keep the backups private.

For a frame-only VLAN, set `HOMEHQ_PUBLIC_HOST` to the container's VLAN address. The deploy binds to it by default, so the server listens only there. Pass `LXC_BIND` only to override that. If the router routes other networks to the VLAN, add a firewall rule in the container too: allow TCP 8787 from loopback and the frame subnet, and drop other sources. Save it in `/etc/nftables.conf` so it returns at boot. If you turn on the Proxmox firewall for the container, allow TCP 8787 from the frame VLAN only.

If you want Docker inside the LXC, create it with `NESTING=1`, install Docker, and follow the Docker steps above. This adds the Docker daemon and needs nesting, so the direct setup is simpler.

## Develop

1. `npm install`
2. `docker compose up -d --build` for the data service.
3. `npm run dev`, then open <http://127.0.0.1:5173/>.

Vite proxies `/api` to the container and adds the access key from `.env`, so the dev page works without the key in its URL. If the container runs on another machine, set `HOMEHQ_DEV_API=http://<host>:8787` in the shell before `npm run dev`. If the server accepts only the frame network, tunnel port 8787 over SSH first: `ssh -N -L 8787:172.16.10.210:8787 root@<container>` and set `HOMEHQ_DEV_API=http://127.0.0.1:8787`. `npm run build` writes `dist/`.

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

`npm run build` writes `dist/`. The Docker image builds it in a separate stage. `npm run deploy` deploys `dist/` to Cloudflare Workers. That site is public and has no data service, so it shows the demo data; do not put secrets in it. The deploy downloads Wrangler 4.145.0 on demand, so it is not part of `npm install`.

## What is live

`js/live.js` replaces people, events, weather, lights, lock, cameras, the media player and the photo rotation. In `.data/family.json`, set `"presence": false` on a person to hide that person from the Today presence list. The photo rotation uses two pictures of the day: NASA's Astronomy Picture of the Day and the Wikipedia picture of the day. The server fetches them, holds the Home Assistant token away from the browser, and serves the images from `/api/photo/nasa` and `/api/photo/wikipedia`. The frame loads pictures only from the data service, so it needs no access to NASA or Wikipedia. The server keeps each picture for one hour and keeps the last good picture if a source is down. Set `NASA_API_KEY` in `.env` to use your own NASA API key; without it the server uses the shared `DEMO_KEY`, which is rate limited. `WIKI_LANG` sets the Wikipedia language (`en` by default).

Immich family photos join the same rotation. The server asks Immich for a random batch from the whole library (no album filter) every hour, then serves each preview image from `/api/immich/<id>`. The rotation shows three family photos between each picture of the day, uses the whole batch, then starts a new shuffle; the pictures of the day repeat through it. A family photo shows the date and time it was taken; a pair or collage shows the first photo's. When Immich is down, the server keeps the last good batch and the pictures of the day keep rotating; if no batch has ever loaded, it shows only the pictures of the day. The Immich address and API key stay on the server. Set `IMMICH_URL` in `.env`, and set `IMMICH_API_KEY` for `npm run docker:secrets` or write the key to `secrets/immich_api_key`. The key needs `asset.read` and `asset.view`; Immich before 1.138 needs `all`. Set `immich.count` in `.data/family.json` to change the batch size (default 20, maximum 60).

`js/live.js` replaces people, events with their calendar names and colors, weather, lights, fans, locks, alarm, routines, nap timer, safety, front door, cameras, chores, tonight's dinner, the shared shopping list, the Home media card and the Media players. Weather shows in Fahrenheit. The Home control page shows the real lights, fans, locks, alarm, routines, nap timer, safety sensors, front door and media player, and can control them. Light groups are left out, so each member light gets its own tile. The alarm needs a one-second hold to change. It also shows the front door camera and can play or pause the Home media card. On a live page the Today chores card shows the live chore list, and the Chores tab shows the same list with assignments, stars and a weekly view. The Today shopping card and Shopping tab show the shared live list with separate Grocery and Costco views. The Notes page is local to each display: its nine drawings are stored in `localStorage` and are not sent to the server or synced to other screens. Tap a note on the nine-note board to open it full screen; the board itself is view-only. Each build has a build id. The page checks for a newer build every minute and reloads itself after a deploy; it waits while a note is open, so a drawing is not lost. It also reloads once a night at 3 a.m. to clear memory, and that reload waits for an open note too. A new snapshot loads every minute, after each control action, when a tap wakes the screen, and when you return to Today. When `HOMEHQ_PUSH` is on (the default), the server keeps a WebSocket to Home Assistant and a live update stream at `/api/events`. It listens for the entities the dashboard shows, including lights, locks, doors, chores, and calendar events. A change updates the snapshot and the stream tells the frame to load it. A change to the shared shopping list sends a `shopping` event with the full list, which the frame and phone pages apply at once. A chore change sends a `chores` event with the full chore view. The minute poll and the other refreshes stay as backup. If the Home Assistant connection drops, the server reconnects and reads `/api/states` again to catch up. If the frame stream drops, the frame reconnects and keeps polling. Set `HOMEHQ_PUSH=0` to turn push off and use polling only. Calendar push subscriptions need Home Assistant 2026.12 or newer; the server also refreshes calendars by REST every five minutes as a backup for integrations that do not announce outside edits. On a live page the prototype drawer and its tip stay off. The Chores page and the Shopping page use the shared live lists. The static public demo keeps the drawer and its tip, and keeps its sample chores and shopping list.

Set the camera order and the media player in `.data/family.json`. `cameras` is a list of `camera.` entity ids, or objects with `entity_id`, `name` and optional `featured: true`; if you leave it out, the dashboard shows the first four cameras that have a snapshot. `media_entity` is one `media_player.` entity id for the Home tab card; if another allowed player is playing, the card shows that one instead. `media_players` lists the Media tab players. If both keys are left out, the Home card uses what Home Assistant reports from the configured players.

The browser loads snapshots from `/api/camera/<entity_id>` and artwork from `/api/media/art`, and play/pause goes through `/api/control`. The server holds the Home Assistant token for all of them. The camera and artwork URLs carry the dashboard access key in the query string, because an image tag cannot send a header; keep that key private, as you do for the frame URL. The Cameras page refreshes snapshots every 20 seconds. The Home control page shows the front door camera; the Cameras page shows every camera in the list, including the Ring front door. With seven or eight cameras and one marked `featured: true`, the Cameras page fits them on one screen without scrolling: the featured camera is large on the left, the next two stack on the right, and the last four or five run across the bottom. If more than one is marked, the first one wins. The featured tile loads a 1024-wide snapshot. Other camera counts, or a list without a featured camera, use the three-column grid. Tap a camera to enlarge it; the pane stays on until you open another page.

The container page waits for its first live snapshot. If it cannot load one, it shows a "No live data" screen with the time of the last try and a Try again button. It retries every minute. It does not show the demo family. After a good load, a failed refresh keeps the last data and shows a stale bar on every screen, with a Retry button. The screensaver uses the current weather, the next real event and the real lock state; if the weather entity is missing, it labels the gap instead of showing demo values as live.

The public Cloudflare demo is static, so it has no data service and still shows the demo data. Use the container URL for live data. The screensaver clock comes from the display's own clock; the kiosk recovers a frame clock that boots with the wrong date.
