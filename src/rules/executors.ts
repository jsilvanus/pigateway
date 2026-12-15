import type { HttpTarget } from "./http-targets.js";
import { isSafeHttpPath } from "./schema.js";
import type { HttpMethod } from "./types.js";

/** Thrown when a step is refused by policy (unknown target, path or method not allowed). Audited as "refused". */
export class RuleRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleRefusedError";
  }
}

export interface HttpCallResult {
  status: number;
}

export type HttpCall = (target: string, method: HttpMethod, path: string, body: unknown) => Promise<HttpCallResult>;

export interface RegistryRunResult {
  ok: boolean;
  target?: string | undefined;
  error?: string | undefined;
}

/** The engine's view of ActionRegistry: nothing else is reachable from a rule. */
export interface RuleExecutors {
  /** True when the action id is registered (available or not). */
  hasAction(actionId: string): boolean;
  /** Runs the registry action as the given actor (`rule:<id>`). Errors come back in the result, not thrown. */
  runAction(actionId: string, params: Record<string, unknown>, actor: string): Promise<RegistryRunResult>;
  httpCall: HttpCall;
}

export const HTTP_CALL_TIMEOUT_MS = 5_000;

export interface HttpExecutorOptions {
  targets: ReadonlyMap<string, HttpTarget>;
  fetchFn?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

/**
 * Builds the http executor over the configured named targets. Enforces the target, method and path allow-list at run
 * time, sends the target's token as a bearer header, follows no redirects, stores no response body and never puts
 * the token into an error message.
 */
export function createHttpExecutor(options: HttpExecutorOptions): HttpCall {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? HTTP_CALL_TIMEOUT_MS;

  return async (targetName, method, path, body) => {
    const target = options.targets.get(targetName);
    if (!target) throw new RuleRefusedError(`http target "${targetName}" is not configured`);
    if (!target.allow.some((entry) => entry.method === method)) {
      throw new RuleRefusedError(`method ${method} is not allowed for target "${targetName}"`);
    }
    const allowed = target.allow.filter((entry) => entry.method === method);
    if (!allowed.some((entry) => path.startsWith(entry.pathPrefix))) {
      throw new RuleRefusedError(`path is not allowed for target "${targetName}" with method ${method}`);
    }
    if (!isSafeHttpPath(path)) throw new RuleRefusedError("path is not safe");
    if (body !== undefined && (method === "GET" || method === "DELETE")) {
      throw new RuleRefusedError(`${method} takes no body`);
    }

    const base = new URL(target.baseUrl);
    const url = new URL(target.baseUrl);
    url.pathname = `${base.pathname.replace(/\/$/, "")}${path}`;
    url.search = "";
    url.hash = "";
    if (url.origin !== base.origin) throw new RuleRefusedError("resolved URL left the target host");

    const headers: Record<string, string> = { accept: "application/json" };
    if (target.token) headers["authorization"] = `Bearer ${target.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      const init: RequestInit = { method, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) };
      if (body !== undefined) init.body = JSON.stringify(body);
      response = await fetchFn(url, init);
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      if (name === "TimeoutError" || name === "AbortError") throw new Error(`timed out after ${timeoutMs / 1000} s`);
      throw new Error(`request failed (${name})`);
    }
    // The body is not stored: drop it so the connection is released.
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status };
  };
}
