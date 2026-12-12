# wasm build tests

Browser tests for the wasm build (wasmuks), run in headless Chromium through
Playwright. They need a built frontend:

```sh
cd web && ./export-go-data.sh && ./build-wasm.sh && npm run build
cd wasmtest && npm install
```

Chromium comes from Playwright (`npx playwright install chromium`); set
`CHROMIUM_PATH` to use another Chromium binary instead. If Playwright has no
build for the architecture, which is the case on a Raspberry Pi, the system
browser (`/usr/bin/chromium` and friends) is used automatically.

## Startup smoke test

`smoke.mjs` serves `web/dist` and checks that the wasm backend initializes,
the login screen renders, `config.json` defaults are applied, a second tab is
refused by the Web Lock, and that with the server stopped a reload still
brings up the app from the service worker's cache:

```sh
node smoke.mjs
SMOKE_NO_CONFIG=1 node smoke.mjs   # without a config.json
```

## Logged-in test

`synapse.mjs` runs the app against a real homeserver. It registers two fresh
users, sets up encryption through the UI, and checks:

- live sync
- sending a message
- unread counts
- catch-up after a restart, with one room that got more new messages than the
  sync timeline limit
- logging out and logging in again with the recovery key

It needs a Synapse with `registration_shared_secret` set. A throwaway one is
enough:

```sh
python3 -m venv synvenv && synvenv/bin/pip install matrix-synapse
synvenv/bin/python -m synapse.app.homeserver --server-name localhost \
	--config-path homeserver.yaml --generate-config --report-stats=no
# set bind_addresses to ['127.0.0.1'] if the machine has no IPv6
synvenv/bin/python -m synapse.app.homeserver --config-path homeserver.yaml &
REG_SECRET="$(grep -m1 "^registration_shared_secret" homeserver.yaml | cut -d'"' -f2)" node synapse.mjs
```

`HS_URL` sets the homeserver, `http://127.0.0.1:8008` by default, and
`BIG_BACKLOG` sets how many messages the busy room gets, 150 by default.

## Crash test

`crash/run.mjs` kills a worker in the middle of SQLite write transactions on
the OPFS SAH pool, over and over, and runs `integrity_check` after each kill.
That is what a page reload, or iOS killing a backgrounded app, does to the
wasm build.

```sh
node crash/run.mjs 100                     # as the app opens the pool: survives
node crash/run.mjs 100 --no-preserve       # library default on a failed init: corrupt within tens of kills
node crash/run.mjs 100 --upstream-pragmas  # upstream gomuks' journal settings
SQLITE_WASM_DIST=/path/to/sqlite-wasm/dist node crash/run.mjs 100   # another sqlite-wasm build
```

Two things in the VFS used to break crash recovery, see "Surviving a killed
worker" in `docs/wasmuks.md`.

## Cold-start timing

`startup.mjs` serves `web/dist` and times a cold load: a fresh browser each
run, so neither the HTTP cache nor Chromium's compiled-code cache carries
anything over. It prints the phases on the way to a started backend and
counts how many times the wasm binary is fetched.

```sh
cd ../dist && find . -type f \( -name '*.wasm' -o -name '*.js' -o -name '*.css' -o -name '*.html' \) -exec gzip -9 -k {} + && cd ../wasmtest
node startup.mjs 3                    # as fast as the local disk
THROTTLE_MBPS=10 node startup.mjs 3   # roughly a phone on mobile data
```

Throttle it. Unthrottled, the 30 MB download is nearly free and the
measurement says nothing about the load a phone sees; at 10 Mbit the download
is around 85% of the time to a started backend.
