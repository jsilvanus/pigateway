import { parseHttpTargets, type HttpTarget } from "./rules/http-targets.js";
import { ACCESS_LEVELS, accessKeyEnvName, parseAccessEnforce, type AccessEnforce, type AccessLevel } from "./access/levels.js";
import { levelKeysFromEnv, type LevelKeys } from "./access/outbound.js";

/** Downstream apps pigateway calls with a key per caller level (PIGATEWAY_<APP>_KEY_<LEVEL>). */
export const OUTBOUND_APPS = ["pivoice", "pisound", "pitally", "pitube", "pimatrix", "pigraphics", "piprogram", "pirundown-designer", "pipoe", "pistorage", "piagent", "pinotify", "pitimer", "piperception", "pispace"] as const;
export type RuntimeMode = "simulation" | "production";

export interface AppConfig {
  host: string;
  port: number;
  mode: RuntimeMode;
  /** API key for mutating /api/v1 calls (PIGATEWAY_API_KEY). Unset = open (development only). */
  apiKey?: string | undefined;
  /** Access level checks on /api/v1 (PIGATEWAY_ACCESS_ENFORCE): off (default), log, or on. */
  accessEnforce: AccessEnforce;
  /** One static key per access level (PIGATEWAY_KEY_<LEVEL>), for app-to-app and machine callers. */
  accessLevelKeys: Partial<Record<AccessLevel, string>>;
  /** Clients that may skip the key, e.g. the LAN (PIGATEWAY_AUTH_ALLOWED_HOSTS, comma separated). */
  authAllowedHosts?: string[] | undefined;
  /** Browser origins allowed to call /api/v1 cross-origin (PIGATEWAY_CORS_ORIGINS). */
  corsOrigins?: string[] | undefined;
  /** PiVoice binary telemetry listener. */
  pivoiceEnabled?: boolean | undefined;
  pivoiceUdpHost: string;
  pivoiceUdpPort: number;
  pivoiceAllowedHosts?: string[] | undefined;
  /** PiVoice control API; audio never passes through the gateway. */
  pivoiceApiUrl?: string | undefined;
  pivoiceApiToken?: string | undefined;
  /** PiSound audio mixer binary telemetry listener and control API. */
  pisoundEnabled?: boolean | undefined;
  pisoundUdpHost: string;
  pisoundUdpPort: number;
  pisoundAllowedHosts?: string[] | undefined;
  pisoundApiUrl?: string | undefined;
  pisoundApiToken?: string | undefined;
  /** Keys pigateway sends to each downstream app, per caller level (PIGATEWAY_<APP>_KEY_<LEVEL>). */
  outboundLevelKeys: Record<string, LevelKeys>;
  pitubeApiUrl?: string | undefined;
  pitallyApiUrl?: string | undefined;
  pimatrixApiUrl?: string | undefined;
  /** Bearer key for pimatrix when it has PIMATRIX_API_KEY set and does not trust this host (PIGATEWAY_PIMATRIX_API_KEY). */
  pimatrixApiKey?: string | undefined;
  piprogramApiUrl?: string | undefined;
  piprogramApiKey?: string | undefined;
  /** Signing secret of the Tunnus subject-event webhook (PIGATEWAY_TUNNUS_WEBHOOK_SECRET). */
  tunnusWebhookSecret?: string | undefined;
  canvaDownloadHosts?: string[] | undefined;
  /** Port of the Canva-only listener on 127.0.0.1 (PIGATEWAY_CANVA_TUNNEL_PORT); unset = off. */
  canvaTunnelPort?: number | undefined;
  /** Browser origins allowed on that listener (PIGATEWAY_CANVA_TUNNEL_CORS_ORIGINS). */
  canvaTunnelCorsOrigins?: string[] | undefined;
  /** The Canva app id; with canvaAllowedBrands it lets the tunnel listener accept Canva user tokens (PIGATEWAY_CANVA_APP_ID). */
  canvaAppId?: string | undefined;
  /** Canva team (brand) ids whose users may use the tunnel listener (PIGATEWAY_CANVA_ALLOWED_BRANDS). */
  canvaAllowedBrands?: string[] | undefined;
  /** Tunnus sign-in for the Canva listener (all off by default). Issuer URL (PIGATEWAY_OIDC_ISSUER) and the name tokens must carry in `aud` (PIGATEWAY_OIDC_AUDIENCE, default "pigateway"). */
  oidcIssuer?: string | undefined;
  oidcClientId?: string | undefined;
  oidcAudience: string;
  oidcAudiences?: string[] | undefined;
  oidcEnabled?: boolean | undefined;
  oidcJwksUri?: string | undefined;
  /** PIGATEWAY_OIDC_GROUP_RIGHTS: `<group>=<module>:<level>[,...];...` (presets @viewer @operator @content @admin). */
  oidcGroupRights?: string | undefined;
  /** PIGATEWAY_CANVA_OIDC=true turns Tunnus sign-in on for the Canva listener; needs the issuer and the group rights. */
  canvaOidcEnabled: boolean;
  /** PIGATEWAY_CANVA_TUNNEL_API_KEY_FALLBACK=false stops the shared key opening the Canva listener (default true). */
  canvaApiKeyFallback: boolean;
  /** Optional file that keeps the last Tunnus key set (PIGATEWAY_OIDC_JWKS_CACHE_FILE). */
  oidcJwksCacheFile?: string | undefined;
  picanvaApiUrl?: string | undefined;
  /** Bearer token for the pitube API (PIGATEWAY_PITUBE_API_TOKEN), used by the picontrol UI listener only. */
  pitubeApiToken?: string | undefined;
  /** LAN listener for the picontrol UI (PIGATEWAY_UI_PORT, 0.0.0.0); unset = off. */
  uiPort?: number | undefined;
  /** Relay listener for the picontrol UI, bound to 127.0.0.1 and reached through an ssh tunnel (PIGATEWAY_UI_RELAY_PORT); unset = off. Its role is "internet". */
  uiRelayPort?: number | undefined;
  /** Modules the UI listeners serve (PIGATEWAY_UI_MODULES, same names as picontrol's VITE_PICONTROL_MODULES); unset = all. */
  uiModules?: string[] | undefined;
  /** PIN that opens the UI listeners that need one (PIGATEWAY_UI_PIN). */
  uiPin?: string | undefined;
  /** IPv4 addresses on the LAN listener that skip the PIN (PIGATEWAY_UI_LAN_TRUSTED_IPS, e.g. the operator PC). Never applies to the relay. */
  uiLanTrustedIps?: string[] | undefined;
  /** Browser origins allowed to call the UI listeners with credentials (PIGATEWAY_UI_CORS_ORIGINS). */
  uiCorsOrigins?: string[] | undefined;
  /**
   * Env gate for remote admin (PIGATEWAY_UI_REMOTE_ADMIN). Restart needed. Default on: Tunnus admins may use setup,
   * ATEM and the camera preview through the internet relay. Set to 0 or false to close all three from outside the LAN.
   */
  uiRemoteAdmin: boolean;
  /** Temporary exception (PIGATEWAY_UI_REMOTE_PIN_PREVIEW=1): PIN sessions may see the camera previews through the relay. Off by default. */
  uiRemotePinPreview: boolean;
  /**
   * Soft gate (PIGATEWAY_UI_REMOTE_GATE_FILE): a JSON file read on every relay request, so no restart is needed.
   * `{ "setup": false, "atem": false, "preview": false }` closes one capability. A missing file leaves all open.
   */
  uiRemoteGateFile?: string | undefined;
  /** Where the camera preview HLS is read from on this Pi (PIGATEWAY_UI_PREVIEW_HLS_URL); default MediaMTX on 127.0.0.1:8888. */
  uiPreviewHlsUrl?: string | undefined;
  pirundownApiUrl?: string | undefined;
  /** Where saved action lists are kept (PIGATEWAY_ACTION_LIST_DIR); unset = memory only. */
  actionListDir?: string | undefined;
  /** Directory for event-rule files (PIGATEWAY_RULES_DIR); unset = rules engine off. */
  rulesDir?: string | undefined;
  /** Master switch for rule action and http steps (PIGATEWAY_RULES_ACT=on). Default off: they are audited only. */
  rulesActEnabled: boolean;
  /** Named HTTP targets for rule http steps (PIGATEWAY_RULES_HTTP_TARGETS), loopback or private hosts only. */
  rulesHttpTargets: Map<string, HttpTarget>;
  /** Config problems with the HTTP targets, logged at startup. Contain no tokens. */
  rulesHttpTargetProblems: string[];
  /** Base URL of picontrol, for the run link of an action list (PIGATEWAY_PICONTROL_URL). */
  picontrolUrl?: string | undefined;
  pirundownDesignerApiUrl?: string | undefined;
  pispaceApiUrl?: string | undefined;
  pigraphicsApiUrl?: string | undefined;
  piperceptionApiUrl?: string | undefined;
  piperceptionApiKey?: string | undefined;
  /** PiPerception 2D screen tracking UDP receiver. */
  perceptionUdpEnabled: boolean;
  perceptionUdpHost: string;
  perceptionUdpPort: number;
  pispaceApiKey?: string | undefined;
  /** pispace edit key (PUT detection areas). Held here, never sent to the browser. */
  pispaceEditKey?: string | undefined;
  pipoeApiUrl?: string | undefined;
  pipoeApiKey?: string | undefined;
  pistorageApiUrl?: string | undefined;
  pistorageApiKey?: string | undefined;
  piagentApiUrl?: string | undefined;
  piagentApiKey?: string | undefined;
  pinotifyApiUrl?: string | undefined;
  pinotifyApiKey?: string | undefined;
  pitimerApiUrl?: string | undefined;
  /** Site profile (VENUE_PROFILE_PATH) for the "Copy for AI" handoffs. Unset = no venue section. */
  venueProfilePath?: string | undefined;
  pitimerApiKey?: string | undefined;
  /** Where the Tunnus subject to actor ID map is kept (PIGATEWAY_ACTOR_MAP_FILE). Unset = in memory only. */
  actorMapFile?: string | undefined;
  ecosystemPollIntervalMs: number;
  /** PIGATEWAY_ECOSYSTEM_PROBES=off stops all health probing of other services. Default on. */
  ecosystemProbes?: boolean | undefined;
  radioRelayApiUrl?: string | undefined;
  radioRelayApiToken?: string | undefined;
  radioRelayStreamName: string;
  radioRelayMountPoint: string;
  radioRelayPublicUrl?: string | undefined;
  pivoiceIdleCloseSeconds: number;
  pivoiceStartWhen: "speech" | "speech_or_music";
  /** Flicker guard for pivoice's music label before it is sent as sound.music (PIGATEWAY_SOUND_MUSIC_DEBOUNCE_MS, default 1500). */
  soundMusicDebounceMs: number;
  /** Startup state of the timing log (PIGATEWAY_TIMING_LOG=1; default off). */
  timingLog: boolean;
  /**
   * How transcripts reach the gateway (PIGATEWAY_TRANSCRIPT_DELIVERY):
   * "sse" = the gateway follows the live session's SSE on the Auditor (needs PIGATEWAY_AUDITOR_URL),
   * "push" = the Auditor POSTs to PIGATEWAY_TRANSCRIPT_PUSH_URL (the address the Auditor uses to reach this gateway).
   */
  transcriptDelivery: "sse" | "push";
  auditorUrl?: string | undefined;
  auditorApiKey?: string | undefined;
  transcriptPushUrl?: string | undefined;
  /** Bearer token the Auditor presents when pushing; defaults to the gateway API key. */
  transcriptPushToken?: string | undefined;
  /** Transcripts kept for SSE replay (PIGATEWAY_TRANSCRIPT_BUFFER). */
  transcriptBuffer: number;
  atemHost?: string | undefined;
  atemPort: number;
  /** Matrox Monarch HDX encoder (PIGATEWAY_ENCODER_HOST, _HTTPS, _USER, _PASSWORD; user and password together). */
  encoderHost?: string | undefined;
  encoderHttps: boolean;
  encoderUser?: string | undefined;
  encoderPassword?: string | undefined;
  /** Near focus limit in metres restored when privacy blur goes off. */
  cameraNearLimitM: number;
  cam1Name: string;
  cam1Host?: string | undefined;
  cam1ViscaPort: number;
  cam1CgiPort: number;
  cam1CgiUser?: string | undefined;
  cam1CgiPassword?: string | undefined;
  cam2Name: string;
  cam2Host?: string | undefined;
  cam2ViscaPort: number;
  cam2CgiPort: number;
  cam2CgiUser?: string | undefined;
  cam2CgiPassword?: string | undefined;
  /** FreeD camera tracking UDP receiver. */
  freedUdpEnabled: boolean;
  freedUdpHost: string;
  freedUdpPort: number;
  freedAllowedHosts?: string[] | undefined;
  freedForwardTargets?: Array<{ host: string; port: number }> | undefined;
  /** picam standalone controller service URL (PIGATEWAY_PICAM_API_URL). */
  picamApiUrl?: string | undefined;
  /** How often pigateway reads picam freezes and pitimer results for pinotify (PIGATEWAY_FAULT_POLL_MS, min 5000). */
  faultPollMs: number;
  /** piencoder multi-unit hardware encoder service URL (PIGATEWAY_PIENCODER_API_URL). */
  piencoderApiUrl?: string | undefined;
  /** piembed vector embedding & semantic cue matching service URL (PIGATEWAY_PIEMBED_API_URL). */
  piembedApiUrl?: string | undefined;
  /** AMX master (NetLinx) that owns the Atlona matrix (PIGATEWAY_AMX_MASTER_HOST/_PORT). */
  amxMasterHost?: string | undefined;
  amxMasterPort: number;
  /** Listener the AMX connects to (PIGATEWAY_AMX_TCP_ENABLED or _PORT; 0 = any free port). */
  amxTcpEnabled: boolean;
  amxTcpHost: string;
  amxTcpPort: number;
  amxAllowedHosts?: string[] | undefined;
  /** Fake AMX replies when no master is configured (PIGATEWAY_AMX_SIMULATED=true). */
  amxSimulated: boolean;
  /** pimatrix's own AMX line listener, where video commands are forwarded (PIGATEWAY_VIDEO_AMX_HOST/_PORT). */
  videoAmxHost?: string | undefined;
  videoAmxPort: number;
  /** MediaMTX bases a camera is told to push to (PIGATEWAY_MEDIAMTX_RTSP_URL / _RTMP_URL). */
  mediaMtxRtspUrl?: string | undefined;
  mediaMtxRtmpUrl?: string | undefined;
  /** Video mixer input connected to Atlona matrix output 4 (PIGATEWAY_SWITCH_MATRIX_INPUT, default 4). */
  switchMatrixInput: number;
}

function validPort(value: string | undefined, fallback: number, name: string, allowZero = false): number {
  const result = Number(value ?? fallback);
  if (!Number.isInteger(result) || result < (allowZero ? 0 : 1) || result > 65535) {
    throw new Error(`${name} must be an integer between ${allowZero ? 0 : 1} and 65535`);
  }
  return result;
}

function activityTrigger(value: string | undefined): "speech" | "speech_or_music" {
  const result = value ?? "speech_or_music";
  if (result !== "speech" && result !== "speech_or_music") throw new Error("PIGATEWAY_PIVOICE_START_WHEN must be speech or speech_or_music");
  return result;
}

function transcriptDelivery(value: string | undefined): "sse" | "push" {
  const result = value?.trim() || "sse";
  if (result !== "sse" && result !== "push") throw new Error("PIGATEWAY_TRANSCRIPT_DELIVERY must be sse or push");
  return result;
}

function validInteger(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  const result = Number(value ?? fallback);
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return result;
}

function list(value: string | undefined): string[] | undefined {
  const items = value?.split(",").map((s) => s.trim()).filter(Boolean);
  return items && items.length > 0 ? items : undefined;
}

function parseForwardTargets(raw?: string | undefined): Array<{ host: string; port: number }> | undefined {
  if (!raw?.trim()) return undefined;
  const items = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((item) => {
      const colon = item.lastIndexOf(":");
      if (colon > 0) {
        return { host: item.slice(0, colon), port: Number.parseInt(item.slice(colon + 1), 10) };
      }
      return { host: "127.0.0.1", port: Number.parseInt(item, 10) };
    })
    .filter((target) => Number.isInteger(target.port) && target.port > 0 && target.port <= 65535);
  return items.length > 0 ? items : undefined;
}

/** Camera CGI login from PREFIX_USER and PREFIX_PASSWORD. Both or neither. */
function cameraLogin(env: NodeJS.ProcessEnv, prefix: string): { user: string; password: string } | undefined {
  const user = env[`${prefix}_USER`]?.trim() || undefined;
  const password = env[`${prefix}_PASSWORD`]?.trim() || undefined;
  if (!user && !password) return undefined;
  if (!user || !password) {
    throw new Error(`${prefix}_USER and ${prefix}_PASSWORD must be set together`);
  }
  return { user, password };
}

function urlWithScheme(value: string | undefined, name: string, schemes: string[]): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} must be a URL`);
  }
  if (!schemes.includes(url.protocol)) {
    throw new Error(`${name} must start with ${schemes.map((s) => `${s}//`).join(" or ")}`);
  }
  return text.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env.PIGATEWAY_MODE ?? "simulation";
  if (mode !== "simulation" && mode !== "production") {
    throw new Error('PIGATEWAY_MODE must be "simulation" or "production"');
  }
  const host = env.PIGATEWAY_HOST?.trim() || "127.0.0.1";
  const nearLimit = Number(env.PIGATEWAY_CAMERA_NEAR_LIMIT_M ?? 1.5);
  if (!Number.isFinite(nearLimit) || nearLimit < 0.1 || nearLimit > 50) {
    throw new Error("PIGATEWAY_CAMERA_NEAR_LIMIT_M must be a number of metres between 0.1 and 50");
  }
  const encoderLogin = cameraLogin(env, "PIGATEWAY_ENCODER");
  const cam1Login = cameraLogin(env, "PIGATEWAY_CAM1");
  const cam2Login = cameraLogin(env, "PIGATEWAY_CAM2");
  const pivoiceApiUrl = urlWithScheme(env.PIGATEWAY_PIVOICE_API_URL, "PIGATEWAY_PIVOICE_API_URL", ["http:", "https:"]);
  const pivoiceApiToken = env.PIGATEWAY_PIVOICE_API_TOKEN?.trim() || undefined;
  const pisoundApiUrl = urlWithScheme(env.PIGATEWAY_PISOUND_API_URL, "PIGATEWAY_PISOUND_API_URL", ["http:", "https:"]);
  const pisoundApiToken = env.PIGATEWAY_PISOUND_API_TOKEN?.trim() || undefined;
  const radioRelayApiUrl = urlWithScheme(env.PIGATEWAY_RADIO_RELAY_API_URL, "PIGATEWAY_RADIO_RELAY_API_URL", ["http:", "https:"]);
  const radioRelayApiToken = env.PIGATEWAY_RADIO_RELAY_API_TOKEN?.trim() || undefined;
  if (Boolean(radioRelayApiUrl) !== Boolean(radioRelayApiToken)) throw new Error("PIGATEWAY_RADIO_RELAY_API_URL and PIGATEWAY_RADIO_RELAY_API_TOKEN must be set together");
  const radioRelayStreamName = env.PIGATEWAY_RADIO_RELAY_STREAM_NAME?.trim() || "stream";
  const radioRelayMountPoint = env.PIGATEWAY_RADIO_RELAY_MOUNT_POINT?.trim() || (radioRelayStreamName.startsWith("/") ? radioRelayStreamName : `/${radioRelayStreamName}`);
  const radioRelayPublicUrl = urlWithScheme(env.PIGATEWAY_RADIO_RELAY_PUBLIC_URL, "PIGATEWAY_RADIO_RELAY_PUBLIC_URL", ["http:", "https:"]);
  if (Boolean(pivoiceApiUrl) !== Boolean(pivoiceApiToken)) {
    throw new Error("PIGATEWAY_PIVOICE_API_URL and PIGATEWAY_PIVOICE_API_TOKEN must be set together");
  }
  const pisoundEnabled =
    env.PIGATEWAY_PISOUND_ENABLED === "true"
      ? true
      : env.PIGATEWAY_PISOUND_ENABLED === "false"
        ? false
        : env.PIGATEWAY_PISOUND_UDP_PORT === "0"
          ? true
          : undefined;
  const pivoiceEnabled = env.PIGATEWAY_PIVOICE_ENABLED === "false" ? false : true;
  const pitubeApiUrl = urlWithScheme(env.PIGATEWAY_PITUBE_API_URL, "PIGATEWAY_PITUBE_API_URL", ["http:", "https:"]);
  const pitallyApiUrl = urlWithScheme(env.PIGATEWAY_PITALLY_API_URL, "PIGATEWAY_PITALLY_API_URL", ["http:", "https:"]);
  const pimatrixApiUrl = urlWithScheme(env.PIGATEWAY_PIMATRIX_API_URL, "PIGATEWAY_PIMATRIX_API_URL", ["http:", "https:"]);
  const piprogramApiUrl = urlWithScheme(env.PIGATEWAY_PIPROGRAM_API_URL, "PIGATEWAY_PIPROGRAM_API_URL", ["http:", "https:"]);
  const picanvaApiUrl = urlWithScheme(env.PIGATEWAY_PICANVA_API_URL, "PIGATEWAY_PICANVA_API_URL", ["http:", "https:"]);
  const pitubeApiToken = env.PIGATEWAY_PITUBE_API_TOKEN?.trim() || undefined;
  const uiPort = env.PIGATEWAY_UI_PORT?.trim() ? validPort(env.PIGATEWAY_UI_PORT, 3011, "PIGATEWAY_UI_PORT") : undefined;
  const uiRelayPort = env.PIGATEWAY_UI_RELAY_PORT?.trim() ? validPort(env.PIGATEWAY_UI_RELAY_PORT, 3012, "PIGATEWAY_UI_RELAY_PORT") : undefined;
  const uiPin = env.PIGATEWAY_UI_PIN?.trim() || undefined;
  // Both UI listeners always need the PIN; there is no PIN-free mode.
  const pinNeeded = uiRelayPort !== undefined || uiPort !== undefined;
  if (pinNeeded && (!uiPin || uiPin.length < 6)) {
    throw new Error("PIGATEWAY_UI_PIN (at least 6 characters) is required when a picontrol UI listener (PIGATEWAY_UI_PORT or PIGATEWAY_UI_RELAY_PORT) is on");
  }
  const uiLanTrustedIps = list(env.PIGATEWAY_UI_LAN_TRUSTED_IPS);
  for (const ip of uiLanTrustedIps ?? []) {
    if (!/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(ip)) throw new Error(`PIGATEWAY_UI_LAN_TRUSTED_IPS: "${ip}" is not an IPv4 address`);
  }
  const pirundownApiUrl = urlWithScheme(env.PIGATEWAY_PIRUNDOWN_API_URL, "PIGATEWAY_PIRUNDOWN_API_URL", ["http:", "https:"]);
  const pirundownDesignerApiUrl = urlWithScheme(env.PIGATEWAY_PIRUNDOWN_DESIGNER_API_URL, "PIGATEWAY_PIRUNDOWN_DESIGNER_API_URL", ["http:", "https:"]);
  const pispaceApiUrl = urlWithScheme(env.PIGATEWAY_PISPACE_API_URL, "PIGATEWAY_PISPACE_API_URL", ["http:", "https:"]);
  const pigraphicsApiUrl = urlWithScheme(env.PIGATEWAY_PIGRAPHICS_API_URL, "PIGATEWAY_PIGRAPHICS_API_URL", ["http:", "https:"]);
  const piperceptionApiUrl = urlWithScheme(env.PIGATEWAY_PIPERCEPTION_API_URL, "PIGATEWAY_PIPERCEPTION_API_URL", ["http:", "https:"]);
  const pipoeApiUrl = urlWithScheme(env.PIGATEWAY_PIPOE_API_URL, "PIGATEWAY_PIPOE_API_URL", ["http:", "https:"]);
  const pistorageApiUrl = urlWithScheme(env.PIGATEWAY_PISTORAGE_API_URL, "PIGATEWAY_PISTORAGE_API_URL", ["http:", "https:"]);
  const piagentApiUrl = urlWithScheme(env.PIGATEWAY_PIAGENT_API_URL, "PIGATEWAY_PIAGENT_API_URL", ["http:", "https:"]);
  const pinotifyApiUrl = urlWithScheme(env.PIGATEWAY_PINOTIFY_API_URL, "PIGATEWAY_PINOTIFY_API_URL", ["http:", "https:"]);
  const pitimerApiUrl = urlWithScheme(env.PIGATEWAY_PITIMER_API_URL, "PIGATEWAY_PITIMER_API_URL", ["http:", "https:"]);
  const ecosystemPollIntervalMs = validInteger(env.PIGATEWAY_ECOSYSTEM_POLL_INTERVAL_MS, 15000, 0, 3600000, "PIGATEWAY_ECOSYSTEM_POLL_INTERVAL_MS");
  const ecosystemProbesRaw = (env.PIGATEWAY_ECOSYSTEM_PROBES ?? "on").trim().toLowerCase();
  if (ecosystemProbesRaw !== "on" && ecosystemProbesRaw !== "off") {
    throw new Error("PIGATEWAY_ECOSYSTEM_PROBES must be on or off");
  }
  const ecosystemProbes = ecosystemProbesRaw === "on";
  const rulesActRaw = (env.PIGATEWAY_RULES_ACT ?? "off").trim().toLowerCase();
  if (rulesActRaw !== "on" && rulesActRaw !== "off") {
    throw new Error("PIGATEWAY_RULES_ACT must be off or on");
  }
  const rulesHttp = parseHttpTargets(env.PIGATEWAY_RULES_HTTP_TARGETS);

  return {
    host,
    port: validPort(env.PIGATEWAY_PORT, 3000, "PIGATEWAY_PORT"),
    mode,
    apiKey: env.PIGATEWAY_API_KEY?.trim() || undefined,
    accessEnforce: parseAccessEnforce(env.PIGATEWAY_ACCESS_ENFORCE),
    accessLevelKeys: Object.fromEntries(
      ACCESS_LEVELS.map((level) => [level, env[accessKeyEnvName(level)]?.trim() || undefined]).filter((entry) => entry[1])
    ) as Partial<Record<AccessLevel, string>>,
    authAllowedHosts: list(env.PIGATEWAY_AUTH_ALLOWED_HOSTS),
    corsOrigins: [...new Set([...(list(env.PIGATEWAY_CORS_ORIGINS) || [
      "https://keskuskirkko.riihimaenseurakunta.fi",
      "http://localhost:8080",
      "http://localhost:5173",
      "http://127.0.0.1:8080",
      "http://127.0.0.1:5173"
    ]), "https://app-aagrmsxkmvw.canva-apps.com"])],
    pivoiceEnabled,
    pivoiceUdpHost: env.PIGATEWAY_PIVOICE_UDP_HOST?.trim() || "0.0.0.0",
    pivoiceUdpPort: validPort(env.PIGATEWAY_PIVOICE_UDP_PORT, 3101, "PIGATEWAY_PIVOICE_UDP_PORT", true),
    pivoiceAllowedHosts: list(env.PIGATEWAY_PIVOICE_ALLOWED_HOSTS),
    pivoiceApiUrl,
    pivoiceApiToken,
    pisoundEnabled,
    outboundLevelKeys: Object.fromEntries(OUTBOUND_APPS.map((app) => [app, levelKeysFromEnv(env, app)])),
    pisoundUdpHost: env.PIGATEWAY_PISOUND_UDP_HOST?.trim() || "0.0.0.0",
    pisoundUdpPort: validPort(env.PIGATEWAY_PISOUND_UDP_PORT, 3102, "PIGATEWAY_PISOUND_UDP_PORT", true),
    pisoundAllowedHosts: list(env.PIGATEWAY_PISOUND_ALLOWED_HOSTS),
    pisoundApiUrl,
    pisoundApiToken,
    pitubeApiUrl,
    pitubeApiToken,
    uiPort,
    uiRelayPort,
    uiPin,
    uiLanTrustedIps,
    uiModules: list(env.PIGATEWAY_UI_MODULES),
    uiCorsOrigins: list(env.PIGATEWAY_UI_CORS_ORIGINS),
    uiRemoteAdmin: !/^(0|false|off|no)$/i.test((env.PIGATEWAY_UI_REMOTE_ADMIN ?? "").trim()),
    uiRemotePinPreview: /^(1|true|on|yes)$/i.test((env.PIGATEWAY_UI_REMOTE_PIN_PREVIEW ?? "").trim()),
    uiRemoteGateFile: env.PIGATEWAY_UI_REMOTE_GATE_FILE?.trim() || undefined,
    uiPreviewHlsUrl: env.PIGATEWAY_UI_PREVIEW_HLS_URL?.trim() || "http://127.0.0.1:8888",
    pitallyApiUrl,
    pimatrixApiUrl,
    pimatrixApiKey: env.PIGATEWAY_PIMATRIX_API_KEY?.trim() || undefined,
    actionListDir: env.PIGATEWAY_ACTION_LIST_DIR?.trim() || undefined,
    rulesDir: env.PIGATEWAY_RULES_DIR?.trim() || undefined,
    rulesActEnabled: rulesActRaw === "on",
    rulesHttpTargets: rulesHttp.targets,
    rulesHttpTargetProblems: rulesHttp.problems,
    picontrolUrl: urlWithScheme(env.PIGATEWAY_PICONTROL_URL, "PIGATEWAY_PICONTROL_URL", ["http:", "https:"]),
    piprogramApiUrl,
    piprogramApiKey: env.PIGATEWAY_PIPROGRAM_API_KEY?.trim() || undefined,
    tunnusWebhookSecret: env.PIGATEWAY_TUNNUS_WEBHOOK_SECRET?.trim() || undefined,
    canvaDownloadHosts: list(env.PIGATEWAY_CANVA_DOWNLOAD_HOSTS),
    canvaTunnelPort: env.PIGATEWAY_CANVA_TUNNEL_PORT?.trim() ? validPort(env.PIGATEWAY_CANVA_TUNNEL_PORT, 3010, "PIGATEWAY_CANVA_TUNNEL_PORT") : undefined,
    canvaTunnelCorsOrigins: [...new Set([...(list(env.PIGATEWAY_CANVA_TUNNEL_CORS_ORIGINS) || []), "https://app-aagrmsxkmvw.canva-apps.com"])],
    canvaAppId: env.PIGATEWAY_CANVA_APP_ID?.trim() || undefined,
    canvaAllowedBrands: list(env.PIGATEWAY_CANVA_ALLOWED_BRANDS),
    oidcIssuer: urlWithScheme(env.PIGATEWAY_OIDC_ISSUER, "PIGATEWAY_OIDC_ISSUER", ["https:", "http:"]) || "https://kehitys.riihimaenseurakunta.fi/identity",
    oidcClientId: env.PIGATEWAY_OIDC_CLIENT_ID?.trim() || "pigateway",
    oidcAudience: env.PIGATEWAY_OIDC_AUDIENCE?.trim() || "pigateway",
    oidcAudiences: list(env.PIGATEWAY_OIDC_AUDIENCE) || ["pigateway", "picontrol-mcp"],
    oidcEnabled:
      env.PIGATEWAY_OIDC_ENABLED === "false" || env.PIGATEWAY_OIDC_ENABLED === "0"
        ? false
        : true,
    oidcJwksUri: env.PIGATEWAY_OIDC_JWKS_URI?.trim() || undefined,
    oidcGroupRights: env.PIGATEWAY_OIDC_GROUP_RIGHTS?.trim() || undefined,
    canvaOidcEnabled: env.PIGATEWAY_CANVA_OIDC === "true",
    canvaApiKeyFallback: env.PIGATEWAY_CANVA_TUNNEL_API_KEY_FALLBACK !== "false",
    oidcJwksCacheFile: env.PIGATEWAY_OIDC_JWKS_CACHE_FILE?.trim() || undefined,
    picanvaApiUrl,
    pirundownApiUrl,
    pirundownDesignerApiUrl,
    pispaceApiUrl,
    pigraphicsApiUrl,
    piperceptionApiUrl,
    piperceptionApiKey: env.PIGATEWAY_PIPERCEPTION_API_KEY?.trim() || undefined,
    perceptionUdpEnabled:
      env.PIGATEWAY_PERCEPTION_UDP_ENABLED === "true"
        ? true
        : env.PIGATEWAY_PERCEPTION_UDP_ENABLED === "false"
          ? false
          : true,
    perceptionUdpHost: env.PIGATEWAY_PERCEPTION_UDP_HOST?.trim() || "0.0.0.0",
    perceptionUdpPort: validPort(env.PIGATEWAY_PERCEPTION_UDP_PORT, 40002, "PIGATEWAY_PERCEPTION_UDP_PORT", true),
    pispaceApiKey: env.PIGATEWAY_PISPACE_API_KEY?.trim() || undefined,
    pispaceEditKey: env.PIGATEWAY_PISPACE_EDIT_KEY?.trim() || undefined,
    pipoeApiUrl,
    pipoeApiKey: env.PIGATEWAY_PIPOE_API_KEY?.trim() || undefined,
    pistorageApiUrl,
    pistorageApiKey: env.PIGATEWAY_PISTORAGE_API_KEY?.trim() || undefined,
    piagentApiUrl,
    piagentApiKey: env.PIGATEWAY_PIAGENT_API_KEY?.trim() || undefined,
    pinotifyApiUrl,
    pinotifyApiKey: env.PIGATEWAY_PINOTIFY_API_KEY?.trim() || undefined,
    pitimerApiUrl,
    venueProfilePath: env.VENUE_PROFILE_PATH?.trim() || undefined,
    pitimerApiKey: env.PIGATEWAY_PITIMER_API_KEY?.trim() || undefined,
    actorMapFile: env.PIGATEWAY_ACTOR_MAP_FILE?.trim() || undefined,
    ecosystemPollIntervalMs,
    ecosystemProbes,
    radioRelayApiUrl,
    radioRelayApiToken,
    radioRelayStreamName,
    radioRelayMountPoint,
    radioRelayPublicUrl,
    pivoiceIdleCloseSeconds: validInteger(env.PIGATEWAY_PIVOICE_IDLE_CLOSE_SECONDS, 15, 0, 3600, "PIGATEWAY_PIVOICE_IDLE_CLOSE_SECONDS"),
    pivoiceStartWhen: activityTrigger(env.PIGATEWAY_PIVOICE_START_WHEN),
    soundMusicDebounceMs: validInteger(env.PIGATEWAY_SOUND_MUSIC_DEBOUNCE_MS, 1500, 0, 60000, "PIGATEWAY_SOUND_MUSIC_DEBOUNCE_MS"),
    timingLog: /^(1|true|yes)$/i.test(env.PIGATEWAY_TIMING_LOG ?? ""),
    transcriptDelivery: transcriptDelivery(env.PIGATEWAY_TRANSCRIPT_DELIVERY),
    auditorUrl: urlWithScheme(env.PIGATEWAY_AUDITOR_URL, "PIGATEWAY_AUDITOR_URL", ["http:", "https:"]),
    auditorApiKey: env.PIGATEWAY_AUDITOR_API_KEY?.trim() || undefined,
    transcriptPushUrl: urlWithScheme(env.PIGATEWAY_TRANSCRIPT_PUSH_URL, "PIGATEWAY_TRANSCRIPT_PUSH_URL", ["http:", "https:"]),
    transcriptPushToken: env.PIGATEWAY_TRANSCRIPT_PUSH_TOKEN?.trim() || env.PIGATEWAY_API_KEY?.trim() || undefined,
    transcriptBuffer: validInteger(env.PIGATEWAY_TRANSCRIPT_BUFFER, 500, 10, 10000, "PIGATEWAY_TRANSCRIPT_BUFFER"),
    atemHost: env.PIGATEWAY_ATEM_HOST?.trim() || undefined,
    atemPort: validPort(env.PIGATEWAY_ATEM_PORT, 9910, "PIGATEWAY_ATEM_PORT"),
    encoderHost: env.PIGATEWAY_ENCODER_HOST?.trim() || undefined,
    encoderHttps: env.PIGATEWAY_ENCODER_HTTPS === "true",
    encoderUser: encoderLogin?.user,
    encoderPassword: encoderLogin?.password,
    cameraNearLimitM: nearLimit,
    cam1Name: env.PIGATEWAY_CAM1_NAME?.trim() || "Camera 1",
    cam1Host: env.PIGATEWAY_CAM1_HOST?.trim() || undefined,
    cam1ViscaPort: validPort(env.PIGATEWAY_CAM1_VISCA_PORT, 52381, "PIGATEWAY_CAM1_VISCA_PORT"),
    cam1CgiPort: validPort(env.PIGATEWAY_CAM1_CGI_PORT, 80, "PIGATEWAY_CAM1_CGI_PORT"),
    cam1CgiUser: cam1Login?.user,
    cam1CgiPassword: cam1Login?.password,
    cam2Name: env.PIGATEWAY_CAM2_NAME?.trim() || "Camera 2",
    cam2Host: env.PIGATEWAY_CAM2_HOST?.trim() || undefined,
    cam2ViscaPort: validPort(env.PIGATEWAY_CAM2_VISCA_PORT, 52381, "PIGATEWAY_CAM2_VISCA_PORT"),
    cam2CgiPort: validPort(env.PIGATEWAY_CAM2_CGI_PORT, 80, "PIGATEWAY_CAM2_CGI_PORT"),
    cam2CgiUser: cam2Login?.user,
    cam2CgiPassword: cam2Login?.password,
        freedUdpEnabled:
      env.PIGATEWAY_FREED_UDP_ENABLED === "true"
        ? true
        : env.PIGATEWAY_FREED_UDP_ENABLED === "false"
          ? false
          : mode === "production" || env.PIGATEWAY_FREED_UDP_PORT === "0",
    freedUdpHost: env.PIGATEWAY_FREED_UDP_HOST?.trim() || "0.0.0.0",
    freedUdpPort: validPort(env.PIGATEWAY_FREED_UDP_PORT, 40000, "PIGATEWAY_FREED_UDP_PORT", true),
    freedAllowedHosts: list(env.PIGATEWAY_FREED_ALLOWED_HOSTS),
    freedForwardTargets: parseForwardTargets(
      env.PIGATEWAY_FREED_FORWARD_TARGETS ?? (mode === "production" ? "127.0.0.1:40001" : undefined)
    ),
    picamApiUrl: urlWithScheme(env.PIGATEWAY_PICAM_API_URL, "PIGATEWAY_PICAM_API_URL", ["http:", "https:"]),
    faultPollMs: Math.max(5000, Number.parseInt(env.PIGATEWAY_FAULT_POLL_MS ?? "10000", 10) || 10000),
    piencoderApiUrl: urlWithScheme(env.PIGATEWAY_PIENCODER_API_URL, "PIGATEWAY_PIENCODER_API_URL", ["http:", "https:"]),
    piembedApiUrl: urlWithScheme(env.PIGATEWAY_PIEMBED_API_URL, "PIGATEWAY_PIEMBED_API_URL", ["http:", "https:"]),
    amxMasterHost: env.PIGATEWAY_AMX_MASTER_HOST?.trim() || undefined,
    amxMasterPort: validPort(env.PIGATEWAY_AMX_MASTER_PORT, 6501, "PIGATEWAY_AMX_MASTER_PORT"),
    amxTcpEnabled: env.PIGATEWAY_AMX_TCP_ENABLED === "true" || env.PIGATEWAY_AMX_TCP_PORT !== undefined,
    amxTcpHost: env.PIGATEWAY_AMX_TCP_HOST?.trim() || "127.0.0.1",
    amxTcpPort: validPort(env.PIGATEWAY_AMX_TCP_PORT, 6600, "PIGATEWAY_AMX_TCP_PORT", true),
    amxAllowedHosts: list(env.PIGATEWAY_AMX_ALLOWED_HOSTS),
    amxSimulated: env.PIGATEWAY_AMX_SIMULATED === "true",
    videoAmxHost: env.PIGATEWAY_VIDEO_AMX_HOST?.trim() || undefined,
    videoAmxPort: validPort(env.PIGATEWAY_VIDEO_AMX_PORT, 6601, "PIGATEWAY_VIDEO_AMX_PORT"),
    mediaMtxRtspUrl: urlWithScheme(env.PIGATEWAY_MEDIAMTX_RTSP_URL, "PIGATEWAY_MEDIAMTX_RTSP_URL", ["rtsp:", "rtsps:"]),
    mediaMtxRtmpUrl: urlWithScheme(env.PIGATEWAY_MEDIAMTX_RTMP_URL, "PIGATEWAY_MEDIAMTX_RTMP_URL", ["rtmp:", "rtmps:"]),
    switchMatrixInput: Number(env.PIGATEWAY_SWITCH_MATRIX_INPUT || 4),
  };
}
