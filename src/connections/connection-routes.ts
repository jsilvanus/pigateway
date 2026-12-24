/**
 * GET /api/v1/connections: a small, read-only snapshot of connection states that pigateway already holds in memory.
 *
 * Built for the operator alert box (through pinotify). Each item is "connected", "off" or "unknown":
 *   connected - the device or link is up now, by the state pigateway holds
 *   off       - pigateway holds a state and it is not connected (for example the AV rack is switched off)
 *   unknown   - pigateway holds no state for it
 * Nothing is polled and nothing is fanned out to other apps for this request. A state that would need a call to
 * another app is reported as unknown. `lastSeenAt` is given only where pigateway already keeps that time.
 */
import type { FastifyInstance } from "fastify";

export type ConnectionState = "connected" | "off" | "unknown";

export interface ConnectionItem {
  id: string;
  label: string;
  state: ConnectionState;
  /** Whether it is configured here, or null when pigateway does not say. */
  configured: boolean | null;
  /** ISO time it was last seen, or null when pigateway does not keep that time for it. */
  lastSeenAt: string | null;
}

export interface ConnectionSources {
  atem: () => { configured?: boolean; connected: boolean } | undefined;
  encoder: () => { configured?: boolean; connected: boolean } | undefined;
  soundweb: () => { connected: boolean; lastSeenAt?: string | null } | undefined;
  pivoice: () => { connected: boolean; lastSeenAt?: string | null } | undefined;
  auditor: () => { configured?: boolean; connected: boolean; lastEventAt?: string | null } | undefined;
  youtube: () => { state?: string } | undefined;
  cameras: () => Array<{ id: string; connection: string }>;
}

const flag = (connected: boolean | undefined): ConnectionState => (connected === undefined ? "unknown" : connected ? "connected" : "off");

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
    item("auditor", "Auditor (captions)", flag(auditor?.connected), auditor?.configured ?? null, auditor?.lastEventAt ?? null),
    // YouTube reports the broadcast state, not a link. A known, non-error state counts as connected here.
    item(
      "youtube",
      "YouTube",
      youtube?.state === undefined ? "unknown" : ["error", "failed"].includes(youtube.state) ? "off" : "connected",
      null
    )
  ];
}

export function registerConnectionRoutes(app: FastifyInstance, sources: ConnectionSources): void {
  app.get("/api/v1/connections", async () => ({
    service: "pigateway",
    at: new Date().toISOString(),
    items: buildConnections(sources)
  }));
}
