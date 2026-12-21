/**
 * GET /api/v1/rules/handoff and GET /api/v1/timers/handoff: the "Copy for AI" texts. Read-only, no secrets, built per request
 * so they never go stale. The timer text is pitimer's DSL handoff plus the same venue section.
 */
import type { FastifyInstance } from "fastify";
import { loadVenue, venueMarkdown } from "./venue.js";
import { buildRulesHandoffMarkdown, type HandoffActionDefinition } from "./rules-handoff.js";
import { sampleEventFields } from "./event-fields.js";
import type { BufferedEvent } from "../rules/event-buffer.js";
import { KNOWN_EVENT_TYPES } from "../rules/types.js";

export interface HandoffRoutesOptions {
  venueProfilePath?: string | undefined;
  actions: () => HandoffActionDefinition[];
  /** The newest bus events the rules engine holds (empty when rules are off). */
  recentEvents?: (() => BufferedEvent[]) | undefined;
  /** Fetches pitimer's DSL handoff text. Undefined when no pitimer is configured. */
  timerDsl?: (() => Promise<string>) | undefined;
}

export function registerHandoffRoutes(app: FastifyInstance, options: HandoffRoutesOptions): void {
  app.get("/api/v1/rules/handoff", async (_request, reply) => {
    const eventFields = sampleEventFields(options.recentEvents?.() ?? [], KNOWN_EVENT_TYPES);
    const text = buildRulesHandoffMarkdown({ venue: loadVenue(options.venueProfilePath), actions: options.actions(), eventFields });
    return reply.type("text/markdown; charset=utf-8").send(text);
  });

  app.get("/api/v1/timers/handoff", async (_request, reply) => {
    let dsl: string;
    try {
      if (!options.timerDsl) throw new Error("no timer service configured");
      dsl = await options.timerDsl();
    } catch {
      return reply.code(503).send({ error: { code: "TIMER_UNAVAILABLE", message: "The timer service is not reachable, so its handoff cannot be built." } });
    }
    const venue = venueMarkdown(loadVenue(options.venueProfilePath));
    return reply.type("text/markdown; charset=utf-8").send(`${dsl}\n\n${venue}\n`);
  });
}
