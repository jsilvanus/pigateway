import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config.js";
import { buildUiListener, createPinAuth, withTrustedAddresses, withOidcAuth, type ForwardedResponse, type RemoteCapability, type UiEventOpen, type UiForward, type UiMethod, type UiRole, type UiRouteRule } from "./ui-listener.js";
import { OidcVerifier, type OidcUser } from "../auth/oidc.js";
import { UI_ADMIN_HEADER, UI_FORWARD_HEADER, UI_FORWARD_TOKEN, UI_ROLE_HEADER, UI_SUBJECT_HEADER } from "../pisound/dsp-caller.js";

export interface UiListenerSpec {
  role: UiRole;
  host: string;
  port: number;
  app: FastifyInstance;
}

const JSON_TYPE = "application/json; charset=utf-8";

function notConfigured(module: string): ForwardedResponse {
  return { statusCode: 503, contentType: JSON_TYPE, body: JSON.stringify({ error: { code: "MODULE_NOT_CONFIGURED", message: `${module} is not configured on this gateway` } }) };
}

/**
 * Gateway routes run in-process through app.inject (the gateway's own API key is added here, server side, and
 * never reaches the browser). pitube is an upstream service, reached over HTTP with its own token.
 */
export function createUiForward(app: FastifyInstance, config: AppConfig): UiForward {
  return async (rule: UiRouteRule, request: { method: UiMethod; url: string; body: unknown; role?: UiRole; admin?: boolean; subject?: string }): Promise<ForwardedResponse> => {
    const payload = request.body === undefined ? undefined : JSON.stringify(request.body);
    if (rule.module === "pitube" && !rule.path.startsWith("/api/v1/youtube/")) {
      if (!config.pitubeApiUrl) return notConfigured("pitube");
      const headers: Record<string, string> = { accept: "application/json" };
      if (payload !== undefined) headers["content-type"] = "application/json";
      if (config.pitubeApiToken) headers.authorization = `Bearer ${config.pitubeApiToken}`;
      try {
        // The base URL's origin is used; a path in PIGATEWAY_PITUBE_API_URL is not kept.
        const res = await fetch(new URL(request.url, config.pitubeApiUrl), {
          method: request.method,
          headers,
          signal: AbortSignal.timeout(5000),
          ...(payload !== undefined ? { body: payload } : {})
        });
        return { statusCode: res.status, contentType: res.headers.get("content-type") ?? JSON_TYPE, body: await res.text() };
      } catch {
        return { statusCode: 502, contentType: JSON_TYPE, body: JSON.stringify({ error: { code: "UPSTREAM_UNAVAILABLE", message: "pitube did not answer" } }) };
      }
    }
    const headers: Record<string, string> = {};
    // The key for the level of the person behind this listener session, so the gateway's level check binds UI users.
    // Without a level key for it, the existing admin key is sent as before.
    const uiLevel = request.role === "viewer" ? "view" : request.role === "relay" ? "operate" : request.admin ? "admin" : "setup";
    const levelKey = config.accessLevelKeys?.[uiLevel];
    if (levelKey) headers.authorization = `Bearer ${levelKey}`;
    else if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    if (payload !== undefined) headers["content-type"] = "application/json";
    // The route handlers that depend on who is asking (running an action list) read this. It is set here, from the listener.
    if (request.role) headers["x-ui-role"] = request.role;
    // Proof that this call came from the UI forward (the secret never leaves this process), with the listener role and
    // admin flag the DSP routes need. A client cannot send these: the headers above are built here, from scratch.
    headers[UI_FORWARD_HEADER] = UI_FORWARD_TOKEN;
    if (request.role) headers[UI_ROLE_HEADER] = request.role;
    if (request.admin) headers[UI_ADMIN_HEADER] = "1";
    if (request.subject) headers[UI_SUBJECT_HEADER] = request.subject;
    const res = await app.inject({ method: request.method, url: request.url, headers, ...(payload !== undefined ? { payload } : {}) });
    // rawPayload keeps binary answers (frames, pictures) as bytes; a string would corrupt them.
    return { statusCode: res.statusCode, contentType: String(res.headers["content-type"] ?? JSON_TYPE), body: res.rawPayload };
  };
}

/**
 * The three layers that let a Tunnus login use a capability through the internet relay. All must allow it:
 * 1. Env gate (PIGATEWAY_UI_REMOTE_ADMIN, restart needed). Off closes every remote capability.
 * 2. Soft gate (PIGATEWAY_UI_REMOTE_GATE_FILE, read per request). A missing file leaves all open; a broken file closes all.
 * 3. Tunnus rights: setup and ATEM need `*:admin`, the camera preview needs `*:write` (operator or admin).
 */
export function makeRemoteGate(config: AppConfig, log: FastifyInstance["log"]): (capability: RemoteCapability, session: { role: UiRole; user?: OidcUser; rights?: string[] }) => boolean {
  return (capability, session) => {
    if (!config.uiRemoteAdmin) return false;
    if (config.uiRemoteGateFile && softGateClosed(config.uiRemoteGateFile, capability, log)) return false;
    // Temporary exception: a PIN session (no Tunnus user) may see the previews through the relay while this is on.
    if (capability === "preview" && !session.user && config.uiRemotePinPreview) return true;
    const need = capability === "preview" ? "*:write" : "*:admin";
    return (session.rights ?? []).includes(need);
  };
}

function softGateClosed(file: string, capability: RemoteCapability, log: FastifyInstance["log"]): boolean {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    log.warn({ event: "remote_gate_unreadable", file }, "The remote soft gate file cannot be read; remote capabilities are closed");
    return true;
  }
  try {
    const gates = JSON.parse(raw) as Partial<Record<RemoteCapability, unknown>>;
    return gates[capability] === false;
  } catch {
    log.warn({ event: "remote_gate_invalid", file }, "The remote soft gate file is not valid JSON; remote capabilities are closed");
    return true;
  }
}

/** The picontrol UI listeners that are switched on by config (none unless PIGATEWAY_UI_PORT or _RELAY_PORT is set). */
export function createUiListeners(
  app: FastifyInstance,
  config: AppConfig,
  overrides: { oidcVerifier?: OidcVerifier } = {}
): UiListenerSpec[] {
  if (config.uiPort === undefined && config.uiRelayPort === undefined) return [];
  // config.ts refuses to start without a PIN when a UI listener is on, so a missing PIN here is a bug: fail closed.
  if (!config.uiPin) throw new Error("PIGATEWAY_UI_PIN is required for the picontrol UI listeners");

  const oidcVerifier =
    overrides.oidcVerifier ??
    (config.oidcEnabled
      ? new OidcVerifier({
          issuer: config.oidcIssuer,
          clientId: config.oidcClientId,
          audiences: config.oidcAudiences,
          jwksUri: config.oidcJwksUri
        })
      : undefined);

  const lanAuth = withOidcAuth(
    withTrustedAddresses(createPinAuth({ pin: config.uiPin }), config.uiLanTrustedIps ?? []),
    oidcVerifier,
    "lan"
  );
  // The relay's page is on another site (the Pi's own domain), so its cookie is SameSite=None; Secure.
  const relayAuth = withOidcAuth(
    createPinAuth({ pin: config.uiPin, sameSite: "None", secure: true }),
    oidcVerifier,
    "relay"
  );
  const forward = createUiForward(app, config);
  // The event stream is read from the gateway's own HTTP port (inject cannot stream), with the key added here.
  const openEvents: UiEventOpen = async (query, signal) => {
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    const res = await fetch(`http://127.0.0.1:${config.port}/api/v1/events?${query}`, { headers, signal });
    return { status: res.status, body: res.body };
  };
  const modules = config.uiModules ? new Set(config.uiModules) : undefined;
  const previewUpstream = config.uiPreviewHlsUrl;
  const remoteGate = makeRemoteGate(config, app.log);
  const specs: UiListenerSpec[] = [];
  if (config.uiPort !== undefined) {
    specs.push({ role: "lan", host: "0.0.0.0", port: config.uiPort, app: buildUiListener({ role: "lan", auth: lanAuth, forward, openEvents, corsOrigins: config.uiCorsOrigins, modules, previewUpstream, timerStopgap: config.accessEnforce === "on", logger: app.log }) });
  }
  if (config.uiRelayPort !== undefined) {
    // Local only: the ssh tunnel from the relay is the way in.
    specs.push({ role: "relay", host: "127.0.0.1", port: config.uiRelayPort, app: buildUiListener({ role: "relay", auth: relayAuth, forward, openEvents, corsOrigins: config.uiCorsOrigins, modules, previewUpstream, remoteGate, timerStopgap: config.accessEnforce === "on", logger: app.log }) });
  }
  // No hooks here: this is called after the main app may already be listening, and Fastify refuses addHook then.
  // The caller closes the listeners (see main.ts).
  return specs;
}
