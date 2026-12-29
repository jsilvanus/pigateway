import type { AccessLevel } from "./levels.js";

/**
 * The level each /api/v1 route needs, next to the gateway. The first matching rule wins, so put the exact paths before
 * the wildcards. Path patterns: `:name` matches one segment; a trailing `*` matches one or more segments.
 *
 * Rules are the first proposal from piecosystem docs/access-levels.md (sections 6c and 6f). Anything not listed here is
 * admin (fail closed), reads included. "self" means the route checks its own secret (a webhook); the gate lets it through.
 */
export type RouteLevel = AccessLevel | "self";

export interface RouteLevelRule {
  /** HTTP method, or "*" for any. */
  method: string;
  path: string;
  level: RouteLevel;
}

const R = (method: string, path: string, level: RouteLevel): RouteLevelRule => ({ method, path, level });

export const ROUTE_LEVELS: readonly RouteLevelRule[] = [
  // Self-checked: webhook with its own secret.
  R("POST", "/api/v1/tunnus/hook", "self"),

  // Personal data (contacts, outbox, provider config) is admin, reads included.
  R("*", "/api/v1/notify/contacts", "admin"),
  R("*", "/api/v1/notify/contacts/*", "admin"),
  R("*", "/api/v1/notify/outbox", "admin"),
  R("GET", "/api/v1/notify/provider", "admin"),
  R("PUT", "/api/v1/notify/provider", "setup"),
  R("DELETE", "/api/v1/notify/provider", "setup"),
  R("POST", "/api/v1/notify", "operate"),

  // Event-bus and rules: create, edit and delete are configuration; enable, disable and test are reversible.
  R("POST", "/api/v1/rules", "setup"),
  R("POST", "/api/v1/rules/validate", "content-creation"),
  R("POST", "/api/v1/rules/test", "operate"),
  R("POST", "/api/v1/rules/enable", "operate"),
  R("POST", "/api/v1/rules/disable", "operate"),
  R("POST", "/api/v1/rules/:id/test", "operate"),
  R("POST", "/api/v1/rules/:id/enable", "operate"),
  R("POST", "/api/v1/rules/:id/disable", "operate"),
  R("PUT", "/api/v1/rules/:id", "setup"),
  R("DELETE", "/api/v1/rules/:id", "setup"),
  R("POST", "/api/v1/events", "operate"),

  // Timers. Stopgap (see piecosystem 6d): create, edit and delete need setup until the command list and level checks are live.
  R("POST", "/api/v1/timers", "setup"),
  R("PUT", "/api/v1/timers/:id", "setup"),
  R("DELETE", "/api/v1/timers/:id", "setup"),
  R("POST", "/api/v1/timers/mute", "operate"),
  R("POST", "/api/v1/timers/unmute", "operate"),
  R("POST", "/api/v1/timers/parse", "operate"),
  R("POST", "/api/v1/timers/:id/*", "operate"),
  R("POST", "/api/v1/timers/runs/*", "operate"),

  // Content: making things that do not go live.
  R("POST", "/api/v1/action-lists", "content-creation"),
  R("DELETE", "/api/v1/action-lists/:id", "setup"),
  R("POST", "/api/v1/action-lists/:id/run", "operate"),
  R("POST", "/api/v1/transcripts", "content-creation"),
  R("POST", "/api/v1/translations", "content-creation"),
  R("POST", "/api/v1/canva/action-lists", "content-creation"),
  R("POST", "/api/v1/graphics/templates", "content-creation"),
  R("POST", "/api/v1/graphics/templates/import-canva", "content-creation"),
  R("POST", "/api/v1/graphics/templates/:id/duplicate", "content-creation"),
  R("POST", "/api/v1/graphics/templates/:id/library", "content-creation"),
  R("POST", "/api/v1/graphics/assets", "content-creation"),
  R("DELETE", "/api/v1/graphics/templates/:id", "setup"),
  R("DELETE", "/api/v1/graphics/templates/:id/library/*", "setup"),
  R("DELETE", "/api/v1/graphics/assets/:id", "setup"),
  R("POST", "/api/v1/rundown/storage", "content-creation"),
  R("DELETE", "/api/v1/rundown/storage/*", "setup"),
  R("POST", "/api/v1/rundown/storage/*", "setup"),
  R("POST", "/api/v1/designer/state", "content-creation"),
  R("POST", "/api/v1/designer/items", "content-creation"),
  R("PUT", "/api/v1/designer/items/:id", "content-creation"),
  R("DELETE", "/api/v1/designer/items/:id", "content-creation"),
  R("PATCH", "/api/v1/designer/metadata", "content-creation"),
  R("POST", "/api/v1/designer/template", "content-creation"),
  R("POST", "/api/v1/designer/agent/chat", "content-creation"),
  R("POST", "/api/v1/designer/validate", "content-creation"),
  R("POST", "/api/v1/designer/push", "operate"),
  R("POST", "/api/v1/pipgm/playlists", "content-creation"),
  R("POST", "/api/v1/pipgm/playlists/generate", "content-creation"),
  R("POST", "/api/v1/pipgm/items/*", "content-creation"),
  R("POST", "/api/v1/pipgm/tts/prepare", "content-creation"),
  R("POST", "/api/v1/storage/signed-urls", "content-creation"),
  R("PUT", "/api/v1/storage/objects/*", "content-creation"),

  // Operate: live and reversible.
  R("DELETE", "/api/v1/pipgm/library/active", "operate"),
  R("POST", "/api/v1/pipgm/library/active/playlist", "operate"),
  R("POST", "/api/v1/pipgm/audio/kill", "operate"),
  R("POST", "/api/v1/pipgm/audio/speak", "operate"),
  R("POST", "/api/v1/pipgm/audio/speak/stop", "operate"),
  R("PUT", "/api/v1/pipgm/audio/sound-output", "operate"),
  R("PUT", "/api/v1/pipgm/audio/sound-output/forwarding", "setup"),
  R("PUT", "/api/v1/pipgm/publish", "setup"),
  R("PUT", "/api/v1/pipgm/local-audio", "setup"),
  R("POST", "/api/v1/rundown/load", "setup"),
  R("POST", "/api/v1/rundown/reset", "setup"),
  R("POST", "/api/v1/rundown/fire", "operate"),
  R("POST", "/api/v1/rundown/fire/*", "operate"),
  R("POST", "/api/v1/rundown/goto/*", "operate"),
  R("POST", "/api/v1/rundown/next", "operate"),
  R("POST", "/api/v1/rundown/previous", "operate"),
  R("POST", "/api/v1/rundown/skip", "operate"),
  R("POST", "/api/v1/rundown/variables", "operate"),
  R("POST", "/api/v1/rundown/*", "operate"),
  R("POST", "/api/v1/graphics/active/*", "operate"),
  R("POST", "/api/v1/graphics/bindings", "operate"),
  R("POST", "/api/v1/graphics/canva/*", "operate"),
  R("POST", "/api/v1/graphics/stream/*", "operate"),
  R("POST", "/api/v1/canva/control", "operate"),
  R("POST", "/api/v1/canva/push", "operate"),
  R("POST", "/api/v1/canva/setup", "setup"),
  R("POST", "/api/v1/world-state/refresh", "operate"),
  R("POST", "/api/v1/ecosystem/probe", "operate"),
  R("POST", "/api/v1/radio-relay/start", "operate"),
  R("POST", "/api/v1/radio-relay/stop", "operate"),
  R("POST", "/api/v1/broadcasts/*", "operate"),
  R("POST", "/api/v1/youtube/broadcasts/*", "operate"),
  R("POST", "/api/v1/ingest/apply", "setup"),
  R("POST", "/api/v1/agents", "operate"),
  R("DELETE", "/api/v1/agents/:id", "setup"),
  R("POST", "/api/v1/agent/*", "operate"),
  R("POST", "/api/v1/chat", "operate"),
  R("POST", "/api/v1/messages", "operate"),
  R("POST", "/api/v1/messages/*", "operate"),

  // Camera and projector control.
  R("GET", "/api/v1/cameras/:cameraId/freed", "view"),
  R("GET", "/api/v1/cameras/:cameraId/stream/state", "view"),
  R("POST", "/api/v1/cameras/:cameraId/freed", "operate"),
  R("POST", "/api/v1/cameras/:cameraId/power", "setup"),
  R("POST", "/api/v1/cameras/:cameraId/power-cycle", "setup"),
  R("POST", "/api/v1/cameras/:cameraId/presets/:presetId/save", "setup"),
  R("POST", "/api/v1/cameras/:cameraId/presets/:presetId/thumbnail", "setup"),
  R("POST", "/api/v1/cameras/:cameraId/*", "operate"),
  R("PUT", "/api/v1/cameras/*", "setup"),
  R("PATCH", "/api/v1/cameras/*", "setup"),
  R("DELETE", "/api/v1/cameras/*", "setup"),
  R("POST", "/api/v1/projectors/:target/raw", "setup"),
  R("POST", "/api/v1/projectors/:target/*", "operate"),
  R("POST", "/api/v1/poe/ports/:port/power", "setup"),
  R("POST", "/api/v1/poe/ports/:port/cycle", "setup"),

  // Video matrix, multiview, composites, quick options and the ATEM switcher.
  R("PUT", "/api/v1/quick-options/*", "setup"),
  R("POST", "/api/v1/quick-options", "setup"),
  R("DELETE", "/api/v1/quick-options/*", "setup"),
  R("POST", "/api/v1/quick-options/*", "operate"),
  R("POST", "/api/v1/matrix/route", "operate"),
  R("PUT", "/api/v1/matrix/lock", "operate"),
  R("POST", "/api/v1/outputs/*", "operate"),
  R("POST", "/api/v1/sources/*", "operate"),
  R("PUT", "/api/v1/composites/slide", "operate"),
  R("POST", "/api/v1/composites/*", "operate"),
  R("POST", "/api/v1/switch/*", "operate"),
  R("PUT", "/api/v1/switch/*", "operate"),
  R("POST", "/api/v1/piswitch/*", "operate"),
  R("PUT", "/api/v1/piswitch/*", "operate"),
  R("POST", "/api/v1/atem/*", "operate"),
  R("PUT", "/api/v1/atem/*", "operate"),
  R("POST", "/api/v1/video-mixer/*", "operate"),
  R("PUT", "/api/v1/video-mixer/*", "operate"),

  // Encoder (Monarch HDX): start and stop are live, settings are configuration.
  R("PUT", "/api/v1/encoder/settings", "setup"),
  R("PUT", "/api/v1/encoder/:number/settings", "setup"),
  R("PUT", "/api/v1/encoder/:encoder/rtmp", "setup"),
  R("PUT", "/api/v1/encoder/:number/rtmp/:channel", "setup"),
  R("POST", "/api/v1/encoder/*", "operate"),
  R("PUT", "/api/v1/encoder/*", "setup"),

  // Tally lights.
  R("POST", "/api/v1/lights", "setup"),
  R("DELETE", "/api/v1/lights/:id", "setup"),
  R("POST", "/api/v1/lights/:id/segments", "setup"),
  R("POST", "/api/v1/lights/:id/rules", "setup"),
  R("PUT", "/api/v1/lights/:id/rules", "setup"),
  R("DELETE", "/api/v1/lights/:id/rules/*", "setup"),
  R("POST", "/api/v1/lights/*", "operate"),

  // Perception: stream setup is configuration, the rest is live.
  R("POST", "/api/v1/perception/streams", "setup"),
  R("POST", "/api/v1/perception/streams/*", "setup"),
  R("POST", "/api/v1/perception/feeds/setup", "setup"),
  R("POST", "/api/v1/perception/feeds/start", "setup"),
  R("POST", "/api/v1/perception/feeds/stop", "setup"),
  R("PUT", "/api/v1/perception/settings", "setup"),
  R("POST", "/api/v1/perception/*", "operate"),

  // Spatial model and detection areas.
  R("POST", "/api/v1/spatial/events", "operate"),
  R("POST", "/api/v1/spatial/solve-ptz", "operate"),
  R("POST", "/api/v1/spatial/project", "operate"),
  R("POST", "/api/v1/spatial/triangulate", "operate"),
  R("PUT", "/api/v1/spatial/detection-areas", "operate"),
  R("POST", "/api/v1/spatial/*", "setup"),
  R("PUT", "/api/v1/spatial/*", "setup"),

  // Pisound: gates, confirmations and sweeps are setup; mixes, mics, presets and DSP points are operate.
  R("POST", "/api/v1/reset", "setup"),
  R("POST", "/api/v1/feedback-guard/clear-banner", "setup"),
  R("PUT", "/api/v1/feedback-guard", "setup"),
  R("PUT", "/api/v1/dsp/gate", "setup"),
  R("PUT", "/api/v1/agc/gate", "setup"),
  R("POST", "/api/v1/dsp/changes/*", "setup"),
  R("PUT", "/api/v1/dsp/watch", "setup"),
  R("PATCH", "/api/v1/dsp/watch/*", "setup"),
  R("POST", "/api/v1/dsp/sweep", "setup"),
  R("POST", "/api/v1/dsp/meters/lease", "view"),
  R("DELETE", "/api/v1/dsp/meters/lease/*", "view"),
  R("POST", "/api/v1/dsp/points/*", "operate"),
  R("POST", "/api/v1/mics/*", "operate"),
  R("POST", "/api/v1/presets/*", "operate"),
  R("POST", "/api/v1/mixes/*", "operate"),
  R("PUT", "/api/v1/mixes/*", "operate"),

  // Voice (pivoice), logging and the Pi storage.
  R("POST", "/api/v1/voice/capture", "operate"),
  R("POST", "/api/v1/voice/capture/*", "operate"),
  R("PUT", "/api/v1/voice/config", "setup"),
  R("PUT", "/api/v1/voice/feedback-guard", "setup"),
  R("PUT", "/api/v1/activity/idle-close", "setup"),
  R("PUT", "/api/v1/logging", "setup"),
  R("PUT", "/api/v1/logging/chain", "setup"),
  R("DELETE", "/api/v1/storage/objects/*", "setup"),
  R("POST", "/api/v1/storage/spool/flush", "setup"),
  R("POST", "/api/v1/storage/cache/prune", "setup"),
  R("POST", "/api/v1/storage/use-at", "operate"),

  // Declared for every route the gateway registers (test/access-gate.test.ts checks the list is complete).
  R("DELETE", "/api/v1/pipgm/items/:itemId", "setup"),
  R("DELETE", "/api/v1/pipgm/items/:itemId/used-on/:date", "content-creation"),
  R("DELETE", "/api/v1/pipgm/library/active/:itemId", "operate"),
  R("DELETE", "/api/v1/pipgm/pipelines/:pipelineId/playlist/:itemId", "operate"),
  R("DELETE", "/api/v1/pipgm/playlists/:playlistId", "setup"),
  R("GET", "/api/v1/action-lists", "view"),
  R("GET", "/api/v1/action-lists/:id", "view"),
  R("GET", "/api/v1/actions", "view"),
  R("GET", "/api/v1/activity/idle-close", "view"),
  R("GET", "/api/v1/agc/gate", "view"),
  R("GET", "/api/v1/agents", "view"),
  R("GET", "/api/v1/agents/:id", "view"),
  R("GET", "/api/v1/atem", "view"),
  R("GET", "/api/v1/atem/aux", "view"),
  R("GET", "/api/v1/auth/health", "view"),
  R("GET", "/api/v1/broadcasts", "view"),
  R("GET", "/api/v1/broadcasts/current", "view"),
  R("GET", "/api/v1/broadcasts/url", "view"),
  R("GET", "/api/v1/cameras", "view"),
  R("GET", "/api/v1/cameras/:cameraId", "view"),
  R("GET", "/api/v1/canva/action-lists/:id", "view"),
  R("GET", "/api/v1/canva/animations", "view"),
  R("GET", "/api/v1/canva/status", "view"),
  R("GET", "/api/v1/canva/tasks/:taskId", "view"),
  R("GET", "/api/v1/composites", "view"),
  R("GET", "/api/v1/composites/:id", "view"),
  R("GET", "/api/v1/composites/:id/preview.png", "view"),
  R("GET", "/api/v1/conditionals", "view"),
  R("GET", "/api/v1/designer/state", "view"),
  R("GET", "/api/v1/designer/templates", "view"),
  R("GET", "/api/v1/designer/templates/:id", "view"),
  R("GET", "/api/v1/dsp/catalog", "view"),
  R("GET", "/api/v1/dsp/catalog/:id", "view"),
  R("GET", "/api/v1/dsp/changes", "view"),
  R("GET", "/api/v1/dsp/drift", "view"),
  R("GET", "/api/v1/dsp/gate", "view"),
  R("GET", "/api/v1/dsp/inputs/video", "view"),
  R("GET", "/api/v1/dsp/meters/lease", "view"),
  R("GET", "/api/v1/dsp/outputs", "view"),
  R("GET", "/api/v1/dsp/router", "view"),
  R("GET", "/api/v1/dsp/sakasti", "view"),
  R("GET", "/api/v1/dsp/sweep/:id", "view"),
  R("GET", "/api/v1/dsp/watch", "view"),
  R("GET", "/api/v1/ecosystem", "view"),
  R("GET", "/api/v1/effects", "view"),
  R("GET", "/api/v1/encoder", "view"),
  R("GET", "/api/v1/encoder/input", "view"),
  R("GET", "/api/v1/encoder/settings", "view"),
  R("GET", "/api/v1/events", "view"),
  R("GET", "/api/v1/feedback-guard", "view"),
  R("GET", "/api/v1/graphics/active", "view"),
  R("GET", "/api/v1/graphics/assets", "view"),
  R("GET", "/api/v1/graphics/assets/:id", "view"),
  R("GET", "/api/v1/graphics/assets/:id/meta", "view"),
  R("GET", "/api/v1/graphics/bindings", "view"),
  R("GET", "/api/v1/graphics/stream/status", "view"),
  R("GET", "/api/v1/graphics/templates", "view"),
  R("GET", "/api/v1/graphics/templates/:id", "view"),
  R("GET", "/api/v1/graphics/templates/:id/library", "view"),
  R("GET", "/api/v1/lights", "view"),
  R("GET", "/api/v1/lights/status", "view"),
  R("GET", "/api/v1/lights/:id", "view"),
  R("GET", "/api/v1/lights/:id/rules", "view"),
  R("GET", "/api/v1/logging", "view"),
  R("GET", "/api/v1/logging/chain", "view"),
  R("GET", "/api/v1/logging/timing", "view"),
  R("GET", "/api/v1/logs", "view"),
  R("GET", "/api/v1/matrix", "view"),
  R("GET", "/api/v1/matrix/status", "view"),
  R("GET", "/api/v1/matrix/telemetry", "view"),
  R("GET", "/api/v1/messages/inbox/:agentId", "view"),
  R("GET", "/api/v1/mixes", "view"),
  R("GET", "/api/v1/mixes/:mixId", "view"),
  R("GET", "/api/v1/models", "view"),
  R("GET", "/api/v1/notify/log", "admin"),
  R("GET", "/api/v1/outputs", "view"),
  R("GET", "/api/v1/outputs/multiview", "view"),
  R("GET", "/api/v1/outputs/rtsp", "view"),
  R("GET", "/api/v1/perception/feeds", "view"),
  R("GET", "/api/v1/perception/pusher", "view"),
  R("GET", "/api/v1/perception/settings", "view"),
  R("GET", "/api/v1/perception/screen-tracks", "view"),
  R("GET", "/api/v1/perception/streams", "view"),
  R("GET", "/api/v1/perception/telemetry/udp", "view"),
  R("GET", "/api/v1/perception/tracks", "view"),
  R("GET", "/api/v1/pipgm/assets/:assetId", "view"),
  R("GET", "/api/v1/pipgm/audio/sound-output", "view"),
  R("GET", "/api/v1/pipgm/audio/sound-output/forwarding", "view"),
  R("GET", "/api/v1/pipgm/feeders", "view"),
  R("GET", "/api/v1/pipgm/hymnals", "view"),
  R("GET", "/api/v1/pipgm/items", "view"),
  R("GET", "/api/v1/pipgm/items/:itemId", "view"),
  R("GET", "/api/v1/pipgm/items/:itemId/steps", "view"),
  R("GET", "/api/v1/pipgm/items/:itemId/steps/:step/image.png", "view"),
  R("GET", "/api/v1/pipgm/items/:itemId/steps/:step/thumbnail.jpg", "view"),
  R("GET", "/api/v1/pipgm/library/active", "view"),
  R("GET", "/api/v1/pipgm/library/storage", "view"),
  R("GET", "/api/v1/pipgm/local-audio", "view"),
  R("GET", "/api/v1/pipgm/pipelines", "view"),
  R("GET", "/api/v1/pipgm/pipelines/:pipelineId", "view"),
  R("GET", "/api/v1/pipgm/pipelines/:pipelineId/frame.png", "view"),
  R("GET", "/api/v1/pipgm/pipelines/:pipelineId/playlist/steps", "view"),
  R("GET", "/api/v1/pipgm/playlists", "view"),
  R("GET", "/api/v1/pipgm/playlists/:playlistId", "view"),
  R("GET", "/api/v1/pipgm/publish", "view"),
  R("GET", "/api/v1/pipgm/tasks/:taskId", "view"),
  R("GET", "/api/v1/pipgm/usage", "view"),
  R("GET", "/api/v1/poe", "view"),
  R("GET", "/api/v1/poe/ports/:port", "view"),
  R("GET", "/api/v1/profiles", "view"),
  R("GET", "/api/v1/projectors/:target", "view"),
  R("GET", "/api/v1/quick-options", "view"),
  R("GET", "/api/v1/radio-relay", "view"),
  R("GET", "/api/v1/radio-relay/stream", "view"),
  R("GET", "/api/v1/rules/handoff", "view"),
  R("GET", "/api/v1/rundown", "view"),
  R("GET", "/api/v1/rundown/storage", "view"),
  R("GET", "/api/v1/rundown/storage/:id", "view"),
  R("GET", "/api/v1/rundown/variables", "view"),
  R("GET", "/api/v1/sound", "view"),
  R("GET", "/api/v1/sound/status", "view"),
  R("GET", "/api/v1/sources", "view"),
  R("GET", "/api/v1/sources/:sourceId", "view"),
  R("GET", "/api/v1/spatial", "view"),
  R("GET", "/api/v1/spatial/detection-areas", "view"),
  R("GET", "/api/v1/spatial/occluders", "view"),
  R("GET", "/api/v1/spatial/occluders/:id", "view"),
  R("GET", "/api/v1/spatial/privacy/focus", "view"),
  R("GET", "/api/v1/spatial/topdown.svg", "view"),
  R("GET", "/api/v1/spatial/venue", "view"),
  R("GET", "/api/v1/spatial/zones", "view"),
  R("GET", "/api/v1/spatial/zones/:zoneId", "view"),
  R("GET", "/api/v1/status", "view"),
  R("GET", "/api/v1/connections", "view"),
  R("GET", "/api/v1/storage/objects", "view"),
  R("GET", "/api/v1/storage/objects/:key", "view"),
  R("GET", "/api/v1/storage/rundowns", "view"),
  R("GET", "/api/v1/storage/status", "view"),
  R("GET", "/api/v1/streams", "view"),
  R("GET", "/api/v1/system/telemetry", "view"),
  R("GET", "/api/v1/timers", "view"),
  R("GET", "/api/v1/timers/handoff", "view"),
  R("GET", "/api/v1/timers/runs", "view"),
  R("GET", "/api/v1/timers/status", "view"),
  R("GET", "/api/v1/timers/:id", "view"),
  R("GET", "/api/v1/transcripts", "view"),
  R("GET", "/api/v1/translations", "view"),
  R("GET", "/api/v1/ui/modules", "view"),
  R("GET", "/api/v1/voice/captions", "view"),
  R("GET", "/api/v1/voice/config", "view"),
  R("GET", "/api/v1/voice/feedback-guard", "view"),
  R("GET", "/api/v1/voice/radio", "view"),
  R("GET", "/api/v1/voice/status", "view"),
  R("GET", "/api/v1/voice/transcripts", "view"),
  R("GET", "/api/v1/world-state", "view"),
  R("GET", "/api/v1/youtube", "view"),
  R("GET", "/api/v1/youtube/quota", "view"),

  R("PATCH", "/api/v1/broadcasts/:id", "setup"),
  R("PATCH", "/api/v1/pipgm/items/:itemId", "content-creation"),
  R("POST", "/api/v1/actions/execute", "operate"),
  R("POST", "/api/v1/agents/:id/stop", "operate"),
  R("POST", "/api/v1/auth/check", "admin"),
  R("POST", "/api/v1/pipgm/creators/names", "admin"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/audio", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/audio/play", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/audio/stop", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/control", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/cue", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/ftb", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/pause", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/play", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/playlist", "content-creation"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/playlist/load", "operate"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/playlist/save", "content-creation"),
  R("POST", "/api/v1/pipgm/pipelines/:pipelineId/step", "operate"),
  R("POST", "/api/v1/streams/create", "setup"),
  R("PUT", "/api/v1/pipgm/items/:itemId/use-at", "operate"),
  R("PUT", "/api/v1/pipgm/library/active/:itemId", "operate"),
  R("PUT", "/api/v1/pipgm/pipelines/:pipelineId/basic-image", "setup"),
  R("PUT", "/api/v1/pipgm/pipelines/:pipelineId/config", "setup"),
  R("PUT", "/api/v1/pipgm/pipelines/:pipelineId/playlist/order", "content-creation"),
  R("PUT", "/api/v1/pipgm/playlists/:playlistId", "content-creation"),
  R("PUT", "/api/v1/voice/radio/:target/mode", "operate"),
  R("PUT", "/api/v1/youtube/status", "operate"),
  // Anything not listed above is admin (fail closed).
];

interface CompiledRule {
  method: string;
  segments: string[];
  wildcard: boolean;
  level: RouteLevel;
}

function compile(rule: RouteLevelRule): CompiledRule {
  const wildcard = rule.path.endsWith("/*");
  const base = wildcard ? rule.path.slice(0, -2) : rule.path;
  return { method: rule.method, segments: base.split("/").filter(Boolean), wildcard, level: rule.level };
}

const COMPILED = ROUTE_LEVELS.map(compile);

function matches(rule: CompiledRule, method: string, pathSegments: string[]): boolean {
  if (rule.method !== "*" && rule.method !== method) return false;
  if (rule.wildcard) {
    if (pathSegments.length <= rule.segments.length) return false;
  } else if (pathSegments.length !== rule.segments.length) {
    return false;
  }
  return rule.segments.every((seg, i) => seg.startsWith(":") || seg === pathSegments[i]);
}

export interface RequiredAccess {
  level: RouteLevel;
  /** Where the level came from: a listed rule, or the default for the method. */
  source: "rule" | "default";
}

/** The level a request needs. A method-less request path (query string removed) is matched; the method is upper case. */
export function requiredAccessFor(method: string, url: string): RequiredAccess {
  const m = method.toUpperCase();
  if (m === "OPTIONS") return { level: "self", source: "default" };
  const path = (url.split("?")[0] ?? "").replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  const hit = COMPILED.find((rule) => matches(rule, m, segments));
  if (hit) return { level: hit.level, source: "rule" };
  return { level: "admin", source: "default" };
}
