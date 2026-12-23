import type { FastifyBaseLogger } from "fastify";
import { currentCallerLevel } from "../access/context.js";
import type { AccessLevel } from "../access/levels.js";

export interface PiSoundClientOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  /** One key per level, sent for a caller of that level (PIGATEWAY_PISOUND_KEY_<LEVEL>). Unset levels use `token`. */
  levelKeys?: Partial<Record<AccessLevel, string>> | undefined;
  fetchFn?: typeof fetch;
  logger?: FastifyBaseLogger | undefined;
}

/** pisound's answer as it came: HTTP status, content type and parsed (JSON) or text body. */
export interface PiSoundResponse<T = unknown> {
  status: number;
  contentType: string;
  body: T;
}

/** Per-call options. `role: "admin"` sends x-pisound-role: admin; the gateway sets it only for an admin it has verified. */
export interface PiSoundCallOptions {
  role?: "admin" | undefined;
}

export class PiSoundClient {
  readonly #baseUrl?: string | undefined;
  readonly #token?: string | undefined;
  readonly #levelKeys: Partial<Record<AccessLevel, string>>;
  readonly #fetch: typeof fetch;
  readonly #logger?: FastifyBaseLogger | undefined;

  constructor(options: PiSoundClientOptions) {
    this.#baseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.#token = options.token;
    this.#levelKeys = options.levelKeys ?? {};
    this.#fetch = options.fetchFn ?? fetch;
    this.#logger = options.logger;
  }

  configured(): boolean {
    return Boolean(this.#baseUrl);
  }

  /**
   * Calls pisound and returns its status and body whatever the status is (202 proposals and 403/409/410 refusals
   * included). Throws only when pisound is not configured or cannot be reached.
   */
  async requestWithStatus<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 5000,
    options: PiSoundCallOptions = {}
  ): Promise<PiSoundResponse<T>> {
    if (!this.#baseUrl) {
      throw Object.assign(new Error("PiSound is not configured"), { statusCode: 503, code: "SOUND_NOT_CONFIGURED" });
    }
    // Only the headers built here are sent. Nothing a client sent to the gateway is copied, so a client cannot set
    // x-pisound-role. The role header is set from the gateway's own check (see dsp-caller.ts) and only for "admin".
    // With a key for the caller's level (set by the access gate), pisound gets that key and no role header.
    // Without one, the existing token and role header are sent as before.
    const callerLevel = currentCallerLevel();
    const levelKey = callerLevel ? this.#levelKeys[callerLevel] : undefined;
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(levelKey ? { authorization: `Bearer ${levelKey}` } : this.#token ? { authorization: `Bearer ${this.#token}` } : {})
    };
    if (!levelKey && options.role === "admin") {
      headers["x-pisound-role"] = "admin";
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const url = `${this.#baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    let res: Response;
    try {
      const init: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs)
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      res = await this.#fetch(url, init);
    } catch (err) {
      this.#logger?.warn({ err, url, method }, "PiSound upstream request failed");
      throw Object.assign(new Error("PiSound upstream unavailable"), { statusCode: 502, code: "UPSTREAM_UNAVAILABLE" });
    }

    const contentType = res.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json().catch(() => ({})) : await res.text().catch(() => "");
    return { status: res.status, contentType, body: payload as T };
  }

  /** Like requestWithStatus, but throws on any non-2xx answer (for callers that only want the body). */
  async request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 5000
  ): Promise<T> {
    const res = await this.requestWithStatus<T>(method, path, body, timeoutMs);
    if (res.status < 200 || res.status > 299) {
      const payload = res.body;
      const message =
        typeof payload === "object" && payload && "error" in (payload as Record<string, unknown>)
          ? (payload as { error?: { message?: string } | string }).error
          : `PiSound returned HTTP ${res.status}`;
      const msgStr = typeof message === "object" && message && "message" in message ? message.message : String(message);
      throw Object.assign(new Error(msgStr || `PiSound returned HTTP ${res.status}`), { statusCode: res.status, payload });
    }
    return res.body;
  }

  getStatus() {
    return this.requestWithStatus("GET", "/api/v1/status");
  }

  getProfiles() {
    return this.requestWithStatus("GET", "/api/v1/profiles");
  }

  getMixes() {
    return this.requestWithStatus("GET", "/api/v1/mixes");
  }

  getMix(mixId: string) {
    return this.requestWithStatus("GET", `/api/v1/mixes/${encodeURIComponent(mixId)}`);
  }

  setMixMasterVolume(mixId: string, volumePercent: number) {
    return this.requestWithStatus("POST", `/api/v1/mixes/${encodeURIComponent(mixId)}/master/volume`, { volumePercent });
  }

  setMixMasterMute(mixId: string, muted: boolean) {
    return this.requestWithStatus("POST", `/api/v1/mixes/${encodeURIComponent(mixId)}/master/mute`, { muted });
  }

  setMixChannel(mixId: string, channelId: string, data: { enabled?: boolean; volumePercent?: number }) {
    return this.requestWithStatus("POST", `/api/v1/mixes/${encodeURIComponent(mixId)}/channels/${encodeURIComponent(channelId)}`, data);
  }

  toggleMixChannel(mixId: string, channelId: string) {
    return this.requestWithStatus("POST", `/api/v1/mixes/${encodeURIComponent(mixId)}/channels/${encodeURIComponent(channelId)}/toggle`);
  }

  resetToDefaults() {
    return this.requestWithStatus("POST", "/api/v1/reset");
  }

  soloMic(channelId: string) {
    return this.requestWithStatus("POST", `/api/v1/mics/${encodeURIComponent(channelId)}/solo`);
  }

  setMicMute(channelId: string, muted: boolean) {
    return this.requestWithStatus("POST", `/api/v1/mics/${encodeURIComponent(channelId)}/mute`, { muted });
  }

  setMicGain(channelId: string, gainPercent: number) {
    return this.requestWithStatus("POST", `/api/v1/mics/${encodeURIComponent(channelId)}/gain`, { gainPercent });
  }

  recallPreset(presetId: number) {
    return this.requestWithStatus("POST", `/api/v1/presets/${encodeURIComponent(presetId)}/recall`);
  }

  // DSP write gate (soft layer) and AGC gate. The gate PUTs are setup-class on the UI listeners.
  getDspGate() {
    return this.requestWithStatus("GET", "/api/v1/dsp/gate");
  }

  setDspGate(mode: string) {
    return this.requestWithStatus("PUT", "/api/v1/dsp/gate", { mode });
  }

  getAgcGate() {
    return this.requestWithStatus("GET", "/api/v1/agc/gate");
  }

  setAgcGate(mode: string) {
    return this.requestWithStatus("PUT", "/api/v1/agc/gate", { mode });
  }

  getFeedbackGuard() {
    return this.requestWithStatus("GET", "/api/v1/feedback-guard");
  }

  setFeedbackGuard(body: { mode: string; restatement?: string }) {
    return this.requestWithStatus("PUT", "/api/v1/feedback-guard", body);
  }

  clearFeedbackGuardBanner() {
    return this.requestWithStatus("POST", "/api/v1/feedback-guard/clear-banner", {});
  }

  confirmDspChange(changeId: string, body: { step: number; restatementHash?: string }) {
    return this.requestWithStatus("POST", `/api/v1/dsp/changes/${encodeURIComponent(changeId)}/confirm`, body);
  }

  listDspChanges() {
    return this.requestWithStatus("GET", "/api/v1/dsp/changes");
  }

  // Read-only DSP views for later UI use.
  getDspRouter() {
    return this.requestWithStatus("GET", "/api/v1/dsp/router");
  }

  getDspOutputs() {
    return this.requestWithStatus("GET", "/api/v1/dsp/outputs");
  }

  getDspSakasti() {
    return this.requestWithStatus("GET", "/api/v1/dsp/sakasti");
  }

  getDspVideoInputs() {
    return this.requestWithStatus("GET", "/api/v1/dsp/inputs/video");
  }

  // DSP discovery: catalog, drift and sweep reads (open like the other DSP reads), watch config and proposals.
  // Writes (watch PUT/PATCH, sweep start, point propose) are LAN-only at the gateway, see pisound-routes.ts.

  getDspCatalog(query: URLSearchParams) {
    return this.requestWithStatus("GET", withQuery("/api/v1/dsp/catalog", query));
  }

  getDspCatalogPoint(id: string) {
    return this.requestWithStatus("GET", `/api/v1/dsp/catalog/${encodeURIComponent(id)}`);
  }

  getDspDrift(query: URLSearchParams) {
    return this.requestWithStatus("GET", withQuery("/api/v1/dsp/drift", query));
  }

  startDspSweep(body: unknown) {
    return this.requestWithStatus("POST", "/api/v1/dsp/sweep", body, 5000);
  }

  getDspSweep(id: string) {
    return this.requestWithStatus("GET", `/api/v1/dsp/sweep/${encodeURIComponent(id)}`);
  }

  getDspWatch() {
    return this.requestWithStatus("GET", "/api/v1/dsp/watch");
  }

  setDspWatch(body: unknown, options: PiSoundCallOptions) {
    return this.requestWithStatus("PUT", "/api/v1/dsp/watch", body, 5000, options);
  }

  patchDspWatchPoint(target: string, body: unknown, options: PiSoundCallOptions) {
    return this.requestWithStatus("PATCH", `/api/v1/dsp/watch/${encodeURIComponent(target)}`, body, 5000, options);
  }

  // DSP meter leases (read-only subscriptions). Only DELETE releases; there is no POST release.
  getDspMeterLease() {
    return this.requestWithStatus("GET", "/api/v1/dsp/meters/lease");
  }

  createDspMeterLease(body?: unknown) {
    return this.requestWithStatus("POST", "/api/v1/dsp/meters/lease", body, 5000);
  }

  releaseDspMeterLease(leaseId: string) {
    return this.requestWithStatus("DELETE", `/api/v1/dsp/meters/lease/${encodeURIComponent(leaseId)}`);
  }

  proposeDspPoint(id: string, body: unknown, options: PiSoundCallOptions) {
    return this.requestWithStatus("POST", `/api/v1/dsp/points/${encodeURIComponent(id)}`, body, 5000, options);
  }
}

/** Appends a query string when there is one. */
function withQuery(path: string, query: URLSearchParams): string {
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}
