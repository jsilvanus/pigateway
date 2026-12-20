# Gateway event rules plan (2026-12-14)

## Status

- Bites 1-9 done: types and schema, condition evaluator, time engine, engine and bus wiring, persistence and audit, API routes and CLI, dry-run and replay, registry and http actions, docs and sample rules (`docs/event-rules.md`, `docs/examples/rules/`).
- Pending:
  - picontrol Rules panel (bite 10, separate repo, asks Juha first).
  - pitimer hookup (bite 11, separate repo; optional, pitimer can already call the enable and disable endpoints).
  - Pi deploy (bite 12, needs Juha's OK).
  - pinotify body shape verified 2026-12-20: `{channel, contact, text, subject, trigger}`; the rules notifier sends email with `body` as `text`.
- Decisions in force:
  - Device actions only through the master switch `PIGATEWAY_RULES_ACT` plus `live` and `armed`.
  - Sound is never a rule action.
  - Notify goes only to Juha's contact.

Original plan below (the plan's bite list and open questions are unchanged).

Bites are sized for Haiku.

## Goal

Let pigateway react to its own event bus: "when X has been true for N seconds, do Y", with and/or/not, time windows, debounce and cooldown. Rules can be switched on and off by API/CLI, so pitimer or picontrol can toggle one. Motivating rule: the YouTube stream goes down for 20 s during a service, so email Juha through pinotify.

## What exists to reuse

- `GatewayEventBroker` (`src/events.ts`): typed events `youtube`, `atem`, `matrix`, `pisound`, `pivoice`, `sound.tag`, `sound.music`, `transcript`, `camera`, `spatial-zone`, `rundown`, `ecosystem`, `action`, `world-state` and more. `subscribe()` is the only hook needed.
- `WorldState` (`src/world/world-state.ts`): a derived snapshot (speaker, zones, audio, rundown). Good for conditions.
- `ActionRegistry` (`src/actions/action-registry.ts`): named, param-typed actions (atem, camera, encoder, matrix, pipgm, rundown), each emitting an `action` event with an actor. Rule actions reuse this, with actor `rule:<id>`.
- `PiNotifyClient` (`src/notify`), `PiTimerClient` (`src/timer`), `action-lists` (persisted to `PIGATEWAY_ACTION_LIST_DIR`), `dsp-caller.ts` (LAN/admin decision), `ip-whitelist.ts`.
- Per-light tally rules live in pitally, not here; they are device-local and stay there. Voice activity coordinator has the idle-timer and backoff pattern (`startBackoffMs`) to copy for retries.

## Rule model

A rule is JSON, validated with a schema (same one in OpenAPI):

```json
{
  "id": "stream-down",
  "name": "Stream down during service",
  "enabled": true,
  "mode": "live",
  "trigger": { "events": ["youtube"] },
  "when": {
    "all": [
      { "field": "youtube.state", "op": "eq", "value": "offline" },
      { "not": { "field": "world.rundown.phase", "op": "eq", "value": "idle" } }
    ],
    "for": "20s"
  },
  "window": { "days": ["sun"], "from": "08:30", "to": "13:00", "tz": "Europe/Helsinki" },
  "cooldown": "10m",
  "debounce": "2s",
  "rearm": "on-false",
  "then": [ { "type": "notify", "contact": "juha", "subject": "Stream is down", "body": "YouTube went offline {{time}}" } ],
  "else": []
}
```

- **Trigger**: list of bus event types (optionally a type + field filter). The rule is evaluated when one of them arrives, and also on a 1 s tick while a `for` timer is pending.
- **Conditions**: tree of `all` / `any` / `not` over leaves `{field, op, value}`. Ops: eq, ne, gt, gte, lt, lte, in, contains, exists, matches (fixed regex, length-limited). Field paths read the triggering event (`youtube.state`) or the latest known value of any event type (`last.pisound.x`), or `world.*` from WorldState. No expressions, no code, no eval.
- **Time requirements**: `for` (condition must stay true N seconds without interruption; the timer resets when it goes false), `window` (days/time ranges with timezone, Helsinki default), `debounce` (ignore event bursts), `cooldown` (min gap between firings), `rearm`: `on-false` (fire once per true-episode, default) or `every-cooldown`. Optional `staleAfter`: a leaf whose source event is older than N seconds counts as unknown, and unknown evaluates false (so a dead feed never fires "all quiet" rules by accident).
- **Edge vs level**: rules fire on the false-to-true transition of the whole condition (after `for`), optionally `else` actions on true-to-false (e.g. "stream recovered" notice).
- **Loop safety**: events caused by rule actions carry `actor: rule:<id>`; a rule cannot be triggered by its own actions' events, max chain depth 3, global cap of N firings/minute per rule (default 6), after which the rule auto-disables itself and logs it.

## Actions and safety boundaries

Action types (allow-list, nothing arbitrary):

1. `notify`: PiNotifyClient to a named contact. Default allowed.
2. `emit`: publish a `rule` bus event (`{ruleId, name, state, data}`) so other consumers (picontrol UI, pitimer) can react. Default allowed.
3. `rule`: enable/disable another rule (also what pitimer uses externally).
4. `action`: any ActionRegistry action by id with params (atem, camera, matrix, pipgm, rundown, encoder). Executed through the registry as actor `rule:<id>`.
5. `http`: call a Pi service by a configured **named target** (`PIGATEWAY_RULES_HTTP_TARGETS`, base URL and token in env, method + path allow-list per target). No free URLs, so a rule cannot reach the internet or an unlisted LAN host (no SSRF).

Hard boundaries:

- **Sound**: rules can never write to pisound/Soundweb/mixer/mutes/routing. The `action`/`http` validators reject `pisound:*`, `/dsp`, `/agc` and any sound target at save time and at run time. Reading pisound events as triggers is fine. If Juha later wants sound-acting rules, that is a separate decision that must keep his confirmation (and double confirmation for Sali/PA) per the project rule; a rule firing is not a confirmation. Pisound's own write gates stay the only way in.
- **No TTS / test audio**: no audio action types exist.
- **Dangerous classes need `armed`**: actions that change live video (atem program, matrix routes, encoder start/stop, pipgm) require the rule to be `armed: true`, set only from a LAN admin call, and a global master switch `PIGATEWAY_RULES_ACT=off|on` (default `off`: only notify/emit/rule actions run; others are logged as "would have run"). This mirrors the LCYT arming idea and the pisound gate.
- **Gateway optional**: every Pi app keeps working without pigateway. Rules are additive only; nothing else depends on them. Rules must not be the only path to anything critical.
- Rule action failures never throw into the bus; they are logged and counted.

## Enable/disable and pitimer

- `POST /api/v1/rules/:id/enable|disable`, optional body `{ "for": "30m" }` to disable temporarily and auto-re-enable (so pitimer need not remember to turn it back on). `{ "until": ISO }` also accepted.
- pitimer is clock-only, so it calls those endpoints with a gateway key (or the `rule` action from a timer in pitimer's own config). Disabled rules do not evaluate and drop pending `for` timers. State change is an event (`rule` type) and audited.
- Same endpoints used by picontrol (a Rules panel with toggles, later bite) and by the CLI.
- Rule groups/tags: `POST /api/v1/rules/disable?tag=service` to toggle many (e.g. maintenance mode).

## API and CLI

OpenAPI first (runtime CLI is generated from it):

- `GET /api/v1/rules`, `GET/PUT/DELETE /api/v1/rules/:id`, `POST /api/v1/rules` (create), enable/disable as above.
- `POST /api/v1/rules/validate` (schema + safety checks, no save).
- `POST /api/v1/rules/:id/test` dry-run: body is a sample event or `{replay: true}` for the last N events from a ring buffer; returns the condition tree with each leaf's value and the actions that **would** run. Never executes actions.
- `GET /api/v1/rules/:id/state` (condition true/false, pending-for countdown, last fired, cooldown remaining), `GET /api/v1/rules/log` (audit).
- Per rule `mode`: `live` | `dry` (evaluates and logs, actions skipped). New rules default to `dry` until promoted by a LAN admin.
- CLI: `pigateway rules list|get|put|enable|disable|test|log`.

## Persistence

Boring and file-based, per the gateway's "no database" rule: one JSON file per rule in `PIGATEWAY_RULES_DIR` (like `PIGATEWAY_ACTION_LIST_DIR`), atomic write (tmp + rename), loaded and validated at start; an invalid file is skipped with an error in the log and status, never crashes the gateway. Runtime state (enabled override, pending timers) is in memory; the persisted `enabled` is the default, a temporary disable (`for`/`until`) is stored with its expiry so it survives a restart. Rules dir unset = rules feature off. Back it up with the other Pi config.

## Audit log

Append-only JSONL in the same dir (`rules-audit.jsonl`, size-rotated): rule edits (who, before/after hash), enable/disable (who/why/until), every firing (trigger event summary, condition leaf values, actions with result), suppressed firings (cooldown, window, dry, master switch off, loop cap). Also exposed through `GET /api/v1/rules/log` and mirrored to the existing gateway log. Secrets and transcript text are redacted using `src/log/redact.ts`; transcript events are only usable as triggers on metadata (no transcript content stored in the audit log).

## Auth

- Read (list, state, log, validate, test): normal gateway read rights.
- Edit (put, delete, create, mode, armed, master switch): **LAN only**, using the same decision as `dsp-caller.ts` (picontrol LAN listener or an address in `PIGATEWAY_AUTH_ALLOWED_HOSTS`), plus a new Tunnus right `rules:write`. `armed` and promoting `dry` to `live` need `rules:admin` (LAN only).
- Enable/disable: `rules:operate` (allowed off-LAN with PIN session through picontrol, since it is low risk and only reduces action). Re-enabling a rule that is `armed` still only works on rules a LAN admin armed before.
- Rule bodies cannot contain tokens; HTTP targets are env-only.

## Initial rules to ship (all `dry` first)

1. Stream down >20 s during a service window: notify Juha (email only, per pinotify setup).
2. pisound/pivoice telemetry silent >60 s during a service: notify.
3. Recovery notices (`else`).

## Haiku-sized bites

1. **Types + schema**: rule TS types, JSON Schema, validator (no runtime yet), safety validator (rejects sound targets, unknown action types). Unit tests incl. rejection cases.
2. **Condition evaluator**: pure function `evaluate(tree, ctx)` with and/or/not, ops, field-path resolution, unknown handling, staleAfter. Table tests.
3. **Time engine**: `for` timers, window, debounce, cooldown, rearm, with an injectable clock. Tests with fake timers.
4. **Engine + bus wiring**: subscribe to the broker, last-event cache, per-rule state machine, loop guards and rate cap, `rule` event type added to `GatewayEvent`. Notify/emit/rule actions only. Tests with a fake broker.
5. **Persistence + audit log**: rules dir loader/writer, temporary-disable expiry, JSONL audit with rotation and redaction.
6. **API routes + auth + OpenAPI + CLI**: CRUD, enable/disable (`for`/`until`/tag), state, log, validate, LAN-only edit gating, OpenAPI regen and CLI consistency check.
7. **Dry-run/test endpoint**: sample event and ring-buffer replay, leaf trace output.
8. **Registry and HTTP actions**: `action` type through ActionRegistry with `armed` and master switch, `http` named targets, "would have run" logging.
9. **Docs + sample rules**: README section, the three starter rules in `docs/`, env table.
10. **picontrol Rules panel** (separate repo, own thread, asks Juha first per project rule): list, toggle, state, log.
11. **pitimer hookup** (separate repo): timer config calls enable/disable with `for`. Optional; pitimer can call the API with no code change.
12. **Deploy to Pi** (main only, gates off, rules start `dry`, Juha's OK).

Bites 1-4 are the core and can go in sequence; 5-7 after; 8 only after Juha confirms the open questions.

## Open questions for Juha

1. Should rules ever act on video (atem/matrix/encoder), or only notify/emit/toggle for now? Proposal: notify/emit/toggle first, video actions behind `armed` later (bite 8).
2. Confirm sound stays fully out of rule actions (reading pisound as a trigger is allowed). Proposal: yes, out until you say otherwise.
3. Who else gets notifications besides you (pinotify currently emails only you)? Proposal: only you.
4. Service windows: use fixed Sunday/event windows in the rule, or derive "service is on" from rundown/YouTube-live state? Proposal: derive from state, with window as an extra guard.
5. Should temporary disables be allowed from the picontrol PIN (non-LAN) session? Proposal: yes for disable/enable, never for edit.
6. Is a hard cap of 6 firings/min per rule with auto-disable OK?
