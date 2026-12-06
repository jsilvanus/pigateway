import type { FastifyBaseLogger } from "fastify";

export interface PiSoundClientOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  fetchFn?: typeof fetch;
  logger?: FastifyBaseLogger | undefined;
}

/** pisound's answer as it came: HTTP status, content type and parsed (JSON) or text body. */
export interface PiSoundResponse<T = unknown> {
  status: number;
  contentType: string;
  body: T;
}

export class PiSoundClient {
  readonly #baseUrl?: string | undefined;
  readonly #token?: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #logger?: FastifyBaseLogger | undefined;

  constructor(options: PiSoundClientOptions) {
    this.#baseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.#token = options.token;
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
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 5000
  ): Promise<PiSoundResponse<T>> {
    if (!this.#baseUrl) {
      throw Object.assign(new Error("PiSound is not configured"), { statusCode: 503, code: "SOUND_NOT_CONFIGURED" });
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {})
    };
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
    method: "GET" | "POST" | "PUT" | "DELETE",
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
}
