import type { FastifyInstance } from "fastify";
import type { PiGraphicsClient } from "./client.js";

export function registerGraphicsRoutes(app: FastifyInstance, options: { client: PiGraphicsClient }): void {
  const { client } = options;

  const handle = async (fn: () => Promise<unknown>, reply: any) => {
    try {
      return await fn();
    } catch (err: unknown) {
      const error = err as { statusCode?: number; code?: string; message?: string; payload?: unknown };
      // Keep PiGraphics' own error body when it has one (validation details, a full library's entries).
      if (error.payload && typeof error.payload === "object" && error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(error.statusCode).send(error.payload);
      }
      return reply.code(error.statusCode ?? 502).send({
        error: { code: error.code ?? "GRAPHICS_ERROR", message: error.message }
      });
    }
  };

  // Active graphics
  app.get("/api/v1/graphics/active", async (_request, reply) => {
    return handle(() => client.getActive(), reply);
  });

  app.post("/api/v1/graphics/active/show", async (request, reply) => {
    return handle(() => client.showGraphic(request.body), reply);
  });

  app.post<{ Params: { instanceId: string } }>("/api/v1/graphics/active/hide/:instanceId", async (request, reply) => {
    return handle(() => client.hideGraphic(request.params.instanceId), reply);
  });

  app.post("/api/v1/graphics/active/clear", async (_request, reply) => {
    return handle(() => client.clearGraphics(), reply);
  });

  // Bindings
  app.get("/api/v1/graphics/bindings", async (_request, reply) => {
    return handle(() => client.getBindings(), reply);
  });

  app.post("/api/v1/graphics/bindings", async (request, reply) => {
    return handle(() => client.setBindings(request.body), reply);
  });

  // Templates
  app.get<{ Querystring: { tag?: string; tags?: string } }>("/api/v1/graphics/templates", async (request, reply) => {
    return handle(() => client.listTemplates(request.query), reply);
  });

  app.get<{ Params: { id: string } }>("/api/v1/graphics/templates/:id", async (request, reply) => {
    return handle(() => client.getTemplate(request.params.id), reply);
  });

  app.post("/api/v1/graphics/templates", async (request, reply) => {
    return handle(() => client.saveTemplate(request.body), reply);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/graphics/templates/:id", async (request, reply) => {
    return handle(() => client.deleteTemplate(request.params.id), reply);
  });

  app.post<{ Params: { id: string } }>("/api/v1/graphics/templates/:id/duplicate", async (request, reply) => {
    return handle(() => client.duplicateTemplate(request.params.id), reply);
  });

  app.get<{ Params: { id: string } }>("/api/v1/graphics/templates/:id/library", async (request, reply) => {
    return handle(() => client.listTemplateLibrary(request.params.id), reply);
  });

  app.post<{ Params: { id: string } }>("/api/v1/graphics/templates/:id/library", async (request, reply) => {
    return handle(() => client.addTemplateLibraryEntry(request.params.id, request.body), reply);
  });

  app.delete<{ Params: { id: string; entryId: string } }>("/api/v1/graphics/templates/:id/library/:entryId", async (request, reply) => {
    return handle(() => client.deleteTemplateLibraryEntry(request.params.id, request.params.entryId), reply);
  });

  const withCreator = (request: { user?: { sub?: string } }, body: unknown): unknown => {
    const authCreator = request.user?.sub;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
    // The creator is the verified Tunnus subject only. A creator sent in the body is dropped.
    const { creator: _ignoredCreator, ...record } = body as Record<string, unknown>;
    return authCreator ? { ...record, creator: authCreator } : record;
  };

  // Assets
  app.get<{ Querystring: { tag?: string; tags?: string } }>("/api/v1/graphics/assets", async (request, reply) => {
    return handle(() => client.listAssets(request.query), reply);
  });

  // The asset's bytes, so a browser can show it (PiGraphics answers the same way).
  app.get<{ Params: { id: string } }>("/api/v1/graphics/assets/:id", async (request, reply) => {
    return handle(async () => {
      const file = await client.getAssetFile(request.params.id);
      return reply.type(file.contentType).header("cache-control", "private, max-age=300").send(file.body);
    }, reply);
  });

  app.get<{ Params: { id: string } }>("/api/v1/graphics/assets/:id/meta", async (request, reply) => {
    return handle(() => client.getAsset(request.params.id), reply);
  });

  app.post("/api/v1/graphics/assets", async (request, reply) => {
    return handle(() => client.uploadAsset(withCreator(request as never, request.body)), reply);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/graphics/assets/:id", async (request, reply) => {
    return handle(() => client.deleteAsset(request.params.id), reply);
  });

  // Canva integration endpoints
  // Keep this list aligned with PiGraphics' CanvaGraphicPushOptions movement enum.
  // "none" is a plugin convenience option; Canva maps it to "cut" when publishing.
  app.get("/api/v1/canva/animations", async () => ({
    animations: ["none", "fly-left", "fly-right", "fly-bottom", "fly-top", "zoom", "dissolve", "cut"]
  }));

  app.post("/api/v1/graphics/canva/push", async (request, reply) => {
    return handle(() => client.canvaPush(withCreator(request as never, request.body)), reply);
  });

  app.post("/api/v1/graphics/canva/off-air", async (request, reply) => {
    return handle(() => client.canvaOffAir(request.body), reply);
  });

  // Stream status and control
  app.get("/api/v1/graphics/stream/status", async (_request, reply) => {
    return handle(() => client.getStreamStatus(), reply);
  });

  app.post("/api/v1/graphics/stream/start", async (request, reply) => {
    return handle(() => client.startStream(request.body), reply);
  });

  app.post("/api/v1/graphics/stream/stop", async (_request, reply) => {
    return handle(() => client.stopStream(), reply);
  });
}
