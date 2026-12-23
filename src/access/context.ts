import { AsyncLocalStorage } from "node:async_hooks";
import type { AccessLevel } from "./levels.js";

/**
 * The verified level of the caller of the current request. Set by the access gate in its onRequest hook (enterWith, which
 * the Fastify hook chain keeps for the handler; see tests/access-gate.test.ts). Outbound clients read it to pick the key
 * for that level. Undefined outside a request, e.g. for timers and background polling.
 */
export interface CallerContext {
  level: AccessLevel;
  via: "tunnus" | "key";
  /** The random actor ID of the Tunnus person (see actor-map.ts). Undefined for a key caller. */
  actor?: string | undefined;
}

const store = new AsyncLocalStorage<CallerContext | null>();

export function setCallerContext(ctx: CallerContext | null): void {
  store.enterWith(ctx);
}

export function currentCallerLevel(): AccessLevel | undefined {
  return store.getStore()?.level;
}

export function currentCallerActor(): string | undefined {
  return store.getStore()?.actor;
}
