# Event rules

Event rules let the gateway react to its own event bus: "when this has been true for N seconds, do that". A rule is a JSON document. Rules are additive. Every Pi app keeps working without pigateway, and nothing depends on a rule being present. Rules must never be the only path to anything critical.

Plan and status: [plans/event-rules-2026-12-14.md](plans/event-rules-2026-12-14.md). Sample rules: [examples/rules/](examples/rules/).

## Concepts

- **Trigger**: a list of bus event types (`youtube`, `pisound`, `pivoice`, `rundown`, ...). A rule is evaluated when one of them arrives, and again when a pending `for` timer or a window opening comes due.
- **Condition** (`when`): a tree of `all`, `any` and `not` over leaves. Each leaf compares one field to a value. No expressions, no code, no eval.
- **Time options**: `for`, `window`, `debounce`, `cooldown`, `rearm`, `staleAfter`.
- **Actions**: `then` runs when the rule fires, `else` runs when the condition recovers after it fired.
- **Mode**: `dry` (evaluates and audits, runs nothing) or `live`. New rules are `dry`.
- **Armed**: a second gate for the dangerous action classes (see [Gating](#gating)).

Three-valued logic: a leaf is `true`, `false` or `unknown`. A leaf is `unknown` when its source is missing or older than `staleAfter`. A rule fires only when the whole condition is `true`. `not` of `unknown` is `unknown`, so a dead feed never fires a rule, even one written as "not X".

## Rule JSON

Every field, with its default:

```json
{
  "id": "stream-down",
  "name": "Stream down during service",
  "enabled": true,
  "mode": "dry",
  "armed": false,
  "tags": ["service"],
  "trigger": { "events": ["youtube"] },
  "when": {
    "all": [
      { "field": "youtube.state", "op": "eq", "value": "offline" },
      { "field": "world.ceremony.loaded", "op": "eq", "value": true }
    ],
    "for": "20s"
  },
  "window": { "days": ["sun"], "from": "08:30", "to": "13:00", "tz": "Europe/Helsinki" },
  "cooldown": "10m",
  "debounce": "2s",
  "rearm": "on-false",
  "staleAfter": "90s",
  "then": [
    { "type": "notify", "contact": "<contact-slug>", "subject": "Stream is down", "body": "YouTube went offline at {{time}} ({{rule}})." }
  ],
  "else": []
}
```

| Field | Required | Default | Meaning |
|---|---|---|---|
| `id` | yes | | 1-64 characters of `a-z`, `0-9`, `-`. Also the file name (`<id>.json`). |
| `name` | no | the id | 1-120 characters. |
| `enabled` | no | `true` | Persisted on/off. A temporary disable is stored separately (see [Enable, disable and pitimer](#enable-disable-and-pitimer)). |
| `mode` | no | `"dry"` | `live` or `dry`. |
| `armed` | no | `false` | Allows `action` and `http` steps to run in a live rule. Only a LAN admin sets it. |
| `tags` | no | `[]` | Up to 20 tags, each `a-z`, `0-9`, `-`, up to 32 characters. Used by the tag routes. |
| `trigger.events` | yes | | 1-20 known event types, no duplicates. |
| `when` | yes | | Condition tree, optionally with `"for"` at the top (see below). At most 50 leaves and 8 levels deep. |
| `window` | no | none | `{ days, from, to, tz }`. Rule fires only inside it. |
| `cooldown` | no | `"0s"` | Minimum gap between two firings. |
| `debounce` | no | `"0s"` | Ignore event bursts shorter than this. |
| `rearm` | no | `"on-false"` | `on-false`: fire once per episode of true (default). `every-cooldown`: fire again each cooldown while the condition stays true. |
| `staleAfter` | no | none | A leaf whose source event is older than this is `unknown`. |
| `then` | yes | | 1-20 actions, at least one. |
| `else` | no | `[]` | Up to 20 actions run on recovery. |

### Conditions

```json
{ "all": [ <condition>, ... ] }
{ "any": [ <condition>, ... ] }
{ "not": <condition> }
{ "field": "youtube.state", "op": "eq", "value": "offline" }
```

Nesting is at most 8 levels. `all` and `any` need a non-empty list.

Ops:

| `op` | `value` | Meaning |
|---|---|---|
| `eq`, `ne` | string, number, boolean or null | equal / not equal |
| `gt`, `gte`, `lt`, `lte` | number or string | ordering; a type mismatch is `false` |
| `in` | non-empty array of scalars, up to 100 | the field equals one of them |
| `contains` | scalar | the field (a string or array) contains the value |
| `exists` | none (no `value` key) | the field is present |
| `matches` | regex string, up to 200 characters | the field matches a fixed regex |

### Field paths

Dotted paths, for example `youtube.state` or `world.ceremony.loaded`. Three forms:

- `<type>.<path>`: the triggering event when its type matches, otherwise the latest cached event of that type.
- `last.<type>.<path>`: always the latest cached event of that type, even when it is not the trigger.
- `world.<path>`: the derived world snapshot (speaker, zones, audio, rundown, subsystems).

Examples: `youtube.state` (values `live`, `offline`, `unknown`), `pivoice.stale`, `pisound.stale`, `last.pivoice.classification`, `world.ceremony.loaded`, `world.subsystems.pivoice`.

### Time options

- **`for`** (inside `when`, a duration such as `"20s"`, `"10m"`, `"2h"`): the condition must stay `true` for that long without interruption. Going `false` resets the timer. The gateway re-checks when the timer is due, so the rule fires without another event.
- **`window`**: `days` (`mon` to `sun`, unique, non-empty), `from` and `to` (`HH:MM`, 24 h, `from` earlier than `to`, no midnight wrap), `tz` (IANA name, default `Europe/Helsinki`). A fire that is due outside the window is suppressed and re-checked when the window opens.
- **`debounce`**: a burst of events shorter than this does not count as a change.
- **`cooldown`**: minimum time between two firings of one rule. A suppressed fire is re-checked when the cooldown ends.
- **`rearm`**: see the table above.
- **`staleAfter`**: if the source event for a leaf is older than this, the leaf is `unknown`. This stops a rule from acting on a cached value from a feed that has died. It does not turn silence into `true` (see [Silence](#detecting-silence)).

Each rule also has a loop guard: a rule never reacts to events its own actions produced, a chain of rule-made events stops at depth 3, and a rule that fires more than 6 times in a minute is tripped (disabled) and audited.

### Actions

| `type` | Fields | Runs when | Effect |
|---|---|---|---|
| `notify` | `contact`, `subject` (1-200), `body` (1-1000) | rule `live` | Sends an email through pinotify (`{channel:"email", contact, subject, text, trigger:"rule"}`; `body` goes in `text`) to the named contact slug (`[a-z0-9-]`, up to 64). `{{time}}` and `{{rule}}` are filled in. |
| `emit` | `data` (optional object) | rule `live` | Publishes a `rule` event on the bus (`ruleId`, `name`, `state`, `reason`, `at`, `actor`, `depth`, `detail`). Other consumers, such as picontrol, can react to it. |
| `rule` | `ruleId`, `enabled` (boolean), `for` (optional duration) | rule `live` | Enables or disables another rule. A rule cannot target itself. `for` makes a temporary disable that re-enables by itself. |
| `action` | `id` (for example `atem.cut`), `params` (optional object) | master switch on, rule `live`, rule `armed` | Runs an ActionRegistry action as actor `rule:<id>`. |
| `http` | `target`, `method`, `path`, `body` (optional object) | master switch on, rule `live`, rule `armed` | Calls a named target from `PIGATEWAY_RULES_HTTP_TARGETS`. The method and path must match one of the target's allow entries. |

`path` must start with `/`, contain no `://`, no `..`, no backslash and no whitespace.

There are no other action types. No audio action exists.

### Gating

| Action | Master switch `PIGATEWAY_RULES_ACT=on` | Mode `live` | Armed | Otherwise |
|---|---|---|---|---|
| `notify`, `emit`, `rule` | not needed | needed | not needed | `dry`: audited as `would-have-run`; nothing is sent |
| `action`, `http` | needed | needed | needed | audited as `blocked` with the reason (`master-off`, `not-live`, `not-armed`) |

In a `dry` rule nothing runs at all. The master switch defaults to `off`.

### Hard boundaries

- **Sound is never an action.** The validator rejects any `action` id starting with `pisound`, `sound`, `dsp`, `agc`, `soundweb` or `mixer`, and any `http` target or path containing `/dsp`, `/agc`, `pisound`, `sound`, `soundweb` or `mixer`. The engine repeats the check at run time. A rule cannot write to pisound, Soundweb, the mixer, mutes or routing.
- **Reading sound is fine.** `pisound.*` and `pivoice.*` are valid triggers and condition fields.
- **No audio actions.** There is no TTS and no test tone.
- **Edits are LAN only**, and see [Rights](#rights).
- A rule action that fails is logged and counted. It never throws into the bus.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PIGATEWAY_RULES_DIR` | unset (rules off) | Directory for rule files, `rules-state.json` and `rules-audit.jsonl`. Created if missing. |
| `PIGATEWAY_RULES_ACT` | `off` | Master switch for `action` and `http` steps: `on` or `off`. Anything else stops the gateway at start. |
| `PIGATEWAY_RULES_HTTP_TARGETS` | unset | JSON object of named HTTP targets (see below). Invalid JSON disables all targets, with a log line. |

`PIGATEWAY_RULES_HTTP_TARGETS` example, with a loopback host and a private-network host:

```sh
PIGATEWAY_RULES_HTTP_TARGETS='{
  "local-helper": {
    "baseUrl": "http://127.0.0.1:3300",
    "token": "<bearer-token>",
    "allow": [ { "method": "POST", "pathPrefix": "/api/v1/timers/" } ]
  },
  "lan-service": {
    "baseUrl": "http://10.0.0.10:3400",
    "allow": [ { "method": "GET", "pathPrefix": "/api/v1/status" } ]
  }
}'
```

- Only `http` and `https` URLs are accepted, with no credentials in the URL.
- The host must be loopback (`127.0.0.0/8`, `localhost`, `::1`) or RFC 1918 private (`10/8`, `172.16/12`, `192.168/16`). A target with a public host is dropped and reported at start.
- `token` is sent as a bearer token. It is env-only: rule files never hold tokens.
- A target with a bad name, scheme, host or allow list is dropped. The others still load.
- A rule names a target, never a URL. A rule cannot reach an unlisted host or path.

Also read: `PIGATEWAY_URL` (CLI base URL, default `http://127.0.0.1:3000`) and `PIGATEWAY_API_KEY` (sent as `x-api-key`).

## Rights

| Right | Who holds it | Lets the holder |
|---|---|---|
| read | every caller of the gateway's reads (list, get, state, log, validate, test) | read rules and the audit log. Reads are open like the gateway's other reads. |
| operate | preset `@operator` (`rules:operate`) | enable and disable a rule, also off the LAN (through picontrol's PIN session). A disable is always allowed; an enable only for a rule that is just temporarily off. |
| write | group rights that name `rules:write` explicitly, and `@admin` | create, replace and delete rules, on the LAN only. |
| admin | `@admin` (`rules:admin`), and the gateway's admin group | set `mode: "live"` or `armed: true`. Also covers write and operate. |

- The API key holds every rules right when a caller presents it directly. A call that the picontrol UI listeners forward holds `rules:operate`, plus `rules:write` on the LAN listener, and `rules:admin` when the LAN listener marks it admin. The forward attaches the API key too, but that key grants nothing there, so a picontrol session off the LAN cannot write, and no UI session can set live without the admin flag.
- Map Tunnus groups with `PIGATEWAY_OIDC_GROUP_RIGHTS`, for example `<group>=rules:write`. Group names are the parish's own and stay in the deploy environment.
- **LAN only for edits.** Create, replace and delete need the caller on the LAN, the same decision as `dsp-caller.ts` (picontrol's LAN listener or `PIGATEWAY_AUTH_ALLOWED_HOSTS`). Enable and disable do not need the LAN.
- A writer can save a rule only in `dry` with `armed` false. Going `live` or setting `armed` needs admin.

## HTTP and CLI

| Method and path | CLI command | Right |
|---|---|---|
| `GET /api/v1/rules` | `list-rules` | read |
| `GET /api/v1/rules/:id` | `get-rule --id <id>` | read |
| `GET /api/v1/rules/:id/state` | `get-rule-state --id <id>` | read |
| `GET /api/v1/rules/log` | `get-rule-log [--limit n] [--ruleId id] [--kind k]` | read |
| `POST /api/v1/rules/validate` | `validate-rule --file <path>` | read |
| `POST /api/v1/rules/:id/test` | `test-rule --id <id> ...` | read |
| `POST /api/v1/rules/test` | `test-rule-inline --file <path> ...` | read |
| `POST /api/v1/rules` | `create-rule --file <path>` | write, LAN |
| `PUT /api/v1/rules/:id` | `put-rule --id <id> --file <path>` | write, LAN (+ admin for live or armed) |
| `DELETE /api/v1/rules/:id` | `delete-rule --id <id>` | write, LAN |
| `POST /api/v1/rules/:id/enable` | `enable-rule --id <id>` | operate |
| `POST /api/v1/rules/:id/disable` | `disable-rule --id <id> [--for 30m] [--until <iso>]` | operate |
| `POST /api/v1/rules/enable` | `enable-rules-by-tag --tag <tag>` | operate |
| `POST /api/v1/rules/disable` | `disable-rules-by-tag --tag <tag> [--for 2h]` | operate |

`pigateway help <command>` shows every option. The CLI builds its commands from `openapi/openapi.json`.

### Validate, test and enable (curl)

Replace `<gateway>` with the gateway host and `$KEY` with the API key. Write calls on the LAN need `x-api-key`.

```sh
# 1. Check the document. Nothing is saved.
curl -s -X POST http://<gateway>:3000/api/v1/rules/validate \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data @docs/examples/rules/stream-down.json

# 2. Save it (dry by default). LAN only.
curl -s -X PUT http://<gateway>:3000/api/v1/rules/stream-down \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data @docs/examples/rules/stream-down.json

# 3. Replay the recent bus events through a fresh state machine. Never runs an action.
curl -s -X POST http://<gateway>:3000/api/v1/rules/stream-down/test \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data '{"replay": true}'

# 4. Enable it. The rule still has to be "mode": "live" to send anything.
curl -s -X POST http://<gateway>:3000/api/v1/rules/stream-down/enable \
  -H "x-api-key: $KEY"
```

The same with the CLI: `pigateway validate-rule --file docs/examples/rules/stream-down.json`, `pigateway test-rule --id stream-down --replay true`, `pigateway enable-rule --id stream-down`.

## Enable, disable and pitimer

A disable can be temporary. The gateway stores the expiry and re-enables the rule by itself, so the caller does not have to remember.

```sh
# Pause one rule for 30 minutes
curl -s -X POST http://<gateway>:3000/api/v1/rules/stream-down/disable \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data '{"for":"30m"}'

# Or until a fixed time (ISO, in the future)
curl -s -X POST http://<gateway>:3000/api/v1/rules/stream-down/disable \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data '{"until":"2026-12-27T12:00:00+02:00"}'

# Maintenance: pause every rule with a tag for 2 hours
curl -s -X POST "http://<gateway>:3000/api/v1/rules/disable?tag=service" \
  -H "content-type: application/json" -H "x-api-key: $KEY" \
  --data '{"for":"2h"}'
```

- **pitimer** can call these endpoints from its own timers, with no code change in pigateway. Use the gateway key, and keep the timer's `for` no longer than the planned pause.
- **picontrol** shows a toggle per rule, and calls the same endpoints. Its PIN session may disable and enable, but not edit. The UI listeners serve `GET /api/v1/rules`, `GET /api/v1/rules/log`, `GET /api/v1/rules/:id`, `GET /api/v1/rules/:id/state`, `POST /api/v1/rules/validate`, `POST /api/v1/rules/:id/test`, `POST /api/v1/rules/:id/enable` and `/disable`, and `POST /api/v1/rules/enable` and `/disable` (tag groups). Viewers cannot toggle.
- **picontrol editor (LAN only).** On the LAN listener (role `lan`) the UI also offers `POST /api/v1/rules` (create) and `PUT /api/v1/rules/:id` (replace). The relay listener refuses both with 403. The forwarded call holds `rules:write`, so a dry rule can be saved from the UI. Going `live` or `armed` still needs the LAN admin flag (`rules:admin`). Delete and the inline dry run stay API-only.
- A rule can do it too, with a `rule` action: `{ "type": "rule", "ruleId": "stream-down", "enabled": false, "for": "30m" }`. This is the one way rules change each other, and a rule cannot target itself.
- A disabled rule drops its pending `for` timers and does not evaluate. Its disable and enable are audited.
- A temporary disable survives a restart: it is stored in `rules-state.json` with its expiry.
- Re-enabling a rule that is off for good is an edit, so it needs `rules:write` on the LAN.

## State, log and dry runs

- `GET /api/v1/rules/:id/state` shows whether the condition is true, the pending `for` countdown, the last firing and the cooldown left.
- `GET /api/v1/rules/log?limit=50&ruleId=stream-down&kind=fired` reads the audit log, newest first.
- `POST /api/v1/rules/:id/test` (or `/api/v1/rules/test` with an unsaved rule) runs one sample event (`{"event": {...}}`), or replays the ring buffer with `{"replay": true}`. It returns each leaf's value and the actions that would run. It never runs an action and never changes rule state.

## Audit log

- File: `<PIGATEWAY_RULES_DIR>/rules-audit.jsonl`, one JSON object per line. Kinds: `fired`, `recovered`, `suppressed`, `action`, `blocked`, `enabled`, `disabled`, `tripped`, `saved`, `deleted`.
- Rotation: when the file would pass about 1 MB it is renamed to `.1`, the older ones move up, and the oldest (`.3`) is dropped. Four files at most. This is not configurable yet.
- Redaction: strings go through the gateway's redaction. Fields named `text`, `transcript`, `caption` or `captions` are dropped at any depth, so speech never reaches the file.
- Writes never throw. A failed write is logged and the entry is lost, and the engine keeps running.
- The same entries are mirrored to the gateway log as `rules_audit` lines, and read through `GET /api/v1/rules/log`.

## Persistence layout

```
<PIGATEWAY_RULES_DIR>/
  stream-down.json          one file per rule, file name = <id>.json
  mute-stream-alert.json
  rules-state.json          temporary disables: { "<id>": { "disabledUntil": "<iso>" } }
  rules-audit.jsonl         audit log (+ .1 .2 .3 when rotated)
```

- Every write goes to a temp file and then a rename, so a crash never leaves a half-written file.
- At start each `<id>.json` is validated. An invalid or unreadable file is skipped and reported in the startup status and log. The gateway does not stop.
- A file name must match the rule's `id`.
- Back the directory up with the other Pi config.

## Detecting silence

Rules run on bus events. A feed that has gone quiet sends no events, so a rule cannot see silence by itself. Silence is detected through the feed's own `stale` flag. `pivoice` and `pisound` telemetry publish an event when they go stale (about 6 s after the last packet). A rule can then wait for that flag with `for`.

Limits to know before you rely on it:

- A feed that never sent anything since the gateway started has no cached event, so no rule fires for it. A rule can only see the feed after its first event.
- `staleAfter` does not make silence fire a rule. An old cached value becomes `unknown`, and `unknown` never fires. Use `staleAfter` as a guard against stale values, not as a silence detector.

## Rollout

1. **Write the rule dry.** Save it with `mode: "dry"` and `armed: false`. Validate it first.
2. **Replay.** Run `POST /api/v1/rules/:id/test` with `{"replay": true}` against recent events. Check the leaf trace and the "would run" list.
3. **Watch in dry.** Enable it and let it run for a service or two. Check `GET /api/v1/rules/log` for `would-have-run` entries and for suppressed fires.
4. **Check the notify path.** The body shape matches pinotify (`channel`, `contact`, `text`, `subject`, `trigger`; verified against pinotify `src/app.ts` 2026-12-20). Make sure the contact slug exists and has email consent.
5. **Promote to live.** A LAN admin sets `mode: "live"`. Actions stay off: `PIGATEWAY_RULES_ACT` stays `off` and nothing is armed.
6. **Arm only with a decision.** Only after the master switch is turned on, and only for a rule whose `action` or `http` steps have been tested. Today this is out of scope for the starter rules, which only notify and toggle.

## Sample rules

All samples in [examples/rules/](examples/rules/) are `dry`. Replace `<contact-slug>` with a contact slug that exists in pinotify before you save one.

- `stream-down.json`: YouTube offline for 20 s during a Sunday service window, then a recovery notice from `else`.
- `telemetry-silent.json`: pivoice or pisound telemetry stale for 60 s, with a `staleAfter` guard.
- `pause-stream-alert.json`: a rule that temporarily disables `stream-down` for 30 minutes when a rundown is loaded at its first item.
