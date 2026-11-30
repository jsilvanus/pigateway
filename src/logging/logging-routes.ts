/**
 * Timing-log routes for pigateway, plus the chain switch that turns the log on or off in pivoice and
 * pitube together. An app that is down is reported as {"error": ...}; there is no retry.
 */

import type { FastifyInstance } from "fastify";
import { TimingLog, validTtlMinutes } from "../timing-log.js";
import { LOG_LEVELS, type LogTail } from "../log/log-tail.js";

export interface ChainTarget {
  app: "pivoice" | "pitube";
  url?: string | undefined;
  token?: string | undefined;
}

export interface LoggingRoutesOptions {
  timing: TimingLog;
  /** Recent log lines (GET /api/v1/logs). Optional: without it the route is not registered. */
  logTail?: LogTail | undefined;
  chain: ChainTarget[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

type ChainState = Record<string, unknown>;

async function callTarget(target: ChainTarget, method: "GET" | "PUT", body: unknown, fetchFn: typeof fetch, timeoutMs: number): Promise<ChainState> {
  if (!target.url) return { error: "not configured" };
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.token) headers.authorization = `Bearer ${target.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  try {
    const res = await fetchFn(`${target.url.replace(/\/+$/, "")}/api/v1/logging`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return (await res.json()) as ChainState;
  } catch (err: unknown) {
    // Never echo the URL: it is on the LAN and the error text would carry it.
    const name = err instanceof Error ? err.name : "error";
    return { error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable" };
  }
}

/** Every app of the chain, asked in parallel. `body` undefined = read the state. */
export async function callChain(
  targets: ChainTarget[],
  method: "GET" | "PUT",
  body: unknown,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000
): Promise<Record<string, ChainState>> {
  const entries = await Promise.all(targets.map(async (t) => [t.app, await callTarget(t, method, body, fetchFn, timeoutMs)] as const));
  return Object.fromEntries(entries);
}

export function registerLoggingRoutes(app: FastifyInstance, options: LoggingRoutesOptions): void {
  const { timing, chain } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3000;

  app.get("/api/v1/logging", async () => timing.state());

  app.put<{ Body: { timing?: unknown; ttlMinutes?: unknown } | undefined }>("/api/v1/logging", async (request, reply) => {
    const parsed = parseSetBody(request.body);
    if (typeof parsed === "string") return reply.code(400).send({ error: parsed });
    return reply.code(200).send(timing.setState(parsed));
  });

  app.get<{ Querystring: { since?: string; limit?: string } }>("/api/v1/logging/timing", async (request, reply) => {
    const since = request.query.since === undefined ? 0 : Number(request.query.since);
    const limit = request.query.limit === undefined ? 200 : Number(request.query.limit);
    if (!Number.isFinite(since) || since < 0) return reply.code(400).send({ error: "since must be epoch milliseconds" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return reply.code(400).send({ error: "limit must be an integer from 1 to 1000" });
    return { records: timing.records({ since, limit }) };
  });

  if (options.logTail) {
    const tail = options.logTail;
    app.get<{ Querystring: { since?: string; limit?: string; level?: string; component?: string } }>("/api/v1/logs", async (request, reply) => {
      const { since, limit, level, component } = request.query;
      const sinceNum = since === undefined ? 0 : Number(since);
      const limitNum = limit === undefined ? 200 : Number(limit);
      if (!Number.isInteger(sinceNum) || sinceNum < 0) return reply.code(400).send({ error: "since must be a line sequence number from the last answer" });
      if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 1000) return reply.code(400).send({ error: "limit must be an integer from 1 to 1000" });
      if (level !== undefined && !(level in LOG_LEVELS)) return reply.code(400).send({ error: "level must be trace, debug, info, warn, error or fatal" });
      return tail.records({ since: sinceNum, limit: limitNum, level, component });
    });
  }

  app.get("/api/v1/logging/chain", async () => ({
    pigateway: timing.state(),
    ...(await callChain(chain, "GET", undefined, fetchFn, timeoutMs)),
  }));

  app.put<{ Body: { timing?: unknown; ttlMinutes?: unknown } | undefined }>("/api/v1/logging/chain", async (request, reply) => {
    const parsed = parseSetBody(request.body);
    if (typeof parsed === "string") return reply.code(400).send({ error: parsed });
    const own = timing.setState(parsed);
    const body = { timing: parsed.timing, ...(parsed.ttlMinutes !== undefined ? { ttlMinutes: parsed.ttlMinutes } : {}) };
    return reply.code(200).send({ pigateway: own, ...(await callChain(chain, "PUT", body, fetchFn, timeoutMs)) });
  });
}

/** Validates a PUT body; returns the change or an error message. */
export function parseSetBody(body: { timing?: unknown; ttlMinutes?: unknown } | undefined): { timing: boolean; ttlMinutes?: number } | string {
  const b = body ?? {};
  if (typeof b.timing !== "boolean") return "timing must be true or false";
  if (b.ttlMinutes !== undefined) {
    const ttl = validTtlMinutes(b.ttlMinutes);
    if (ttl === null) return "ttlMinutes must be an integer from 1 to 1440";
    return { timing: b.timing, ttlMinutes: ttl };
  }
  return { timing: b.timing };
}
