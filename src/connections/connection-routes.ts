/**
 * GET /api/v1/connections: a small, read-only snapshot of connection states that pigateway already holds in memory.
 *
 * Built for the operator alert box (through pinotify). Each item is "connected", "off", "waiting" or "unknown":
 *   connected - the device or link is up now, by the state pigateway holds
 *   off       - pigateway holds a state and it is not connected (for example the AV rack is switched off)
 *   waiting   - nothing is wrong and nothing is expected yet: the caption stream is closed on purpose because there
 *               has been no speech (pigateway closes it after the idle time and opens it again on speech)
 *   unknown   - pigateway holds no state for it
 * Nothing is polled and nothing is fanned out to other apps for this request. A state that would need a call to
 * another app is reported as unknown. `lastSeenAt` is given only where pigateway already keeps that time.
 */
import type { FastifyInstance } from "fastify";
import type { FaultSnapshot } from "../faults/fault-poller.js";

export type ConnectionState = "connected" | "off" | "waiting" | "unknown";

export interface ConnectionItem {
  id: string;
  label: string;
  state: ConnectionState;
  /** Whether it is configured here, or null when pigateway does not say. */
  configured: boolean | null;
  /** ISO time it was last seen, or null when pigateway does not keep that time for it. */
  lastSeenAt: string | null;
}

/** Readiness of the selected broadcast, for the box's one line. "unknown" when pitube has not reported one. */
export interface BroadcastLine {
  state: "none" | "not_ready" | "ready" | "live" | "ended" | "unknown";
  id: string | null;
  title: string | null;
  startsAt: string | null;
  missing: string[];
  encoder: "sending" | "not_sending" | "unknown";
}

export function buildBroadcastLine(raw: BroadcastLine | undefined): BroadcastLine {
  return raw ?? { state: "unknown", id: null, title: null, startsAt: null, missing: [], encoder: "unknown" };
}

export interface ConnectionSources {
  atem: () => { configured?: boolean; connected: boolean } | undefined;
  encoder: () => { configured?: boolean; connected: boolean } | undefined;
  soundweb: () => { connected: boolean; lastSeenAt?: string | null } | undefined;
  pivoice: () => { connected: boolean; lastSeenAt?: string | null } | undefined;
  auditor: () => { configured?: boolean; connected: boolean; lastEventAt?: string | null } | undefined;
  youtube: () => { state?: string } | undefined;
  cameras: () => Array<{ id: string; connection: string }>;
  /** The selected YouTube broadcast's readiness, as pitube reported it (in memory, no call). */
  broadcast?: () => BroadcastLine | undefined;
  /** Camera freezes (picam) and timer results (pitimer), as last read by the fault poller (in memory, no call). */
  faults?: () => FaultSnapshot | undefined;
  /** The PiVoice session record that decides when the caption stream should be open (in memory, no call). */
  voiceSession?: () => { configured: boolean; session: string } | undefined;
}

const flag = (connected: boolean | undefined): ConnectionState => (connected === undefined ? "unknown" : connected ? "connected" : "off");

/**
 * The auditor (caption stream) state. While PiVoice has no open session, the stream is closed on purpose, so
 * "waiting" is not a fault. An open session needs a live stream; a failed session start is a fault.
 */
export function auditorState(
  auditor: { connected: boolean } | undefined,
  voice: { configured: boolean; session: string } | undefined
): ConnectionState {
  const connected = flag(auditor?.connected);
  if (!voice?.configured) return connected;
  switch (voice.session) {
    case "closed":
    case "stopping":
    case "starting":
      return "waiting";
    case "open":
      return connected;
    case "error":
      return "off";
    default:
      return "unknown";
  }
}

/** Builds the items from the in-memory sources. A source that is missing or throws reads as unknown. */
export function buildConnections(sources: ConnectionSources): ConnectionItem[] {
  const safe = <T,>(fn: () => T | undefined): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const item = (id: string, label: string, state: ConnectionState, configured: boolean | null = null, lastSeenAt: string | null = null): ConnectionItem => ({
    id,
    label,
    state,
    configured,
    lastSeenAt
  });

  const atem = safe(sources.atem);
  const encoder = safe(sources.encoder);
  const soundweb = safe(sources.soundweb);
  const pivoice = safe(sources.pivoice);
  const auditor = safe(sources.auditor);
  const voice = sources.voiceSession ? safe(sources.voiceSession) : undefined;
  const youtube = safe(sources.youtube);
  const cameras = safe(sources.cameras) ?? [];
  const camera = (id: string): ConnectionItem => {
    const cam = cameras.find((c) => c.id === id);
    if (!cam) return item(id, id, "unknown");
    const state: ConnectionState = cam.connection === "connected" ? "connected" : cam.connection === "disconnected" ? "off" : "unknown";
    return item(id, id, state, true);
  };

  return [
    item("atem", "ATEM", flag(atem?.connected), atem?.configured ?? null),
    item("encoder", "Encoder", flag(encoder?.connected), encoder?.configured ?? null),
    item("soundweb", "Sound system", flag(soundweb?.connected), null, soundweb?.lastSeenAt ?? null),
    camera("cam1"),
    camera("cam2"),
    item("pivoice", "Voice (pivoice)", flag(pivoice?.connected), null, pivoice?.lastSeenAt ?? null),
    item("auditor", "Auditor (captions)", auditorState(auditor, voice), auditor?.configured ?? null, auditor?.lastEventAt ?? null),
    // YouTube reports the broadcast state, not a link. A known, non-error state counts as connected here.
    item(
      "youtube",
      "YouTube",
      youtube?.state === undefined ? "unknown" : ["error", "failed"].includes(youtube.state) ? "off" : "connected",
      null
    )
  ];
}

const safe = <T,>(fn: (() => T | undefined) | undefined): T | undefined => {
  try {
    return fn?.();
  } catch {
    return undefined;
  }
};

export function registerConnectionRoutes(app: FastifyInstance, sources: ConnectionSources): void {
  app.get("/api/v1/connections", async () => ({
    service: "pigateway",
    at: new Date().toISOString(),
    items: buildConnections(sources),
    broadcast: buildBroadcastLine(safe(sources.broadcast)),
    faults: safe(sources.faults) ?? null
  }));
}
