# pigateway

The one process on the Raspberry Pi that talks to the devices: ATEM switcher, PTZ cameras (VISCA and CGI), the AMX master, the Matrox Monarch HDX encoder (`/api/v1/encoder`, env `PIGATEWAY_ENCODER_*`), YouTube live status from pitube, PiVoice audio telemetry and activity-session lifecycle. Other services call its HTTP API and listen to its events (`GET /api/v1/events`, Server-Sent Events). Video processing stays in [pimatrix](https://github.com/jsilvanus/pimatrix); YouTube is [pitube](https://github.com/jsilvanus/pitube). Plan and phases: [docs/plan.md](docs/plan.md).

## Run

```sh
pnpm install
pnpm run build && pnpm start      # or: pnpm run dev
pnpm test
```

Needs Node 22 or newer (Node 24 on the Pi). `PIGATEWAY_MODE=simulation` (default) fakes the cameras, the ATEM (one M/E, two DSKs, aux), the Atlona matrix (with plausible starting routes) and the Monarch encoder, unless a real host is configured for that device; `production` talks to the hardware and requires `PIGATEWAY_API_KEY`.

## PiVoice telemetry

PiGateway listens for the binary PiVoice telemetry protocol on UDP `PIGATEWAY_PIVOICE_UDP_HOST` / `PIGATEWAY_PIVOICE_UDP_PORT` (defaults `0.0.0.0:3101`), separately from the HTTP API on port 3000. Set `PIGATEWAY_PIVOICE_ALLOWED_HOSTS` to a comma-separated list of sender IPs to restrict who can update telemetry.

The shared [protocol specification](docs/pivoice-telemetry.md) defines the packet. The v1 packet is 42 bytes: a 20-byte header and a 22-byte snapshot payload. It uses big-endian integers, magic `PV`, version 1, type `0x01` for capture snapshots and type `0x02` for completed health/status polls. PiVoice sends periodic snapshots only while capturing, and no idle heartbeat packets. A valid packet refreshes the six-second TTL; when it expires, the gateway marks the retained snapshot stale rather than erasing it. `lastPollAt` records the last completed poll. Invalid packets and packets from disallowed IPs do not update state.

Latest state is included in `GET /api/v1/status` under `pivoice`; the same state is emitted as the `pivoice` event on `GET /api/v1/events`. State is held in memory. The sample format is `unknown` until PiVoice can report the negotiated ALSA input format rather than assuming it.

## FreeD camera tracking telemetry

PiGateway hosts the incoming UDP listener for the standard **FreeD D1 protocol** (29-byte camera tracking datagrams containing pan, tilt, roll, XYZ positions, zoom and focus). By default, it listens on UDP port `40000` (`PIGATEWAY_FREED_UDP_PORT`, default host `0.0.0.0`). Set `PIGATEWAY_FREED_ALLOWED_HOSTS` to restrict sender IPs.

Incoming tracking datagrams are validated via FreeD checksum verification and decoded into metric/degree telemetry:
- Pan, Tilt, Roll in degrees
- X, Y, Z positions in millimetres
- Optical zoom and focus positions

The decoded telemetry is broadcast live on Server-Sent Events (`GET /api/v1/events`, event type `freed`) and returned on `GET /api/v1/cameras/:cameraId/freed`. Direct camera controls can also be coordinated with the standalone **`picam`** service via `PIGATEWAY_PICAM_API_URL`.

## PiVoice activity sessions

Set `PIGATEWAY_PIVOICE_API_URL` (for example `http://127.0.0.1:3106`) and `PIGATEWAY_PIVOICE_API_TOKEN` to the PiVoice control API and its bearer token. PiGateway observes speech/music classifications over UDP, asks PiVoice to open a live Auditor session, and owns the idle-close timer. PiVoice sends its rolling PCM pre-roll to Auditor; neither audio nor PCM passes through PiGateway. `PIGATEWAY_PIVOICE_IDLE_CLOSE_SECONDS` defaults to 15 seconds; `0` disables automatic close. Read or change the setting with `GET /api/v1/activity/idle-close` and `PUT /api/v1/activity/idle-close` using `{"idleCloseSeconds":30}`. Current coordinator state is included in `/api/v1/status` and emitted as `pivoice-activity` events.

## Endpoints

`GET /health`, `GET /api/v1/status`, `GET /api/v1/ecosystem`, `POST /api/v1/ecosystem/probe`, `GET /api/v1/events`, `/api/v1/atem/*`, `/api/v1/cameras/*`, `/api/v1/activity/idle-close`, `/api/v1/pipgm/*` (piprogram), `/api/v1/rules/*` (event rules, only with `PIGATEWAY_RULES_DIR` set).

## piprogram proxy and playlists

`PIGATEWAY_PIPROGRAM_API_URL` and `PIGATEWAY_PIPROGRAM_API_KEY` point at piprogram 1.0; the gateway forwards `/api/v1/pipgm/*` and holds the key, so browsers never see it. Playlist routes:

| Route | LAN UI | Relay UI |
|---|---|---|
| `GET pipelines/:id/playlist/steps`, `GET playlists`, `GET playlists/:id` | yes | yes |
| `POST pipelines/:id/playlist/load`, `control`, `ftb`, playlist add and remove, audio `stop` and `kill` | yes | yes |
| `PUT pipelines/:id/playlist/order`, `POST pipelines/:id/playlist/save`, `POST playlists` (import), `POST playlists/generate`, `PUT` and `DELETE playlists/:id` | yes | no (`setup`) |

Runtime switches of piprogram pass through too: `GET/PUT /api/v1/pipgm/publish` (PiPGM1-3 to MediaMTX), `GET/PUT /api/v1/pipgm/local-audio`, `GET/PUT /api/v1/pipgm/audio/sound-output`, `POST /api/v1/pipgm/audio/speak` and `/speak/stop`. All are off until switched on. `PUT /api/v1/pipgm/publish {feeds:{PiPGM2:true}}` starts or stops one feed's publishing to MediaMTX (the relay may read and set it, so picontrol can switch feeds from outside); speak, local-audio and sound-output are LAN only. `PUT /api/v1/pipgm/audio/sound-output/forwarding {"enabled":true}` makes the gateway ask pimatrix (`GET /api/v1/sound-output`) which Pi HDMI reaches the PA and tell piprogram on every matrix change and every 10 s; off by default, it only reports and plays nothing.

The relay can therefore read, load a saved playlist onto a feed and control it, but cannot change what is stored or reorder the running order. The rules live in `UI_ROUTES` (`src/ui/ui-listener.ts`) and are tested in `tests/pipgm-piprogram-1.test.ts`.

## Ecosystem discovery & in-use plugin tracking

PiGateway tracks availability and in-use status of all Pi ecosystem services (`pisound`, `pivoice`, `pitube`, `pitally`, `pimatrix`, `piprogram`, `picanva`, `auditor`, `radioRelay`, and attached devices like ATEM, encoder, and cameras).
- `GET /api/v1/status` includes `ecosystem`, `activePlugins` (list of active plugin IDs), and `inUseTabs` (list of active UI tabs, e.g. `["sound", "voice", "youtube", "tally", "atem"]`). Browser interfaces like `picontrol` can inspect `inUseTabs` to selectively render only the tabs that are currently active in the venue.
- `GET /api/v1/ecosystem` returns detailed status per component.
- `POST /api/v1/ecosystem/probe` actively triggers an immediate health probe of all endpoints.
- Real-time changes are emitted as `ecosystem` events on `GET /api/v1/events` (SSE).
- If PiSound is not active or enabled (`PIGATEWAY_PISOUND_ENABLED=false` or auto-probe fails), PiGateway skips binding the PiSound UDP telemetry listener on port 3102. If PiSound comes online later, the listener is started dynamically.

## API description and CLI

[openapi/openapi.json](openapi/openapi.json) describes the HTTP endpoints; a test fails when it and the served routes differ. `bin/pigateway.mjs` (also installed as `pigateway`) builds one command per operation from that file at run time, with no dependencies.

## Event rules

Rules let the gateway react to its own event bus ("when this has been true for N seconds, do that"), with conditions, time windows, cooldowns and temporary disables. They are JSON files in `PIGATEWAY_RULES_DIR`; the feature is off when that is unset. New rules are `dry` and nothing that touches devices runs unless `PIGATEWAY_RULES_ACT=on`, the rule is `live` and armed. Sound is never a rule action. Every Pi app works without it. Full format, rights, CLI and rollout: [docs/event-rules.md](docs/event-rules.md). Sample rules: [docs/examples/rules](docs/examples/rules/).

## AMX

The gateway listens for the AMX on `PIGATEWAY_AMX_TCP_PORT` (6600) and speaks the same line protocol pimatrix did. `CAM`, `DEV`, `PING` and the camera and Atlona parts of `STATUS:ALL` are answered here. `SOURCE`, `OUTPUT`, `QUICK` and `PROGRAM` are forwarded to pimatrix's own AMX listener (`PIGATEWAY_VIDEO_AMX_HOST/PORT`), so the AMX program does not change. Atlona routing (`POST /api/v1/matrix/route`, plus `/api/v1/matrix` and `/matrix/lock`) is sent to the AMX master on 6501.

## Logging

JSON lines to stdout (journald). Level from `PIGATEWAY_LOG_LEVEL` (default `info`; `LOG_LEVEL` still works). Every line has `component` and, for notable moments, a stable `event`: `startup`, `shutting_down`, `uncaught_exception`, `device_connected`, `device_disconnected` (with `upMs`), `device_reconnect_scheduled`, `http_request`, `amx_command`.

Transcript and PiVoice session lifecycle (`component` `transcripts` and `pivoice`): `auditor_sse_start`, `auditor_sse_open`, `auditor_sse_error` (with `attempt`), `auditor_sse_reconnect` (with `waitMs`), `auditor_sse_close` (with `lifetimeMs`, `events`, `reason`), `auditor_sse_session_gone`, `auditor_sse_stop`, `pivoice_session_open`, `pivoice_session_start_failed` (with `failures`, `retryInMs`, `status`, `code`), `pivoice_session_closed`. Two warnings name a silent misconfiguration: `transcript_source_disabled` (at startup: delivery is `sse` but `PIGATEWAY_AUDITOR_URL` is unset) and `transcript_source_skipped` (a PiVoice session opened but the gateway does not follow the Auditor stream). Caption text is never logged.

**Recent lines over the API:** `GET /api/v1/logs?since=<seq>&limit=<1..1000>&level=<name>&component=<name>` returns the last lines kept in memory (`PIGATEWAY_LOG_TAIL_LINES`, default 2000), oldest first, with `last` to pass as `since` next time. Each line has `seq`, `time`, `level`, `component`, `event`, `msg` and the rest of its fields in `data`. Lines are already redacted, the same as stdout.

- HTTP audit: one line per request with method, route pattern, status, `durationMs` and source host. Writes at info, GETs at debug (errors always warn/error). No query string, headers or body.
- AMX: command name, sub-command and result code only, never arguments. PING/STATUS polls are debug.
- Never logged: transcript or caption text, names, tokens, stream keys, passwords (`src/log/redact.ts`, tested in `tests/log-redact.test.ts`).

```
journalctl --user -u pigateway -o cat | grep '"event":"device_'      # device state changes
journalctl --user -u pigateway -o cat | grep '"event":"shutting_down\|"event":"startup"'
journalctl --user -u pigateway -o cat | grep '"event":"amx_command"' | tail
```

## Configuration

See [.env.example](.env.example). Camera and ATEM addresses, MediaMTX push URLs, API key, LAN allow list, CORS origins.

## Tunnus OIDC Authentication & RBAC

PiGateway integrates with the parish Tunnus identity service (`https://kehitys.riihimaenseurakunta.fi/identity`) for OpenID Connect Bearer token authentication and role-based access control.

- **Client Registration**: `client_id: pigateway`, Public client (PKCE S256), allowed redirect URIs include `https://keskuskirkko.riihimaenseurakunta.fi/` and `http://localhost:8080/`.
- **Audience**: `pigateway` and `picontrol-mcp`.
- **Church Groups & RBAC**:
  - `parish/riihimaki/picontrol-admin`: Full administrative access (hardware, configuration, setup, playlist mutation, shutdown).
  - `parish/riihimaki/picontrol-operator`: Live control operations (cameras, ATEM, YouTube broadcast, matrix routing, audio, tally).
  - `parish/riihimaki/picontrol-viewer`: Read-only confidence monitoring (GET endpoints allowed; mutating POST/PUT/DELETE operations return 403 Forbidden).
  - `parish/riihimaki/canva-write` / `parish/riihimaki/canva-operate`: Canva graphic push and presentation integration.
- **picontrol UI Listeners**: Support login via Tunnus tokens (`POST /ui/api/login` with `{ token }`) or direct `Authorization: Bearer <jwt>` headers, mapping Tunnus groups automatically to session roles.

Unverified against the real ATEM and cameras since the code was moved from pimatrix; the tests use fakes.

---

## Access levels

Shared contract for the pi apps: `admin > setup > operate > content-creation > view` (piecosystem `docs/access-levels.md`). Each `/api/v1` route declares its level in `src/access/route-levels.ts`. Unlisted reads are view; unlisted writes are admin (fail closed).

- `PIGATEWAY_ACCESS_ENFORCE`: `off` (default, nothing changes), `log` (refusals are logged, requests still served), `on` (401 without a token, 403 with too low a level). Turn on only after the log is clean.
- A Tunnus Bearer token gets its level from its groups. `PIGATEWAY_API_KEY` counts as admin, so existing callers keep working.
- `PIGATEWAY_KEY_<LEVEL>` (`VIEW`, `CONTENT_CREATION`, `OPERATE`, `SETUP`, `ADMIN`): one static key per level for machine callers. A key never has more than one level.
- Hosts in `PIGATEWAY_AUTH_ALLOWED_HOSTS` still pass without a token. This stays until the operator PC has its own Tunnus identity.
- Outbound, per caller level: `PIGATEWAY_<APP>_KEY_<LEVEL>` (for example `PIGATEWAY_PISOUND_KEY_OPERATE`, `PIGATEWAY_PIRUNDOWN_DESIGNER_KEY_SETUP`) is the key pigateway sends to that app for a caller of that level. The app holds the same value in its own `<APP>_KEY_<LEVEL>`. Apps covered: pivoice, pisound, pitally, pitube, pimatrix, pigraphics, piprogram, pirundown-designer, pipoe, pistorage, piagent, pinotify, pitimer, piperception, pispace. Without a level key the app's old token is sent, as before.
- Pitimer gets `x-pi-actor`: a random ID per Tunnus subject, mapped inside pigateway (`PIGATEWAY_ACTOR_MAP_FILE` keeps the map across restarts). Names and e-mail addresses never leave pigateway.
- Timer create and edit need the relay's setup capability while enforcement is `on`. With enforcement off nothing changes.
- Unlisted routes are admin. A test fails if a registered route has no declared level.

## Pi Ecosystem Integration & Status Updates

This project is an integral component of the [Pi Production Ecosystem](file:///d:/piecosystem).

> [!IMPORTANT]
> Any changes to this repository's architectural role, API routes, communication protocols, exposed ports, dependencies, or runtime status **must be documented in the central `piecosystem` coordination repository** (`docs/projects-catalog.md` and `docs/inter-service-matrix.md`).
> Always verify cross-system health with `pnpm run status` in `D:\piecosystem`.

## Timing log and music events

**Timing log** (`src/timing-log.ts`, off by default; `PIGATEWAY_TIMING_LOG=1` starts it on). While on, pigateway writes a `timing {...}` line per event and keeps the last 1000 records (rate cap 10 per second; skipped ones are counted in `dropped`). It switches itself off after the TTL (1-1440 min, default 240). No record holds transcript text, only lengths and an 8-hex sha1 (`textHash`).

Stages: `transcript_in` (every transcript pushed or pulled from the auditor: `via`, `auditorSeq`, the raw `wallStart`/`wallEnd` strings, `receivedAt`, `accepted`, `rejectReason`, `gatewaySeq`), `transcript_out` (published to the bus: `gatewaySeq`, `auditorSeq`, `publishedAt`, `subscribers`), `auditor_sse` (open and close of each pull connection with `lifetimeMs`, `bytes`, `events` and `reason`; the close is always an info line too), and `sound_music`.

- `GET /api/v1/logging`, `PUT /api/v1/logging` `{ "timing": true, "ttlMinutes": 240 }`, `GET /api/v1/logging/timing?since=<ms>&limit=<n>`.
- `GET /api/v1/logging/chain` and `PUT /api/v1/logging/chain` do the same for pigateway, pivoice and pitube together. The apps are reached with `PIGATEWAY_PIVOICE_API_URL`/`TOKEN` and `PIGATEWAY_PITUBE_API_URL`/`TOKEN`. An app that is down is answered as `{"error": ...}`.
- CLI: `pigateway logging status|on [--ttl <min>]|off|timing [--since <ms>]`, `pigateway logging chain status|on|off`.

**Transcript field.** Each transcript on the bus carries `auditorSeq` (the auditor's own sequence number, or `null`). It is additive; the bus id (`<epoch>:<seq>`) is unchanged.

**Music events.** pivoice's music label (`classification` = `music`) becomes `sound.music` events on `/api/v1/events` (`types=sound.music`): `{ "state": "start" | "end", "at": <pivoice capture ms>, "confidence": <0..1 or null> }`. A new label must hold for `PIGATEWAY_SOUND_MUSIC_DEBOUNCE_MS` (default 1500) before it is sent; that drops flicker only. The minimum length before a music caption is sent is in pitube. The detector is a spectral heuristic, not a trained model. A silent or stale pivoice counts as "not music", so an open passage ends.

