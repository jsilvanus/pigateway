import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PiSoundClient, PiSoundResponse } from "./client.js";
import { dspCaller, type DspCaller } from "./dsp-caller.js";

/** Sends pisound's answer as it came: its status (202 proposal, 403 dsp_write_disabled, 409, 410 ...) and its body. */
function sendUpstream(reply: FastifyReply, res: PiSoundResponse<unknown>) {
  reply.code(res.status);
  if (typeof res.body === "string") {
    return reply.type(res.contentType || "text/plain; charset=utf-8").send(res.body);
  }
  return reply.send(res.body);
}

/** Gateway-side failures (not configured, unreachable) keep the gateway's error shape. */
async function forward(reply: FastifyReply, call: () => Promise<PiSoundResponse<unknown>>) {
  try {
    return sendUpstream(reply, await call());
  } catch (err: unknown) {
    const error = err as { statusCode?: number; code?: string; message?: string };
    return reply.code(error.statusCode ?? 502).send({ error: { code: error.code ?? "pisound_unavailable", message: error.message } });
  }
}

const invalid = (reply: FastifyReply, message: string) => reply.code(400).send({ error: { code: "invalid_request", message } });

/** Query string of a request as URLSearchParams, keeping only single string values. */
function stringQuery(query: unknown): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries((query ?? {}) as Record<string, unknown>)) {
    if (typeof value === "string") params.set(key, value);
  }
  return params;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function registerSoundRoutes(
  app: FastifyInstance,
  { client, authAllowedHosts }: { client: PiSoundClient; authAllowedHosts?: string[] | undefined }
): void {
  /** DSP writes from the discovery bites: LAN only, like the gate toggles. Returns the refusal, or null when allowed. */
  const lanOnly = (request: FastifyRequest, reply: FastifyReply): DspCaller | null => {
    const caller = dspCaller(request, authAllowedHosts);
    if (!caller.lan) {
      void reply.code(403).send({ error: { code: "lan_only", message: "DSP writes are only accepted on the LAN" } });
      return null;
    }
    return caller;
  };
  /** The role header pisound needs for editable changes: sent only for a verified admin on the LAN. */
  const roleFor = (caller: DspCaller) => (caller.admin ? { role: "admin" as const } : {});

  // 1. Multi-mix management: List all configured mixes and master levels
  app.get("/api/v1/mixes", async (_request, reply) => forward(reply, () => client.getMixes()));

  // 2. Single mix state
  app.get<{ Params: { mixId: string } }>("/api/v1/mixes/:mixId", async (request, reply) =>
    forward(reply, () => client.getMix(request.params.mixId))
  );

  // 3. Set mix master volume (202 proposal while the DSP gate is open, 403 while it is off)
  app.post<{ Params: { mixId: string }; Body: { volumePercent?: number } }>(
    "/api/v1/mixes/:mixId/master/volume",
    async (request, reply) => {
      const volumePercent = request.body?.volumePercent;
      if (typeof volumePercent !== "number") return invalid(reply, "Missing numeric field 'volumePercent'");
      return forward(reply, () => client.setMixMasterVolume(request.params.mixId, volumePercent));
    }
  );

  // 4. Set mix master mute
  app.post<{ Params: { mixId: string }; Body: { muted?: boolean } }>(
    "/api/v1/mixes/:mixId/master/mute",
    async (request, reply) => {
      const muted = request.body?.muted;
      if (typeof muted !== "boolean") return invalid(reply, "Missing boolean field 'muted'");
      return forward(reply, () => client.setMixMasterMute(request.params.mixId, muted));
    }
  );

  // 5. Set channel send routing in mix
  app.post<{
    Params: { mixId: string; channelId: string };
    Body: { enabled?: boolean; volumePercent?: number };
  }>("/api/v1/mixes/:mixId/channels/:channelId", async (request, reply) =>
    forward(reply, () => client.setMixChannel(request.params.mixId, request.params.channelId, request.body || {}))
  );

  // 6. Toggle channel routing in mix
  app.post<{ Params: { mixId: string; channelId: string } }>(
    "/api/v1/mixes/:mixId/channels/:channelId/toggle",
    async (request, reply) => forward(reply, () => client.toggleMixChannel(request.params.mixId, request.params.channelId))
  );

  // 7. Reset mixer to church acoustic baseline (a proposal; setup-class on the UI listeners)
  app.post("/api/v1/reset", async (_request, reply) => forward(reply, () => client.resetToDefaults()));

  // 8. Solo mic
  app.post<{ Params: { channelId: string } }>("/api/v1/mics/:channelId/solo", async (request, reply) =>
    forward(reply, () => client.soloMic(request.params.channelId))
  );

  // 9. Mute mic
  app.post<{ Params: { channelId: string }; Body: { muted?: boolean } }>("/api/v1/mics/:channelId/mute", async (request, reply) => {
    const muted = request.body?.muted;
    if (typeof muted !== "boolean") return invalid(reply, "Missing boolean field 'muted'");
    return forward(reply, () => client.setMicMute(request.params.channelId, muted));
  });

  // 10. Set mic gain
  app.post<{ Params: { channelId: string }; Body: { gainPercent?: number } }>("/api/v1/mics/:channelId/gain", async (request, reply) => {
    const gainPercent = request.body?.gainPercent;
    if (typeof gainPercent !== "number") return invalid(reply, "Missing numeric field 'gainPercent'");
    return forward(reply, () => client.setMicGain(request.params.channelId, gainPercent));
  });

  // 11. Presets recall
  app.post<{ Params: { presetId: string } }>("/api/v1/presets/:presetId/recall", async (request, reply) => {
    const presetId = parseInt(request.params.presetId, 10);
    if (isNaN(presetId)) return invalid(reply, "presetId must be an integer");
    return forward(reply, () => client.recallPreset(presetId));
  });

  // 12. Profiles
  app.get("/api/v1/profiles", async (_request, reply) => forward(reply, () => client.getProfiles()));

  // 13. Sound service full status
  app.get("/api/v1/sound/status", async (_request, reply) => forward(reply, () => client.getStatus()));

  // 14. DSP write gate, soft layer. Setup-class on the UI listeners (like /api/v1/reset).
  app.get("/api/v1/dsp/gate", async (_request, reply) => forward(reply, () => client.getDspGate()));

  app.put<{ Body: { mode?: unknown } }>("/api/v1/dsp/gate", async (request, reply) => {
    const mode = request.body?.mode;
    if (typeof mode !== "string") return invalid(reply, "Missing string field 'mode' (off or confirm)");
    return forward(reply, () => client.setDspGate(mode));
  });

  // 15. AGC gate, soft layer. Setup-class on the UI listeners.
  app.get("/api/v1/agc/gate", async (_request, reply) => forward(reply, () => client.getAgcGate()));

  app.put<{ Body: { mode?: unknown } }>("/api/v1/agc/gate", async (request, reply) => {
    const mode = request.body?.mode;
    if (typeof mode !== "string") return invalid(reply, "Missing string field 'mode' (off or bypass)");
    return forward(reply, () => client.setAgcGate(mode));
  });

  // 15b. PA feedback guard, soft layer. Read on any listener; changes LAN only. Mute arming needs the restatement.
  app.get("/api/v1/feedback-guard", async (_request, reply) => forward(reply, () => client.getFeedbackGuard()));

  app.put<{ Body: { mode?: unknown; restatement?: unknown } }>("/api/v1/feedback-guard", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    const mode = request.body?.mode;
    if (typeof mode !== "string") return invalid(reply, "Missing string field 'mode' (off, alert or mute)");
    const restatement = request.body?.restatement;
    if (restatement !== undefined && typeof restatement !== "string") return invalid(reply, "Field 'restatement' must be a string");
    return forward(reply, () => client.setFeedbackGuard(restatement === undefined ? { mode } : { mode, restatement }));
  });

  app.post("/api/v1/feedback-guard/clear-banner", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    return forward(reply, () => client.clearFeedbackGuardBanner());
  });

  // 16. Confirm a pending DSP change (step 1, then step 2 for pa zones). Setup-class: it sends to the DSP.
  app.post<{ Params: { changeId: string }; Body: { step?: unknown; restatementHash?: unknown } }>(
    "/api/v1/dsp/changes/:changeId/confirm",
    async (request, reply) => {
      const step = request.body?.step;
      if (!Number.isInteger(step)) return invalid(reply, "Missing integer field 'step' (1 or 2)");
      const restatementHash = request.body?.restatementHash;
      if (restatementHash !== undefined && typeof restatementHash !== "string") {
        return invalid(reply, "Field 'restatementHash' must be a string");
      }
      const body = restatementHash === undefined ? { step: step as number } : { step: step as number, restatementHash };
      return forward(reply, () => client.confirmDspChange(request.params.changeId, body));
    }
  );

  // 17. Pending and recent DSP changes (read)
  app.get("/api/v1/dsp/changes", async (_request, reply) => forward(reply, () => client.listDspChanges()));

  // 18. Read-only DSP views for later UI use
  app.get("/api/v1/dsp/router", async (_request, reply) => forward(reply, () => client.getDspRouter()));
  app.get("/api/v1/dsp/outputs", async (_request, reply) => forward(reply, () => client.getDspOutputs()));
  app.get("/api/v1/dsp/sakasti", async (_request, reply) => forward(reply, () => client.getDspSakasti()));
  app.get("/api/v1/dsp/inputs/video", async (_request, reply) => forward(reply, () => client.getDspVideoInputs()));

  // 19. DSP discovery reads: catalog, drift, sweep state and watch config. Read only; open to whoever may read DSP values.
  app.get<{ Querystring: Record<string, string> }>("/api/v1/dsp/catalog", async (request, reply) =>
    forward(reply, () => client.getDspCatalog(stringQuery(request.query)))
  );
  app.get<{ Params: { id: string } }>("/api/v1/dsp/catalog/:id", async (request, reply) =>
    forward(reply, () => client.getDspCatalogPoint(request.params.id))
  );
  app.get<{ Querystring: Record<string, string> }>("/api/v1/dsp/drift", async (request, reply) =>
    forward(reply, () => client.getDspDrift(stringQuery(request.query)))
  );
  app.get<{ Params: { id: string } }>("/api/v1/dsp/sweep/:id", async (request, reply) =>
    forward(reply, () => client.getDspSweep(request.params.id))
  );
  app.get("/api/v1/dsp/watch", async (_request, reply) => forward(reply, () => client.getDspWatch()));

  // 20. DSP discovery writes: LAN only (403 lan_only otherwise). Only a LAN admin sends the role header, which
  // pisound needs for changing editable; a client's own x-pisound-role is never copied (the client builds its headers).
  app.put<{ Body: unknown }>("/api/v1/dsp/watch", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    if (!isObject(request.body)) return invalid(reply, "Body must be a JSON object (the watch config)");
    return forward(reply, () => client.setDspWatch(request.body, roleFor(caller)));
  });

  app.patch<{ Params: { target: string }; Body: unknown }>("/api/v1/dsp/watch/:target", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    if (!isObject(request.body)) return invalid(reply, "Body must be a JSON object (the watch fields to change)");
    return forward(reply, () => client.patchDspWatchPoint(request.params.target, request.body, roleFor(caller)));
  });

  app.post<{ Body: unknown }>("/api/v1/dsp/sweep", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    if (!isObject(request.body)) return invalid(reply, "Body must be a JSON object (the sweep selection)");
    return forward(reply, () => client.startDspSweep(request.body));
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/v1/dsp/points/:id", async (request, reply) => {
    const caller = lanOnly(request, reply);
    if (!caller) return reply;
    if (!isObject(request.body)) return invalid(reply, "Body must be a JSON object (the proposed value)");
    return forward(reply, () => client.proposeDspPoint(request.params.id, request.body, roleFor(caller)));
  });

  // 21. DSP meter leases: a read-only subscription, open like the discovery reads (LAN, relay, viewer). No role header.
  // Create or renew (POST, body optional: { leaseId?, ttlMs? }); status (GET); release (DELETE only, as pisound has it).
  app.get("/api/v1/dsp/meters/lease", async (_request, reply) => forward(reply, () => client.getDspMeterLease()));

  app.post<{ Body: unknown }>("/api/v1/dsp/meters/lease", async (request, reply) => {
    if (request.body !== undefined && request.body !== null && !isObject(request.body)) {
      return invalid(reply, "Body must be a JSON object ({ leaseId?, ttlMs? }) or empty");
    }
    return forward(reply, () => client.createDspMeterLease(request.body ?? undefined));
  });

  app.delete<{ Params: { leaseId: string } }>("/api/v1/dsp/meters/lease/:leaseId", async (request, reply) =>
    forward(reply, () => client.releaseDspMeterLease(request.params.leaseId))
  );
}
