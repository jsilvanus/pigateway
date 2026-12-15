import { EventEmitter } from "node:events";
import type { PiVoiceTelemetry } from "./pivoice/telemetry.js";
import type { PiSoundTelemetry } from "./pisound/telemetry.js";
import type { TranscriptEvent } from "./transcripts/transcript-hub.js";
import type { TranslationEvent } from "./transcripts/translation-hub.js";
import type { EcosystemStatus } from "./ecosystem/ecosystem-tracker.js";
import type { FreedTelemetry } from "./camera/freed-receiver.js";
import type { RundownStatusSnapshot } from "./rundown/rundown-store.js";
import type { WorldState } from "./world/world-state.js";

export interface CameraEventPayload {
  id: string;
  action: string;
  streaming?: boolean;
  presetId?: number;
  thumbnail?: string;
  smartFrame?: string;
  privacyBlur?: boolean;
  focusMode?: string;
  position?: { pan: number; tilt: number; zoom: number };
}

export interface MatrixEventPayload {
  locked: boolean;
  routes: Record<number, number | null>;
  lastChange?: { input: number; output: number };
}

export interface ActionEventPayload {
  actor: string;
  action: string;
  params: Record<string, unknown>;
  ok: boolean;
  target?: string | undefined;
  error?: string | undefined;
  timestamp: string;
}

export interface SpatialScenePayload {
  updatedAt: string;
  activeZones: string[];
  subjects: Array<{
    trackId: number;
    sourceCameraId: string;
    position: { x: number; y: number; z: number };
    headHeight?: number | undefined;
    zoneId: string | null;
    zoneName: string | null;
    confidence: number;
    label: string;
    lastSeenAt: string;
  }>;
  cameras: Record<string, unknown>;
}

export interface SpatialZoneEventPayload {
  event: "entered" | "left";
  trackId: number;
  zoneId: string;
  zoneName: string;
  sourceCameraId: string;
  position?: { x: number; y: number; z: number } | undefined;
  timestamp: string;
}

export interface ScreenTrackingObject {
  trackId: number;
  confidence: number;
  classId: number;
  bbox: [ymin: number, xmin: number, ymax: number, xmax: number];
  rect: { x: number; y: number; w: number; h: number };
  velocity?: { vx: number; vy: number } | undefined;
  label?: string | undefined;
}

export interface ScreenTrackingPayload {
  cameraId: string;
  sequence: number;
  timestampMs: number;
  objects: ScreenTrackingObject[];
}

export interface PerceptionEventPayload {
  cameraId: string;
  objects: Array<{
    trackId: number;
    bbox: { x: number; y: number; w: number; h: number } | [number, number, number, number];
    label?: string | undefined;
    confidence?: number | undefined;
    velocity?: { vx: number; vy: number } | undefined;
  }>;
  timestamp?: string | undefined;
}

export interface SoundMusicEventPayload {
  state: "start" | "end";
  /** pivoice capture clock, epoch ms, when the label changed. */
  at: number;
  confidence: number | null;
}

/** A sound-classifier tag from the Auditor (start/end), e.g. tag "Taputusta" with label "[Taputusta]". */
export interface SoundTagEventPayload {
  event: "start" | "end";
  tag: string;
  label: string;
  at: string;
}

export type RuleEventState = "fired" | "recovered" | "enabled" | "disabled" | "tripped" | "suppressed";

/**
 * Published by the rules engine (src/rules/engine.ts). `actor` and `depth` are set only on events emitted by a
 * rule's own action (actor `rule:<id>`), so rules can ignore their own output and cap chain depth.
 */
export interface RuleEventPayload {
  ruleId: string;
  name: string;
  state: RuleEventState;
  reason?: string | undefined;
  /** ISO timestamp. */
  at: string;
  actor?: string | undefined;
  depth?: number | undefined;
  detail?: Record<string, unknown> | undefined;
}

export type GatewayEvent =
  | { type: "sound.music"; data: SoundMusicEventPayload }
  | { type: "sound.tag"; data: SoundTagEventPayload }
  | { type: "camera"; data: CameraEventPayload }
  | { type: "freed"; data: FreedTelemetry }
  | { type: "atem"; data: unknown }
  | { type: "matrix"; data: MatrixEventPayload }
  | { type: "encoder"; data: unknown }
  | { type: "youtube"; data: unknown }
  | { type: "pivoice"; data: PiVoiceTelemetry }
  | { type: "pisound"; data: PiSoundTelemetry }
  | { type: "pivoice-activity"; data: unknown }
  | { type: "transcript"; data: TranscriptEvent }
  | { type: "translation"; data: TranslationEvent }
  | { type: "ecosystem"; data: EcosystemStatus }
  | { type: "action"; data: ActionEventPayload }
  | { type: "rundown"; data: RundownStatusSnapshot }
  | { type: "spatial"; data: SpatialScenePayload }
  | { type: "spatial-zone"; data: SpatialZoneEventPayload }
  | { type: "perception"; data: PerceptionEventPayload | unknown }
  | { type: "screen-tracking"; data: ScreenTrackingPayload }
  | { type: "world-state"; data: WorldState }
  | { type: "rule"; data: RuleEventPayload }
  | { type: "ready"; data: { status: string; time: string } };

export class GatewayEventBroker {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: GatewayEvent): void {
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }

  listenerCount(): number {
    return this.emitter.listenerCount("event");
  }
}
