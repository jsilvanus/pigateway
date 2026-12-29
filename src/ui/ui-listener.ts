import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from "fastify";
import type { OidcUser, OidcVerifier } from "../auth/oidc.js";

/**
 * The picontrol UI listeners. Each is a separate HTTP app that serves only an allowlist of module routes
 * (pimatrix, pivoice, piencoder, pitube) and nothing else. The role comes from the listener, never from a header:
 * - "lan": PIGATEWAY_UI_PORT on the LAN; operate routes and the setup routes marked `setup`.
 * - "relay": PIGATEWAY_UI_RELAY_PORT on 127.0.0.1, reached only through an ssh tunnel from a public relay; operate routes only.
 * - "viewer": read-only confidence monitor role for Tunnus users with parish/riihimaki/picontrol-viewer.
 * Neither listener can reach the device config, the pitube RTMP ingest or the Canva/transcript routes.
 *
 * Module names match piecosystem repo names (e.g. pimatrix, pivoice, piencoder, pitube).
 */

export type UiRole = "lan" | "relay" | "viewer";
export type UiModule = "pimatrix" | "pivoice" | "piencoder" | "pitube" | "piradio" | "pisound" | "pitally" | "pigraphics" | "piprogram" | "pirundown" | "pipoe" | "pistorage" | "piagent" | "pinotify" | "pitimer" | "piperception" | "pispace" | "picam" | "piswitch" | "rules" | "ui";
export type UiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface UiRouteRule {
  method: UiMethod;
  /** Path template; `:name` matches one segment. */
  path: string;
  module: UiModule;
  /** Setup and configuration: offered on the LAN listener only. */
  setup?: boolean;
  /** Operating routes that are offered on the LAN listener only (cameras, ATEM): the internet relay refuses them. */
  lanOnly?: boolean;
  /**
   * A non-GET route that a viewer may still call: it only starts, renews or ends a read-only subscription (the DSP
   * meter leases), so it changes no value and sends only SUBSCRIBE/UNSUBSCRIBE. Every other write stays refused for viewers.
   */
  viewerOk?: boolean;
}

export const UI_ROUTES: readonly UiRouteRule[] = [
  { method: "GET", path: "/api/v1/matrix", module: "pimatrix" },
  { method: "POST", path: "/api/v1/matrix/route", module: "pimatrix" },
  { method: "PUT", path: "/api/v1/matrix/lock", module: "pimatrix" },
  { method: "GET", path: "/api/v1/activity/idle-close", module: "pivoice" },
  { method: "POST", path: "/api/v1/activity/session/start", module: "pivoice" },
  { method: "POST", path: "/api/v1/activity/session/stop", module: "pivoice" },
  { method: "PUT", path: "/api/v1/activity/idle-close", module: "pivoice", setup: true },
  { method: "GET", path: "/api/v1/voice/status", module: "pivoice" },
  { method: "GET", path: "/api/v1/voice/config", module: "pivoice" },
  { method: "PUT", path: "/api/v1/voice/config", module: "pivoice" },
  { method: "POST", path: "/api/v1/voice/capture", module: "pivoice" },
  { method: "POST", path: "/api/v1/voice/capture/start", module: "pivoice" },
  { method: "POST", path: "/api/v1/voice/capture/stop", module: "pivoice" },
  { method: "GET", path: "/api/v1/voice/transcripts", module: "pivoice" },
  { method: "GET", path: "/api/v1/voice/radio", module: "pivoice" },
  { method: "PUT", path: "/api/v1/voice/radio/:target/mode", module: "pivoice" },
  { method: "GET", path: "/api/v1/voice/captions", module: "pivoice" },
  { method: "GET", path: "/api/v1/transcripts", module: "pivoice" },
  { method: "GET", path: "/api/v1/encoders", module: "piencoder" },
  { method: "GET", path: "/api/v1/encoder/:number", module: "piencoder" },
  { method: "POST", path: "/api/v1/encoder/:number/start", module: "piencoder" },
  { method: "POST", path: "/api/v1/encoder/:number/stop", module: "piencoder" },
  { method: "PUT", path: "/api/v1/encoder/:number/settings", module: "piencoder", setup: true },
  { method: "GET", path: "/api/v1/status", module: "pitube" },
  { method: "GET", path: "/api/v1/broadcasts/current", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/start", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/stop", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/stop/request", module: "pitube" },
  { method: "GET", path: "/api/v1/radio-relay", module: "piradio" },
  { method: "GET", path: "/api/v1/radio-relay/stream", module: "piradio" },
  { method: "POST", path: "/api/v1/radio-relay/start", module: "piradio" },
  { method: "POST", path: "/api/v1/radio-relay/stop", module: "piradio" },
  // pimatrix video and composites
  { method: "GET", path: "/api/v1/sources", module: "pimatrix" },
  { method: "GET", path: "/api/v1/sources/:sourceId", module: "pimatrix" },
  { method: "GET", path: "/api/v1/outputs", module: "pimatrix" },
  { method: "POST", path: "/api/v1/outputs/:outputId/source", module: "pimatrix" },
  { method: "GET", path: "/api/v1/outputs/multiview", module: "pimatrix" },
  { method: "POST", path: "/api/v1/outputs/multiview/layout", module: "pimatrix" },
  { method: "POST", path: "/api/v1/outputs/multiview/slot", module: "pimatrix" },
  { method: "POST", path: "/api/v1/outputs/rtsp/source", module: "pimatrix" },
  { method: "POST", path: "/api/v1/outputs/rtsp/stream", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/crop", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/crop/preset", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/crop/move", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/crop/resize", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/ftb", module: "pimatrix" },
  { method: "POST", path: "/api/v1/sources/:sourceId/effects/mute", module: "pimatrix" },
  { method: "GET", path: "/api/v1/composites", module: "pimatrix" },
  { method: "GET", path: "/api/v1/composites/:id", module: "pimatrix" },
  { method: "GET", path: "/api/v1/composites/:id/preview.png", module: "pimatrix" },
  { method: "PUT", path: "/api/v1/composites/slide", module: "pimatrix" },
  { method: "POST", path: "/api/v1/composites/:id/start", module: "pimatrix" },
  { method: "POST", path: "/api/v1/composites/:id/stop", module: "pimatrix" },
  { method: "GET", path: "/api/v1/quick-options", module: "pimatrix" },
  { method: "POST", path: "/api/v1/quick-options/:id/apply", module: "pimatrix" },
  { method: "POST", path: "/api/v1/quick-options/number/:number/apply", module: "pimatrix" },

  // which modules the UI may show (the page reads this at start-up); never filtered by the module list itself
  { method: "GET", path: "/api/v1/ui/modules", module: "ui" },
  // YouTube tab through the gateway's own pitube-facing routes (in-process, not the pitube upstream)
  { method: "GET", path: "/api/v1/youtube/status", module: "pitube" },
  { method: "GET", path: "/api/v1/youtube/broadcasts", module: "pitube" },
  { method: "GET", path: "/api/v1/youtube/broadcasts/current", module: "pitube" },
  { method: "POST", path: "/api/v1/youtube/broadcasts/select", module: "pitube" },
  { method: "POST", path: "/api/v1/youtube/broadcasts/create", module: "pitube" },
  { method: "POST", path: "/api/v1/youtube/broadcasts/start", module: "pitube" },
  { method: "POST", path: "/api/v1/youtube/broadcasts/stop", module: "pitube" },
  { method: "POST", path: "/api/v1/youtube/broadcasts/stop/request", module: "pitube" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/stream/start", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/stream/stop", module: "picam" },
  { method: "GET", path: "/api/v1/cameras/:cameraId/stream/state", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/freed/on", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/freed/off", module: "picam" },
  // picontrol Outputs, Cameras, Pipeline tabs: status, effects, cameras, ATEM, encoder start/stop
  { method: "GET", path: "/api/v1/effects", module: "pimatrix" },
  { method: "GET", path: "/api/v1/outputs/rtsp", module: "pimatrix" },
  { method: "GET", path: "/api/v1/ecosystem", module: "pimatrix" },
  { method: "POST", path: "/api/v1/ecosystem/probe", module: "pimatrix" },
  { method: "GET", path: "/api/v1/encoder", module: "piencoder" },
  { method: "POST", path: "/api/v1/encoder/start", module: "piencoder" },
  { method: "POST", path: "/api/v1/encoder/stop", module: "piencoder" },
  { method: "GET", path: "/api/v1/cameras", module: "picam" },
  { method: "GET", path: "/api/v1/cameras/:cameraId", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/move", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/zoom", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/focus", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/privacy-blur", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/smartframe", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/presets/:presetId/recall", module: "picam" },
  // camera health (read) and the manual PoE power-cycle; the cycle is setup-only like the pipoe cycle route
  { method: "GET", path: "/api/v1/cameras/:cameraId/health", module: "picam" },
  { method: "POST", path: "/api/v1/cameras/:cameraId/power-cycle", module: "picam", setup: true },
  { method: "POST", path: "/api/v1/cameras/:cameraId/presets/:presetId/save", module: "picam", setup: true },
  { method: "POST", path: "/api/v1/cameras/:cameraId/presets/:presetId/thumbnail", module: "picam", setup: true },
  { method: "GET", path: "/api/v1/video-mixer", module: "piswitch", lanOnly: true },
  { method: "PUT", path: "/api/v1/video-mixer/program", module: "piswitch", lanOnly: true },
  { method: "PUT", path: "/api/v1/video-mixer/preview", module: "piswitch", lanOnly: true },
  { method: "POST", path: "/api/v1/video-mixer/cut", module: "piswitch", lanOnly: true },
  { method: "POST", path: "/api/v1/video-mixer/auto", module: "piswitch", lanOnly: true },
  { method: "POST", path: "/api/v1/video-mixer/ftb", module: "piswitch", lanOnly: true },
  { method: "PUT", path: "/api/v1/video-mixer/dsk/:dsk/tie", module: "piswitch", lanOnly: true },
  { method: "PUT", path: "/api/v1/video-mixer/dsk/:dsk/on-air", module: "piswitch", lanOnly: true },

  // pisound mixer & channels
  { method: "GET", path: "/api/v1/mixes", module: "pisound" },
  { method: "GET", path: "/api/v1/mixes/:mixId", module: "pisound" },
  { method: "POST", path: "/api/v1/mixes/:mixId/master/volume", module: "pisound" },
  { method: "POST", path: "/api/v1/mixes/:mixId/master/mute", module: "pisound" },
  { method: "POST", path: "/api/v1/mixes/:mixId/channels/:channelId", module: "pisound" },
  { method: "POST", path: "/api/v1/mixes/:mixId/channels/:channelId/toggle", module: "pisound" },
  { method: "POST", path: "/api/v1/mics/:channelId/solo", module: "pisound" },
  { method: "POST", path: "/api/v1/mics/:channelId/mute", module: "pisound" },
  { method: "POST", path: "/api/v1/mics/:channelId/gain", module: "pisound" },
  { method: "POST", path: "/api/v1/reset", module: "pisound", setup: true },
  { method: "GET", path: "/api/v1/profiles", module: "pisound" },
  { method: "POST", path: "/api/v1/presets/:presetId/recall", module: "pisound" },
  { method: "GET", path: "/api/v1/sound/status", module: "pisound" },
  { method: "GET", path: "/api/v1/sound", module: "pisound" },
  // pisound DSP write gate and AGC gate: reads for the UI, the switches and the confirm route are setup-class (like reset)
  // PA feedback guard (pisound): read for the UI; the switch and the banner clear are setup-class (LAN for changes)
  { method: "GET", path: "/api/v1/feedback-guard", module: "pisound" },
  { method: "PUT", path: "/api/v1/feedback-guard", module: "pisound", setup: true },
  { method: "POST", path: "/api/v1/feedback-guard/clear-banner", module: "pisound", setup: true },
  // PA feedback detector (pivoice). Reports only, cannot mute, so not setup-class.
  { method: "GET", path: "/api/v1/voice/feedback-guard", module: "pivoice" },
  { method: "PUT", path: "/api/v1/voice/feedback-guard", module: "pivoice" },
  { method: "GET", path: "/api/v1/dsp/gate", module: "pisound" },
  { method: "PUT", path: "/api/v1/dsp/gate", module: "pisound", setup: true },
  { method: "GET", path: "/api/v1/agc/gate", module: "pisound" },
  { method: "PUT", path: "/api/v1/agc/gate", module: "pisound", setup: true },
  { method: "POST", path: "/api/v1/dsp/changes/:changeId/confirm", module: "pisound", setup: true },
  { method: "GET", path: "/api/v1/dsp/changes", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/router", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/outputs", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/sakasti", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/inputs/video", module: "pisound" },
  // pisound DSP discovery: reads for whoever may read DSP values; writes (watch config, sweep start, point propose) are
  // setup-class, so the LAN listener only. Changing an editable point also needs an admin (set by the gateway, see dsp-caller.ts).
  { method: "GET", path: "/api/v1/dsp/catalog", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/catalog/:id", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/drift", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/sweep/:id", module: "pisound" },
  { method: "GET", path: "/api/v1/dsp/watch", module: "pisound" },
  { method: "PUT", path: "/api/v1/dsp/watch", module: "pisound", setup: true },
  { method: "PATCH", path: "/api/v1/dsp/watch/:target", module: "pisound", setup: true },
  { method: "POST", path: "/api/v1/dsp/sweep", module: "pisound", setup: true },
  { method: "POST", path: "/api/v1/dsp/points/:id", module: "pisound", setup: true },
  // pisound DSP meter leases: read-only subscriptions for whoever may read DSP values (LAN, relay, viewer). Not setup-class.
  { method: "GET", path: "/api/v1/dsp/meters/lease", module: "pisound" },
  { method: "POST", path: "/api/v1/dsp/meters/lease", module: "pisound", viewerOk: true },
  { method: "DELETE", path: "/api/v1/dsp/meters/lease/:leaseId", module: "pisound", viewerOk: true },

  // pitally lights
  { method: "GET", path: "/api/v1/lights", module: "pitally" },
  { method: "POST", path: "/api/v1/lights", module: "pitally" },
  { method: "GET", path: "/api/v1/lights/status", module: "pitally" },
  { method: "GET", path: "/api/v1/lights/:id", module: "pitally" },
  { method: "DELETE", path: "/api/v1/lights/:id", module: "pitally", setup: true },
  { method: "POST", path: "/api/v1/lights/:id/state", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/cue", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/call", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/hold", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/brightness", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/cycle", module: "pitally" },
  { method: "POST", path: "/api/v1/lights/:id/segments", module: "pitally", setup: true },

  // pitube broadcasts & streams
  { method: "GET", path: "/api/v1/broadcasts", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/select", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/create", module: "pitube" },
  { method: "PATCH", path: "/api/v1/broadcasts/:id", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/privacy", module: "pitube" },
  { method: "GET", path: "/api/v1/broadcasts/url", module: "pitube" },
  { method: "POST", path: "/api/v1/broadcasts/thumbnail", module: "pitube" },
  { method: "GET", path: "/api/v1/streams", module: "pitube" },
  { method: "POST", path: "/api/v1/streams/create", module: "pitube" },
  { method: "GET", path: "/api/v1/auth/health", module: "pitube" },
  { method: "POST", path: "/api/v1/auth/check", module: "pitube" },
  // pigraphics
  { method: "GET", path: "/api/v1/graphics/active", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/active/show", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/active/hide/:instanceId", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/active/clear", module: "pigraphics" },
  { method: "GET", path: "/api/v1/graphics/bindings", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/bindings", module: "pigraphics" },
  { method: "GET", path: "/api/v1/graphics/templates", module: "pigraphics" },
  { method: "GET", path: "/api/v1/graphics/templates/:id", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/templates", module: "pigraphics", setup: true },
  { method: "DELETE", path: "/api/v1/graphics/templates/:id", module: "pigraphics", setup: true },
  { method: "GET", path: "/api/v1/graphics/assets", module: "pigraphics" },
  { method: "GET", path: "/api/v1/graphics/assets/:id", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/assets", module: "pigraphics" },
  { method: "DELETE", path: "/api/v1/graphics/assets/:id", module: "pigraphics", setup: true },
  { method: "POST", path: "/api/v1/graphics/canva/push", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/canva/off-air", module: "pigraphics" },
  { method: "GET", path: "/api/v1/graphics/stream/status", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/stream/start", module: "pigraphics" },
  { method: "POST", path: "/api/v1/graphics/stream/stop", module: "pigraphics" },

  // piprogram (piprogram 1.0 openapi). LAN gets all of it; the relay gets reads, control, ftb, playlist and audio kill/stop.
  { method: "GET", path: "/api/v1/pipgm/pipelines", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/pipelines/:pipelineId", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/pipelines/:pipelineId/frame.png", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/control", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/ftb", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/audio/stop", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/audio/kill", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist/:itemId", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/cue", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/step", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/play", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/pause", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/feeders", module: "piprogram" },
  // Start and stop publishing of each feed to MediaMTX (live streams, so operate level; all off by default).
  { method: "GET", path: "/api/v1/pipgm/publish", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/publish", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/items", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/items/:itemId", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/items/:itemId/steps", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/items/:itemId/steps/:step/image.png", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/items/:itemId/steps/:step/thumbnail.jpg", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/assets/:assetId", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/tasks/:taskId", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/library/storage", module: "piprogram" },
  // Playlists: the relay may read, load a saved playlist onto a feed and control it. Saving, deleting, generating,
  // importing (POST /playlists) and reordering change what is stored or the whole running order, so they are LAN only.
  { method: "GET", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist/steps", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/playlists", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/playlists/:playlistId", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist/load", module: "piprogram" },
  // Action lists ("Go live" from Canva): read and run. The run route itself refuses a list that routes a projector
  // for the relay (it reads x-ui-role); making and deleting lists is not offered here.
  { method: "GET", path: "/api/v1/action-lists/:id", module: "piprogram" },
  { method: "POST", path: "/api/v1/action-lists/:id/run", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist/order", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/playlist/save", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/playlists", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/playlists/generate", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/playlists/:playlistId", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/playlists/:playlistId", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/pipelines/:pipelineId/config", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/audio", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/pipelines/:pipelineId/audio/play", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/tts/prepare", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/pipelines/:pipelineId/basic-image", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/items/:itemId", module: "piprogram" },
  // Generic library: filters, type/title edits, and the active folder.
  { method: "PATCH", path: "/api/v1/pipgm/items/:itemId", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/usage", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/creators/names", module: "piprogram" },
  { method: "GET", path: "/api/v1/pipgm/library/active", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/library/active/:itemId", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/library/active/:itemId", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/library/active", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/library/active/playlist", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/hymn", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/youtube", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/media", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/pptx", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/:itemId/slides/convert", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/canva", module: "piprogram" },
  { method: "PUT", path: "/api/v1/pipgm/items/:itemId/use-at", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/:itemId/used-on", module: "piprogram" },
  { method: "DELETE", path: "/api/v1/pipgm/items/:itemId/used-on/:date", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/:itemId/prepare", module: "piprogram" },
  { method: "POST", path: "/api/v1/pipgm/items/:itemId/canva/export-package", module: "piprogram" },

  // pirundown-designer
  { method: "GET", path: "/api/v1/designer/state", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/state", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/items", module: "pirundown" },
  { method: "PUT", path: "/api/v1/designer/items/:id", module: "pirundown" },
  { method: "DELETE", path: "/api/v1/designer/items/:id", module: "pirundown" },
  { method: "PATCH", path: "/api/v1/designer/metadata", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/template", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/agent/chat", module: "pirundown" },
  { method: "GET", path: "/api/v1/designer/templates", module: "pirundown" },
  { method: "GET", path: "/api/v1/designer/templates/:id", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/validate", module: "pirundown" },
  { method: "POST", path: "/api/v1/designer/push", module: "pirundown" },

  // pipoe
  { method: "GET", path: "/api/v1/poe", module: "pipoe" },
  { method: "GET", path: "/api/v1/poe/ports/:port", module: "pipoe" },
  { method: "POST", path: "/api/v1/poe/ports/:port/power", module: "pipoe", setup: true },
  { method: "POST", path: "/api/v1/poe/ports/:port/cycle", module: "pipoe", setup: true },

  // pistorage
  { method: "GET", path: "/api/v1/storage/status", module: "pistorage" },
  { method: "GET", path: "/api/v1/storage/objects", module: "pistorage" },
  { method: "GET", path: "/api/v1/storage/objects/:key", module: "pistorage" },
  { method: "PUT", path: "/api/v1/storage/objects/:key", module: "pistorage" },
  { method: "DELETE", path: "/api/v1/storage/objects/:key", module: "pistorage", setup: true },
  { method: "POST", path: "/api/v1/storage/signed-urls", module: "pistorage" },
  { method: "POST", path: "/api/v1/storage/use-at", module: "pistorage" },
  { method: "POST", path: "/api/v1/storage/spool/flush", module: "pistorage", setup: true },
  { method: "POST", path: "/api/v1/storage/cache/prune", module: "pistorage", setup: true },

  // piagent
  { method: "GET", path: "/api/v1/agents", module: "piagent" },
  { method: "POST", path: "/api/v1/agents", module: "piagent" },
  { method: "GET", path: "/api/v1/agents/:id", module: "piagent" },
  { method: "DELETE", path: "/api/v1/agents/:id", module: "piagent", setup: true },
  { method: "POST", path: "/api/v1/agents/:id/stop", module: "piagent" },
  { method: "POST", path: "/api/v1/agent/interrupt", module: "piagent" },
  { method: "POST", path: "/api/v1/chat", module: "piagent" },
  { method: "POST", path: "/api/v1/messages", module: "piagent" },
  { method: "GET", path: "/api/v1/messages/inbox/:agentId", module: "piagent" },
  { method: "POST", path: "/api/v1/messages/ack", module: "piagent" },
  { method: "POST", path: "/api/v1/messages/broadcast", module: "piagent" },
  { method: "GET", path: "/api/v1/models", module: "piagent" },

  // pinotify
  { method: "POST", path: "/api/v1/notify", module: "pinotify" },
  { method: "GET", path: "/api/v1/notify/contacts", module: "pinotify" },
  { method: "POST", path: "/api/v1/notify/contacts", module: "pinotify" },
  { method: "GET", path: "/api/v1/notify/contacts/:slug", module: "pinotify" },
  { method: "PUT", path: "/api/v1/notify/contacts/:slug", module: "pinotify" },
  { method: "DELETE", path: "/api/v1/notify/contacts/:slug", module: "pinotify", setup: true },
  { method: "GET", path: "/api/v1/notify/provider", module: "pinotify" },
  { method: "PUT", path: "/api/v1/notify/provider", module: "pinotify", setup: true },
  { method: "DELETE", path: "/api/v1/notify/provider", module: "pinotify", setup: true },
  { method: "GET", path: "/api/v1/notify/log", module: "pinotify" },
  { method: "GET", path: "/api/v1/notify/outbox", module: "pinotify" },

  // pitimer
  { method: "GET", path: "/api/v1/timers/handoff", module: "pitimer" },
  { method: "GET", path: "/api/v1/timers/status", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/mute", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/unmute", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/parse", module: "pitimer" },
  { method: "GET", path: "/api/v1/timers", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers", module: "pitimer" },
  { method: "GET", path: "/api/v1/timers/:id", module: "pitimer" },
  { method: "PUT", path: "/api/v1/timers/:id", module: "pitimer" },
  { method: "DELETE", path: "/api/v1/timers/:id", module: "pitimer", setup: true },
  { method: "POST", path: "/api/v1/timers/:id/mute", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/:id/unmute", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/:id/run", module: "pitimer" },
  { method: "POST", path: "/api/v1/timers/runs/:runId/cancel", module: "pitimer" },
  { method: "GET", path: "/api/v1/timers/runs", module: "pitimer" },

  // piperception. A camera's Detect button is operate; where detection runs is setup.
  { method: "GET", path: "/api/v1/perception/settings", module: "piperception" },
  { method: "PUT", path: "/api/v1/perception/settings", module: "piperception", setup: true },
  { method: "GET", path: "/api/v1/perception/feeds", module: "piperception" },
  { method: "POST", path: "/api/v1/perception/feeds/:cameraId/start", module: "piperception" },
  { method: "POST", path: "/api/v1/perception/feeds/:cameraId/stop", module: "piperception" },
  { method: "GET", path: "/api/v1/perception/streams", module: "piperception" },
  { method: "POST", path: "/api/v1/perception/streams", module: "piperception", setup: true },
  { method: "POST", path: "/api/v1/perception/streams/:cameraId/start", module: "piperception", setup: true },
  { method: "POST", path: "/api/v1/perception/streams/:cameraId/stop", module: "piperception", setup: true },
  { method: "POST", path: "/api/v1/perception/streams/:cameraId/path", module: "piperception" },
  { method: "GET", path: "/api/v1/perception/tracks", module: "piperception" },
  { method: "GET", path: "/api/v1/perception/pusher", module: "piperception" },
  { method: "POST", path: "/api/v1/perception/events", module: "piperception" },

  // pispace
  { method: "GET", path: "/api/v1/spatial/venue", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/zones", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/zones/:zoneId", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/occluders", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/occluders/:id", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/topdown.svg", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/detection-areas", module: "pispace" },
  { method: "GET", path: "/api/v1/spatial/privacy/focus", module: "pispace" },
  { method: "PUT", path: "/api/v1/spatial/detection-areas", module: "pispace", lanOnly: true },
  { method: "POST", path: "/api/v1/spatial/solve-ptz", module: "pispace" },
  { method: "POST", path: "/api/v1/spatial/project", module: "pispace" },
  { method: "POST", path: "/api/v1/spatial/triangulate", module: "pispace" },

  // event rules (rules-routes.ts): list, state, log, validate, dry run, enable/disable, and create/replace on the LAN.
  // Delete and the inline dry run stay API-only. The static /log and /validate routes come before /:id so they are not
  // read as rule ids. Create and replace are lanOnly (role "lan") and the route checks rules:write, plus rules:admin
  // for a live or armed rule. Enable and disable check their own rights (operate, or write for a permanent enable).
  { method: "GET", path: "/api/v1/rules/handoff", module: "rules" },
  { method: "GET", path: "/api/v1/rules", module: "rules" },
  { method: "GET", path: "/api/v1/rules/log", module: "rules" },
  { method: "POST", path: "/api/v1/rules", module: "rules", lanOnly: true },
  { method: "POST", path: "/api/v1/rules/validate", module: "rules" },
  { method: "GET", path: "/api/v1/rules/:id", module: "rules" },
  { method: "PUT", path: "/api/v1/rules/:id", module: "rules", lanOnly: true },
  { method: "GET", path: "/api/v1/rules/:id/state", module: "rules" },
  { method: "POST", path: "/api/v1/rules/:id/test", module: "rules" },
  { method: "POST", path: "/api/v1/rules/:id/enable", module: "rules" },
  { method: "POST", path: "/api/v1/rules/:id/disable", module: "rules" },
  { method: "POST", path: "/api/v1/rules/enable", module: "rules" },
  { method: "POST", path: "/api/v1/rules/disable", module: "rules" },
];

interface CompiledRule extends UiRouteRule {
  pattern: RegExp;
}

const COMPILED: CompiledRule[] = UI_ROUTES.map((rule) => ({
  ...rule,
  pattern: new RegExp(`^${rule.path.replace(/:[^/]+/g, "[^/]+")}$`)
}));

function isModuleAllowed(ruleModule: string, allowedModules: ReadonlySet<string>): boolean {
  if (ruleModule === "ui") return true;
  if (allowedModules.has(ruleModule)) return true;
  const aliasMap: Record<string, string> = {
    pimatrix: "matrix",
    matrix: "pimatrix",
    pivoice: "voice",
    picam: "cameras",
    cameras: "picam",
    piswitch: "atem",
    atem: "piswitch",
    voice: "pivoice",
    pitube: "stream",
    stream: "pitube",
    piencoder: "outputs",
    outputs: "piencoder",
    piradio: "radio",
    radio: "piradio",
    pisound: "sound",
    sound: "pisound",
    pitally: "tally",
    tally: "pitally",
    lights: "pitally",
    pigraphics: "graphics",
    graphics: "pigraphics",
    piprogram: "pipgm",
    pipgm: "piprogram",
    program: "piprogram",
    pirundown: "rundown",
    rundown: "pirundown",
    designer: "pirundown",
  };
  const alias = aliasMap[ruleModule];
  return Boolean(alias && allowedModules.has(alias));
}

/** The rule for a request, or null when the path/method is not on the allowlist. */
export function findUiRoute(method: string, url: string): UiRouteRule | null {
  const path = url.split("?")[0] ?? "";
  const hit = COMPILED.find((rule) => rule.method === method && rule.pattern.test(path));
  return hit ? { method: hit.method, path: hit.path, module: hit.module, ...(hit.setup ? { setup: true } : {}), ...(hit.lanOnly ? { lanOnly: true } : {}), ...(hit.viewerOk ? { viewerOk: true } : {}) } : null;
}

/** Who a request is. Replaceable: the PIN adapter, or withOidcAuth for Tunnus OIDC tokens. */
export interface UiAuthAdapter {
  /** A session token for valid credentials, or null. Wrong credentials are slowed down by the adapter. */
  login(credentials: { pin?: unknown; token?: unknown; code?: unknown; redirectUri?: unknown; codeVerifier?: unknown }): Promise<string | null>;
  /** The request's role when it carries a valid session, else null. A valid session is extended (sliding expiry). */
  authenticate(request: FastifyRequest, listenerRole: UiRole): Promise<{ role: UiRole; user?: OidcUser; rights?: string[] } | null> | { role: UiRole; user?: OidcUser; rights?: string[] } | null;
  logout(request: FastifyRequest): void;
  /** Set-Cookie value for a session token, and the cookie that clears it. */
  cookie(token: string): string;
  clearCookie(): string;
}

/** No PIN: every request is the listener's role. For tests only; the gateway never builds a listener with it. */
export function createOpenAuth(): UiAuthAdapter {
  return {
    async login() {
      return "";
    },
    authenticate(_request, listenerRole) {
      return { role: listenerRole };
    },
    logout() {
      // nothing to end
    },
    cookie: () => "",
    clearCookie: () => ""
  };
}

/**
 * The client address of a UI request. It is the socket peer. Only when that peer is loopback (the Pi's own nginx in
 * front of the LAN listener) is X-Real-IP used, because nginx overwrites it with $remote_addr; a LAN host that
 * connects to the listener directly is not loopback, so its header is ignored. X-Forwarded-For is never read.
 */
export function clientAddress(request: FastifyRequest): string {
  const strip = (a: string): string => a.replace(/^::ffff:/, "");
  const peer = strip(request.socket.remoteAddress ?? "");
  if (peer === "127.0.0.1" || peer === "::1") {
    const real = request.headers["x-real-ip"];
    if (typeof real === "string" && real.trim()) return strip(real.trim());
  }
  return peer;
}

/** Requests from these addresses count as signed in without a PIN (the operator PC on the LAN listener). */
export function withTrustedAddresses(inner: UiAuthAdapter, addresses: readonly string[]): UiAuthAdapter {
  if (addresses.length === 0) return inner;
  const trusted = new Set(addresses);
  return {
    ...inner,
    async authenticate(request, listenerRole) {
      if (trusted.has(clientAddress(request))) return { role: listenerRole };
      return inner.authenticate(request, listenerRole);
    }
  };
}

/**
 * Wraps UI authentication to support Tunnus OIDC Bearer tokens and PKCE user tokens.
 * Maps Tunnus church groups to picontrol UI roles:
 * - picontrol-admin -> role "lan" (full operate and setup access)
 * - picontrol-operator -> role listenerRole (live operate access)
 * - picontrol-viewer -> role "viewer" (confidence read-only)
 */
export function withOidcAuth(inner: UiAuthAdapter, oidcVerifier?: OidcVerifier | undefined, listenerRole: UiRole = "lan"): UiAuthAdapter {
  if (!oidcVerifier) return inner;

  // A Tunnus admin always gets the full "lan" role, on every listener.
  const oidcRole = (user: OidcUser): UiRole => user.isAdmin
    ? "lan"
    : user.isOperator
      ? listenerRole
      : "viewer";
  const oidcRights = (user: OidcUser): string[] => user.isAdmin
    ? ["*:admin", "*:write", "*:read"]
    : user.isOperator
      ? ["*:write", "*:read"]
      : ["*:read"];

  const oidcSessions = new Map<string, { role: UiRole; user: OidcUser; rights: string[]; expires: number }>();

  return {
    ...inner,
    async login(credentials) {
      if (typeof credentials.code === "string" && credentials.code.trim()) {
        try {
          const redirectUri = typeof credentials.redirectUri === "string" ? credentials.redirectUri.trim() : "";
          const codeVerifier = typeof credentials.codeVerifier === "string" ? credentials.codeVerifier.trim() : "";
          if (!redirectUri || !codeVerifier) return null;
          const tokenRes = await fetch(`${oidcVerifier.issuer}/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: oidcVerifier.clientId,
              code: credentials.code.trim(),
              redirect_uri: redirectUri,
              code_verifier: codeVerifier
            })
          });
          if (!tokenRes.ok) return null;
          const tokenData = await tokenRes.json() as { access_token?: string; id_token?: string };
          const token = tokenData.access_token || tokenData.id_token;
          if (!token) return null;
          const user = await oidcVerifier.verify(token);
          const role = oidcRole(user);
          const sessionToken = randomBytes(32).toString("base64url");
          oidcSessions.set(sha256(sessionToken).toString("hex"), {
            role,
            user,
            rights: oidcRights(user),
            expires: Date.now() + SESSION_MS
          });
          return sessionToken;
        } catch {
          return null;
        }
      }
      if (typeof credentials.token === "string" && credentials.token.trim()) {
        try {
          const user = await oidcVerifier.verify(credentials.token.trim());
          const role = oidcRole(user);
          const sessionToken = randomBytes(32).toString("base64url");
          oidcSessions.set(sha256(sessionToken).toString("hex"), {
            role,
            user,
            rights: oidcRights(user),
            expires: Date.now() + SESSION_MS
          });
          return sessionToken;
        } catch {
          return null;
        }
      }
      return inner.login(credentials);
    },
    async authenticate(request, listenerRole) {
      // 1. Direct Bearer token from header
      const authHeader = request.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        const token = authHeader.slice(7).trim();
        if (token.startsWith("ey")) {
          try {
            const user = await oidcVerifier.verify(token);
            const role = oidcRole(user);
            return { role, user, rights: oidcRights(user) };
          } catch {
            // fall through to session cookie or inner auth
          }
        }
      }

      // 2. OIDC session cookie
      const cookie = cookieValue(request, UI_COOKIE);
      if (cookie) {
        const key = sha256(cookie).toString("hex");
        const oidcSession = oidcSessions.get(key);
        if (oidcSession) {
          if (oidcSession.expires < Date.now()) {
            oidcSessions.delete(key);
          } else {
            oidcSession.expires = Date.now() + SESSION_MS;
            return { role: oidcSession.role, user: oidcSession.user, rights: oidcSession.rights };
          }
        }
      }

      return inner.authenticate(request, listenerRole);
    },
    logout(request) {
      const cookie = cookieValue(request, UI_COOKIE);
      if (cookie) {
        oidcSessions.delete(sha256(cookie).toString("hex"));
      }
      inner.logout(request);
    }
  };
}

export const UI_COOKIE = "picontrol_ui";
/** A session lasts 24 h from the last request (sliding), never longer than SESSION_MAX_MS from the login. */
const SESSION_MS = 24 * 60 * 60 * 1000;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function cookieValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

export interface PinAuthOptions {
  pin: string;
  now?: () => number;
  /** Cookie SameSite. "Strict" for the LAN; "None" for the relay, whose page is served from another site (needs Secure). */
  sameSite?: "Strict" | "None";
  /** Set the Secure flag on the session cookie (required with SameSite=None). */
  secure?: boolean;
  /** Pause after a wrong PIN, to slow guessing. */
  failDelayMs?: number;
}

/** PIN login. Only a SHA-256 digest of the PIN is kept; sessions live in memory (a restart asks for the PIN again). */
export function createPinAuth(options: PinAuthOptions): UiAuthAdapter {
  const pinDigest = sha256(options.pin);
  const sessions = new Map<string, number>();
  const now = options.now ?? Date.now;
  const failDelayMs = options.failDelayMs ?? 600;
  const sameSite = options.sameSite ?? "Strict";
  const secureFlag = options.secure || sameSite === "None" ? "; Secure" : "";
  return {
    async login(credentials) {
      const given = typeof credentials.pin === "string" ? sha256(credentials.pin) : null;
      if (!given || !timingSafeEqual(given, pinDigest)) {
        await new Promise((resolve) => setTimeout(resolve, failDelayMs));
        return null;
      }
      const token = randomBytes(32).toString("base64url");
      sessions.set(sha256(token).toString("hex"), now() + SESSION_MS);
      return token;
    },
    authenticate(request, listenerRole) {
      const token = cookieValue(request, UI_COOKIE);
      if (!token) return null;
      const key = sha256(token).toString("hex");
      const expires = sessions.get(key);
      if (expires === undefined) return null;
      if (expires < now()) {
        sessions.delete(key);
        return null;
      }
      // Activity refreshes the 24 h window.
      sessions.set(key, now() + SESSION_MS);
      return { role: listenerRole };
    },
    logout(request) {
      const token = cookieValue(request, UI_COOKIE);
      if (token) sessions.delete(sha256(token).toString("hex"));
    },
    cookie: (token) => `${UI_COOKIE}=${token}; Path=/; HttpOnly; SameSite=${sameSite}${secureFlag}; Max-Age=${SESSION_MS / 1000}`,
    clearCookie: () => `${UI_COOKIE}=; Path=/; HttpOnly; SameSite=${sameSite}${secureFlag}; Max-Age=0`
  };
}

export interface ForwardedResponse {
  statusCode: number;
  contentType: string;
  body: string | Buffer;
}

/** Runs an allowlisted request: in-process for gateway routes, over HTTP for upstream modules (pitube). */
export type UiForward = (rule: UiRouteRule, request: { method: UiMethod; url: string; body: unknown; role?: UiRole; admin?: boolean; subject?: string }) => Promise<ForwardedResponse>;

/** Event types the picontrol UI may receive. Transcripts, rundown, world state, perception and tracking are left out. */
export const UI_EVENT_TYPES = ["camera", "matrix", "encoder", "atem", "youtube", "pivoice", "pivoice-activity", "pisound", "ecosystem"] as const;

/** Opens the gateway event stream for the UI; the listener passes the query it wants (types are always forced). */
export type UiEventOpen = (query: string, signal: AbortSignal) => Promise<{ status: number; body: ReadableStream<Uint8Array> | null }>;

/** Stored files the UI listeners may cache with a content-hash ETag: the rundown designer state, the pipgm items and the graphics library. */
const UI_STORED_PATH = /^\/api\/v1\/(designer\/state|pipgm\/items|graphics\/templates)(\/|$)/;

/** What the internet relay may do beyond operate routes: setup routes, ATEM/video-mixer routes, and the camera preview. */
export type RemoteCapability = "setup" | "atem" | "preview";

/**
 * Stopgap (piecosystem 6d), on only while PIGATEWAY_ACCESS_ENFORCE is `on`: timer create and edit are setup-class on the
 * relay until the command list and level checks are live. With enforcement off, nothing changes.
 */
export function isTimerEditStopgap(method: string, path: string): boolean {
  return (method === "POST" && path === "/api/v1/timers") || ((method === "PUT" || method === "DELETE") && /^\/api\/v1\/timers\/[^/]+$/.test(path));
}

export interface UiListenerOptions {
  /** Opens the live event stream (SSE) from the gateway. Without it the stream answers 404. */
  openEvents?: UiEventOpen | undefined;
  role: UiRole;
  auth: UiAuthAdapter;
  forward: UiForward;
  corsOrigins?: string[] | undefined;
  /** Modules this listener serves; undefined = all. A route of a module not in the set answers 404. */
  modules?: ReadonlySet<string> | undefined;
  /** Timer create and edit need setup-class on this listener (see isTimerEditStopgap). Set only while enforcement is on. */
  timerStopgap?: boolean | undefined;
  /**
   * Relay only: whether this session may use a remote capability (env gate, soft gate and Tunnus rights, see
   * ui-setup.ts). Without it the relay refuses setup, ATEM and the preview.
   */
  remoteGate?: ((capability: RemoteCapability, session: { role: UiRole; user?: OidcUser; rights?: string[] }) => boolean) | undefined;
  /** Camera preview HLS base, e.g. http://127.0.0.1:8888 (MediaMTX). Unset = the preview route answers 404. */
  previewUpstream?: string | undefined;
  logger: FastifyBaseLogger;
}

/** Builds one UI listener app. The caller listens on it (LAN: 0.0.0.0, relay: 127.0.0.1). */
/** Media, PPTX and Canva packages are uploaded through the UI (piprogram takes 50 MB as base64). */
const UI_UPLOAD_BODY_LIMIT = 60 * 1024 * 1024;
/** Without a session a request may not carry more than this, so the big limit does not help anonymous callers. */
const UI_ANON_BODY_LIMIT = 256 * 1024;

export function buildUiListener(options: UiListenerOptions): FastifyInstance {
  const app = Fastify({ trustProxy: false, loggerInstance: options.logger.child({ component: `ui-${options.role}` }), disableRequestLogging: true, bodyLimit: UI_UPLOAD_BODY_LIMIT });
  const allowedOrigins = new Set(options.corsOrigins ?? []);
  const originFor = (origin: string | undefined): string | null => (origin && allowedOrigins.has(origin) ? origin : null);

  app.addHook("onRequest", async (request, reply) => {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (declared > UI_ANON_BODY_LIMIT && !(await options.auth.authenticate(request, options.role))) {
      return reply.code(401).send({ error: { code: "LOGIN_REQUIRED", message: "Log in with the PIN" } });
    }
    if (request.method !== "OPTIONS") return;
    const allowed = originFor(request.headers.origin);
    if (!allowed) return reply.code(403).send();
    return reply
      .code(204)
      .header("Access-Control-Allow-Origin", allowed)
      .header("Access-Control-Allow-Credentials", "true")
      .header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
      .header("Access-Control-Allow-Headers", "Content-Type, Authorization")
      .header("Access-Control-Max-Age", "600")
      .header("Vary", "Origin")
      .send();
  });
  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("Vary", "Origin");
    const allowed = originFor(request.headers.origin);
    if (allowed) {
      reply.header("Access-Control-Allow-Origin", allowed);
      reply.header("Access-Control-Allow-Credentials", "true");
    }
    return payload;
  });
  // Caching: the UI listeners send no-store, except stored files (images, the rundown designer state and the library).
  // Those get an ETag from their content hash and are revalidated (no-cache), so an unchanged file answers 304.
  app.addHook("onSend", async (request, reply, payload) => {
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    const path = request.url.split("?")[0] ?? "";
    const stored = request.method === "GET" && reply.statusCode === 200
      && (String(reply.getHeader("content-type") ?? "").startsWith("image/") || UI_STORED_PATH.test(path));
    if (!stored || !(typeof payload === "string" || Buffer.isBuffer(payload))) return payload;
    const etag = `"${createHash("sha256").update(payload).digest("hex").slice(0, 32)}"`;
    reply.header("etag", etag);
    reply.header("cache-control", "no-cache");
    if (request.headers["if-none-match"] === etag) {
      reply.code(304);
      return "";
    }
    return payload;
  });
  app.addHook("onResponse", async (request, reply) => {
    request.log.info({ event: "http_request", method: request.method, route: request.routeOptions?.url ?? "(unmatched)", status: reply.statusCode }, "request");
  });

  // Activity keeps the browser cookie alive as long as the server-side session (24 h sliding).
  app.addHook("onSend", async (request, reply, payload) => {
    const token = cookieValue(request, UI_COOKIE);
    if (token && reply.statusCode < 400 && !reply.hasHeader("Set-Cookie") && request.url !== "/ui/api/logout") {
      const cookie = options.auth.cookie(token);
      if (cookie && (await options.auth.authenticate(request, options.role))) reply.header("Set-Cookie", cookie);
    }
    return payload;
  });

  app.get("/health", async () => ({ ok: true, role: options.role }));

  app.post<{ Body: { pin?: unknown; token?: unknown; code?: unknown; redirectUri?: unknown; codeVerifier?: unknown } | undefined }>("/ui/api/login", async (request, reply) => {
    const token = await options.auth.login(request.body ?? {});
    if (token === null) {
      const isTokenLogin = typeof request.body?.token === "string";
      const isCodeLogin = typeof request.body?.code === "string";
      return reply.code(401).send({
        error: {
          code: isCodeLogin ? "INVALID_OIDC_CODE" : isTokenLogin ? "INVALID_TOKEN" : "WRONG_PIN",
          message: isCodeLogin ? "Invalid or expired Tunnus authorization code" : isTokenLogin ? "Invalid Tunnus token" : "Wrong PIN"
        }
      });
    }
    const cookie = options.auth.cookie(token);
    if (cookie) reply.header("Set-Cookie", cookie);
    const session = await options.auth.authenticate(request, options.role);
    return reply.send({
      role: session?.role ?? options.role,
      user: (session as { user?: unknown })?.user,
      rights: (session as { rights?: string[] })?.rights
    });
  });
  app.post("/ui/api/logout", async (request, reply) => {
    options.auth.logout(request);
    return reply.header("Set-Cookie", options.auth.clearCookie()).send({ ok: true });
  });
  app.get("/ui/api/session", async (request, reply) => {
    const session = await options.auth.authenticate(request, options.role);
    if (!session) return reply.code(401).send({ error: { code: "LOGIN_REQUIRED", message: "Log in with the PIN" } });
    // listener says which listener answered: "relay" means the page is outside the LAN, even for a Tunnus admin (role lan).
    return {
      role: session.role,
      listener: options.role,
      user: (session as { user?: unknown })?.user,
      rights: (session as { rights?: string[] })?.rights
    };
  });

  // Live events (SSE): a read-only stream of a fixed set of event types, session required. The client cannot widen
  // the set: `types` is always replaced, only a short `client` label is passed on.
  app.get("/api/v1/events", async (request, reply) => {
    if (!options.openEvents) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not available on the picontrol UI" } });
    if (!(await options.auth.authenticate(request, options.role))) {
      return reply.code(401).send({ error: { code: "LOGIN_REQUIRED", message: "Log in with the PIN" } });
    }
    const client = (request.query as { client?: unknown }).client;
    const params = new URLSearchParams({ types: UI_EVENT_TYPES.join(",") });
    if (typeof client === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(client)) params.set("client", client);
    const abort = new AbortController();
    request.raw.on("close", () => abort.abort());
    let upstream: Awaited<ReturnType<UiEventOpen>>;
    try {
      upstream = await options.openEvents(params.toString(), abort.signal);
    } catch {
      return reply.code(502).send({ error: { code: "UPSTREAM_UNAVAILABLE", message: "Event stream not available" } });
    }
    if (upstream.status !== 200 || !upstream.body) return reply.code(502).send({ error: { code: "UPSTREAM_UNAVAILABLE", message: "Event stream not available" } });
    const last = request.headers["last-event-id"];
    void last; // transcripts are not offered, so there is nothing to replay
    return reply
      .header("Content-Type", "text/event-stream")
      .header("Cache-Control", "no-cache, no-transform")
      .header("X-Accel-Buffering", "no")
      .send(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream<Uint8Array>));
  });

  // Camera preview: MediaMTX HLS, read through this listener so the internet relay can reach it behind the Tunnus
  // login. WebRTC needs UDP straight to the Pi, so it cannot pass the relay; HLS is plain HTTP.
  app.get("/api/v1/preview/*", async (request, reply) => {
    const session = await options.auth.authenticate(request, options.role);
    if (!session) return reply.code(401).send({ error: { code: "LOGIN_REQUIRED", message: "Log in with the PIN" } });
    if (options.role === "relay" && options.remoteGate?.("preview", session) !== true) {
      return reply.code(403).send({ error: { code: "PREVIEW_NOT_ON_THIS_LOGIN", message: "The camera preview is not available to this login through the internet relay" } });
    }
    if (!options.previewUpstream) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "The camera preview is not configured" } });
    const rest = String((request.params as { "*"?: string })["*"] ?? "");
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)*$/.test(rest) || rest.split("/").includes("..")) {
      return reply.code(400).send({ error: { code: "BAD_PATH", message: "Bad preview path" } });
    }
    const target = new URL(rest, options.previewUpstream.endsWith("/") ? options.previewUpstream : `${options.previewUpstream}/`);
    const queryAt = request.url.indexOf("?");
    if (queryAt >= 0) target.search = request.url.slice(queryAt);
    const ac = new AbortController();
    request.raw.on("close", () => ac.abort());
    // MediaMTX sets a cookie and redirects to the same URL with cookieCheck=1 before it serves HLS. The cookie goes
    // both ways, and the redirect is rewritten to the relay path so the browser never sees the Pi's internal address.
    const upstreamHeaders: Record<string, string> = {};
    const cookie = request.headers.cookie;
    if (cookie) upstreamHeaders.cookie = cookie;
    let upstream: Response;
    try {
      upstream = await fetch(target, { method: "GET", headers: upstreamHeaders, redirect: "manual", signal: ac.signal });
    } catch {
      return reply.code(502).send({ error: { code: "PREVIEW_UNAVAILABLE", message: "The camera preview is not reachable" } });
    }
    reply.code(upstream.status);
    reply.header("content-type", upstream.headers.get("content-type") ?? "application/octet-stream");
    reply.header("cache-control", "no-store");
    const location = upstream.headers.get("location");
    if (location) {
      // Relative to the requested file, so the browser resolves it under whatever prefix the relay is served from.
      // The VPS serves the relay under /picontrol, which this listener does not see: an absolute path would miss it.
      const abs = new URL(location, target);
      reply.header("location", `${abs.pathname.split("/").pop() ?? ""}${abs.search}`);
    }
    const setCookies = upstream.headers.getSetCookie?.() ?? [];
    if (setCookies.length > 0) reply.header("set-cookie", setCookies);
    if (!upstream.body) return reply.send("");
    return reply.send(Readable.fromWeb(upstream.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>));
  });

  // Module routes. Anything not on the allowlist answers 404, so the listener does not describe the gateway.
  app.route({
    method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    url: "/api/v1/*",
    handler: async (request, reply) => {
      const rule = findUiRoute(request.method, request.url);
      if (!rule || (options.modules && !isModuleAllowed(rule.module, options.modules))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not available on the picontrol UI" } });
      const session = await options.auth.authenticate(request, options.role);
      if (!session) {
        return reply.code(401).send({ error: { code: "LOGIN_REQUIRED", message: "Log in with the PIN" } });
      }
      if (session.role === "viewer" && !rule.viewerOk && !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
        return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Viewer role does not have permission to execute mutating commands" } });
      }
      const setupClass = rule.setup || (options.timerStopgap === true && isTimerEditStopgap(request.method, request.url.split("?")[0] ?? ""));
      if ((setupClass || rule.lanOnly) && session.role !== "lan") {
        return reply.code(403).send({ error: { code: "SETUP_NOT_ON_THIS_LISTENER", message: "Setup is not available through the internet relay" } });
      }
      // Through the relay, setup and ATEM routes also need the remote gates (env, soft config, Tunnus rights).
      if (options.role === "relay" && (setupClass || rule.lanOnly)) {
        const capability: RemoteCapability = setupClass ? "setup" : "atem";
        if (options.remoteGate?.(capability, session) !== true) {
          return reply.code(403).send({ error: { code: "REMOTE_GATE_CLOSED", message: `Remote ${capability} is closed for this login` } });
        }
      }
      // admin: an OIDC picontrol-admin session on the LAN listener. A PIN session is never admin.
      const admin = session.role === "lan" && session.user?.isAdmin === true;
      const forwarded = await options.forward(rule, { method: request.method as UiMethod, url: request.url, body: request.body, role: session.role, admin, ...(session.user?.sub ? { subject: session.user.sub } : {}) });
      return reply.code(forwarded.statusCode).type(forwarded.contentType).send(forwarded.body);
    }
  });

  return app;
}
