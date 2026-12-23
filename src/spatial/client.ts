import type { FastifyBaseLogger } from "fastify";
import { outboundAuth, type LevelKeys } from "../access/outbound.js";

export interface PiSpaceClientOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  /** One key per caller level (PIGATEWAY_PISPACE_KEY_<LEVEL>). Unset levels use `token`. */
  levelKeys?: LevelKeys | undefined;
  /** Bearer key for PUT /api/v1/venue/detection-areas (pispace PISPACE_EDIT_KEY). */
  editToken?: string | undefined;
  fetchFn?: typeof fetch;
  logger?: FastifyBaseLogger | undefined;
}

export class PiSpaceClient {
  readonly #baseUrl?: string | undefined;
  readonly #token?: string | undefined;
  readonly #levelKeys: LevelKeys;
  readonly #editToken?: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #logger?: FastifyBaseLogger | undefined;

  constructor(options: PiSpaceClientOptions) {
    this.#baseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.#token = options.token;
    this.#levelKeys = options.levelKeys ?? {};
    this.#editToken = options.editToken;
    this.#fetch = options.fetchFn ?? fetch;
    this.#logger = options.logger;
  }

  configured(): boolean {
    return Boolean(this.#baseUrl);
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    timeoutMs = 10000,
    authToken?: string | undefined
  ): Promise<T> {
    if (!this.#baseUrl) {
      throw Object.assign(new Error("PiSpace is not configured"), { statusCode: 503, code: "PISPACE_NOT_CONFIGURED" });
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(authToken
        ? { authorization: `Bearer ${authToken}` }
        : outboundAuth(this.#token, this.#levelKeys, true))
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const url = `${this.#baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
    } catch (err) {
      this.#logger?.warn({ err, url, method }, "PiSpace upstream request failed");
      throw Object.assign(new Error("PiSpace upstream unavailable"), { statusCode: 502, code: "UPSTREAM_UNAVAILABLE" });
    }

    const contentType = res.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json().catch(() => ({})) : await res.text().catch(() => "");

    if (!res.ok) {
      const message =
        typeof payload === "object" && payload && "error" in (payload as Record<string, unknown>)
          ? (payload as { error?: { message?: string } | string }).error
          : res.statusText || `HTTP ${res.status}`;
      const msgStr = typeof message === "string" ? message : message?.message || `HTTP ${res.status}`;
      throw Object.assign(new Error(msgStr), { statusCode: res.status, code: "UPSTREAM_ERROR" });
    }

    return payload as T;
  }

  /** Top-down plan (SVG text). `query` is a ready query string, e.g. "?scale=30&live=1". */
  async getTopdownSvg(query: string): Promise<string> {
    return this.request<string>("GET", `/api/v1/venue/topdown.svg${query}`);
  }

  async getDetectionAreas(): Promise<unknown> {
    return this.request("GET", "/api/v1/venue/detection-areas");
  }

  /** Replaces the detection areas with the pispace edit key, held on this side only. */
  async putDetectionAreas(body: unknown): Promise<unknown> {
    if (!this.#editToken) {
      throw Object.assign(new Error("PIGATEWAY_PISPACE_EDIT_KEY is not set"), { statusCode: 403, code: "PISPACE_EDIT_OFF" });
    }
    return this.request("PUT", "/api/v1/venue/detection-areas", body, 10000, this.#editToken);
  }

  async getPrivacyFocus(query: string): Promise<unknown> {
    return this.request("GET", `/api/v1/privacy/focus${query}`);
  }

  async getVenue(): Promise<unknown> {
    return this.request("GET", "/api/v1/venue");
  }

  async getZones(): Promise<unknown> {
    return this.request("GET", "/api/v1/zones");
  }

  async getZone(zoneId: string): Promise<unknown> {
    return this.request("GET", `/api/v1/zones/${encodeURIComponent(zoneId)}`);
  }

  async getOccluders(): Promise<unknown> {
    return this.request("GET", "/api/v1/occluders");
  }

  async getOccluder(id: string): Promise<unknown> {
    return this.request("GET", `/api/v1/occluders/${encodeURIComponent(id)}`);
  }

  async solvePtz(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/v1/solve-ptz", body);
  }

  async project(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/v1/project", body);
  }

  async triangulate(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/v1/triangulate", body);
  }
}
