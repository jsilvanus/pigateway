import type { GatewayEvent, RuleEventPayload, RuleEventState } from "../events.js";
import { EventRingBuffer, EVENT_BUFFER_SIZE, type BufferedEvent } from "./event-buffer.js";
import { evaluate, type EvalEvent, type LastEvent, type LeafTrace } from "./evaluate.js";
import { runDryRun, type DryRunInput, type DryRunResult } from "./dry-run.js";
import { DEFAULT_RATE_CAP_PER_MINUTE, RuleStateMachine, type RuleStateSnapshot } from "./rule-state.js";
import { safetyIssues } from "./safety.js";
import { renderTemplate } from "./template.js";
import { parseDuration, type Rule, type RuleAction } from "./types.js";

/**
 * Rules engine (bite 4): subscribes to the gateway event bus, evaluates enabled rules and runs their
 * `then` / `else` actions. Rules are held in memory (persistence is bite 5).
 *
 * Actions run in this bite: `notify`, `emit` and `rule` (enable/disable another rule). `action` and `http`
 * are never executed here, only audited. A rule in `dry` mode runs nothing at all.
 *
 * Events are processed through a small queue. An event emitted by a rule action re-enters the bus
 * synchronously; it is queued and handled after the current event, so there is no recursion.
 */

/** A rule-emitted event may travel through at most this many hops. An event at this depth triggers no actions. */
export const MAX_CHAIN_DEPTH = 3;

const RULE_ACTOR_PREFIX = "rule:";

export interface RulesClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Real clock for production wiring. Timers are unref'd so they never keep the process alive. */
export const systemClock: RulesClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface RulesBroker {
  subscribe(listener: (event: GatewayEvent) => void): () => void;
  emit(event: GatewayEvent): void;
}

export interface RulesNotifier {
  send(contact: string, subject: string, body: string): unknown;
}

export interface RulesLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** Every audit kind. "saved" and "deleted" are written by the rules routes (bite 6) for rule edits. */
export const RULE_AUDIT_KINDS = ["fired", "recovered", "suppressed", "action", "enabled", "disabled", "tripped", "saved", "deleted"] as const;
export type RuleAuditKind = (typeof RULE_AUDIT_KINDS)[number];

export interface RuleAuditEntry {
  /** ISO timestamp. */
  at: string;
  ruleId: string;
  kind: RuleAuditKind;
  detail: Record<string, unknown>;
}

export interface RulesEngineOptions {
  broker: RulesBroker;
  clock: RulesClock;
  notify: RulesNotifier;
  /** Current WorldState snapshot, read by `world.*` fields on every evaluation. */
  ctxWorld: () => unknown;
  logger: RulesLogger;
  onAudit?: ((entry: RuleAuditEntry) => void) | undefined;
  /** Max firings per rolling minute before a rule trips (default 6). */
  rateCapPerMinute?: number | undefined;
  /** How many recent bus events the ring buffer keeps, for dry-run replay (default EVENT_BUFFER_SIZE). */
  eventBufferSize?: number | undefined;
}

export interface SetEnabledOptions {
  /** Disable only: re-enable automatically after this duration, e.g. "30m". */
  for?: string | undefined;
  /** Disable only: re-enable automatically at this ISO time or epoch ms. */
  until?: string | number | undefined;
  /** Who asked for the change; recorded in the audit entry and the bus event. */
  actor?: string | undefined;
}

export interface RuleRuntimeState extends RuleStateSnapshot {
  ruleId: string;
  name: string;
  mode: Rule["mode"];
  enabled: boolean;
  /** ISO time when a temporary disable ends, or null. */
  disabledUntil: string | null;
}

interface Timer {
  handle: unknown;
}

interface Runtime {
  rule: Rule;
  machine: RuleStateMachine;
  enabled: boolean;
  disabledUntil: number | null;
  recheckTimer: Timer | null;
  disableTimer: Timer | null;
  lastLeaves: LeafTrace[];
  lastSuppressedReason: string | null;
}

type Work =
  | { kind: "bus"; event: GatewayEvent }
  | { kind: "recheck"; rt: Runtime }
  | { kind: "expire"; rt: Runtime };

interface Tag {
  actor?: string | undefined;
  depth: number;
}

interface BranchContext {
  state: "fired" | "recovered";
  depth: number;
  trigger: string;
}

interface Origin {
  reason: string;
  actor?: string | undefined;
  depth?: number | undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Reads the loop-safety tag a rule action puts on an event: `actor` (rule:<id>) and `depth`. */
function readTag(data: unknown): Tag {
  if (typeof data !== "object" || data === null) return { depth: 0 };
  const record = data as Record<string, unknown>;
  const actor = typeof record["actor"] === "string" ? record["actor"] : undefined;
  const depth = record["depth"];
  return { actor, depth: typeof depth === "number" && Number.isInteger(depth) && depth >= 0 ? depth : 0 };
}

export class RulesEngine {
  private readonly broker: RulesBroker;
  private readonly clock: RulesClock;
  private readonly notify: RulesNotifier;
  private readonly ctxWorld: () => unknown;
  private readonly logger: RulesLogger;
  private readonly onAudit: (entry: RuleAuditEntry) => void;
  private readonly rateCap: number;

  private readonly runtimes = new Map<string, Runtime>();
  private readonly cache = new Map<string, LastEvent>();
  /** Every bus event, rules or not, redacted for transcript and translation. Read by dryRun's replay. */
  private readonly buffer: EventRingBuffer;
  private readonly queue: Work[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private draining = false;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(options: RulesEngineOptions) {
    this.broker = options.broker;
    this.clock = options.clock;
    this.notify = options.notify;
    this.ctxWorld = options.ctxWorld;
    this.logger = options.logger;
    this.onAudit = options.onAudit ?? (() => undefined);
    this.rateCap = options.rateCapPerMinute ?? DEFAULT_RATE_CAP_PER_MINUTE;
    this.buffer = new EventRingBuffer(options.eventBufferSize ?? EVENT_BUFFER_SIZE);
    this.unsubscribe =this.broker.subscribe((event) => this.enqueue({ kind: "bus", event }));
  }

  /** Replaces every rule. Rules that cannot be built (bad window, timezone) are logged and skipped. */
  setRules(rules: Rule[]): void {
    const ids = new Set<string>();
    for (const rule of rules) {
      if (ids.has(rule.id)) throw new Error(`duplicate rule id "${rule.id}"`);
      ids.add(rule.id);
    }
    for (const runtime of this.runtimes.values()) this.dropRuntime(runtime);
    this.runtimes.clear();
    for (const rule of rules) {
      try {
        this.runtimes.set(rule.id, this.build(rule));
      } catch (err) {
        this.logger.error({ ruleId: rule.id, error: errorText(err) }, "rule not loaded");
      }
    }
  }

  /** Adds or replaces one rule. Replacing resets its runtime state (episode, cooldown, rate history). */
  upsertRule(rule: Rule): void {
    const runtime = this.build(rule);
    const previous = this.runtimes.get(rule.id);
    if (previous) this.dropRuntime(previous);
    this.runtimes.set(rule.id, runtime);
  }

  removeRule(id: string): boolean {
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    this.dropRuntime(runtime);
    this.runtimes.delete(id);
    return true;
  }

  /**
   * Enables or disables a rule. A disable with `for` or `until` re-enables the rule automatically.
   * Throws for an unknown rule or a bad duration.
   */
  setEnabled(id: string, enabled: boolean, options: SetEnabledOptions = {}): void {
    this.applyEnabled(id, enabled, options, { reason: "api", actor: options.actor });
  }

  getRuleState(id: string): RuleRuntimeState | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return {
      ...runtime.machine.getState(this.clock.now()),
      ruleId: runtime.rule.id,
      name: runtime.rule.name,
      mode: runtime.rule.mode,
      enabled: runtime.enabled,
      disabledUntil: runtime.disabledUntil === null ? null : new Date(runtime.disabledUntil).toISOString(),
    };
  }

  /**
   * Dry run of one rule: a saved rule by id, or an unsaved Rule object. Uses a fresh state machine and a copy of the
   * event cache. It never runs an action, sends, publishes, audits or changes any rule state. Throws for an unknown id
   * or a rule that cannot be built (bad window or timezone).
   */
  dryRun(rule: string | Rule, input: DryRunInput): DryRunResult {
    let target: Rule;
    let enabled: boolean;
    if (typeof rule === "string") {
      const runtime = this.runtimes.get(rule);
      if (!runtime) throw new Error(`unknown rule "${rule}"`);
      target = runtime.rule;
      enabled = runtime.enabled;
    } else {
      target = rule;
      enabled = rule.enabled;
    }
    return runDryRun(
      {
        rule: target,
        enabled,
        cache: this.cache,
        world: this.world(),
        now: this.clock.now(),
        buffer: this.buffer.snapshot(),
        rateCapPerMinute: this.rateCap,
      },
      input,
    );
  }

  /** The buffered bus events, oldest first. Transcript and translation are metadata only. */
  recentEvents(): BufferedEvent[] {
    return this.buffer.snapshot();
  }

  /** Resolves once every action started so far has finished (notify calls are the only async ones). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  /** Unsubscribes from the bus, cancels every timer and drops all rules. */
  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    for (const runtime of this.runtimes.values()) this.dropRuntime(runtime);
    this.runtimes.clear();
    this.queue.length = 0;
  }

  // ------------------------------------------------------------------ queue

  private enqueue(work: Work): void {
    if (this.disposed) return;
    this.queue.push(work);
    this.drain();
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      let work = this.queue.shift();
      while (work !== undefined) {
        this.handle(work);
        work = this.queue.shift();
      }
    } finally {
      this.draining = false;
    }
  }

  private handle(work: Work): void {
    try {
      if (work.kind === "bus") {
        this.handleBus(work.event);
      } else if (work.kind === "recheck") {
        if (this.runtimes.get(work.rt.rule.id) !== work.rt) return;
        work.rt.recheckTimer = null;
        this.evaluateRule(work.rt, undefined, 0);
      } else {
        if (this.runtimes.get(work.rt.rule.id) !== work.rt) return;
        this.applyEnabled(work.rt.rule.id, true, {}, { reason: "expired" });
      }
    } catch (err) {
      this.logger.error({ error: errorText(err) }, "rules engine step failed");
    }
  }

  private handleBus(event: GatewayEvent): void {
    const now = this.clock.now();
    this.buffer.push(event.type, event.data, now);
    this.cache.set(event.type, { data: event.data, at: now });
    const tag = readTag(event.data);
    for (const runtime of [...this.runtimes.values()]) {
      if (!runtime.enabled) continue;
      if (!runtime.rule.trigger.events.includes(event.type)) continue;
      // A rule never reacts to events its own actions produced.
      if (tag.actor === `${RULE_ACTOR_PREFIX}${runtime.rule.id}`) continue;
      this.evaluateRule(runtime, { type: event.type, data: event.data, at: now }, tag.depth);
    }
  }

  // ------------------------------------------------------------------ evaluation

  private evaluateRule(runtime: Runtime, trigger: EvalEvent | undefined, depth: number): void {
    const { rule } = runtime;
    const now = this.clock.now();
    const staleAfterMs = rule.staleAfter === undefined ? undefined : (parseDuration(rule.staleAfter) ?? undefined);
    const result = evaluate(rule.when, {
      event: trigger,
      last: this.cache,
      world: this.world(),
      now,
      staleAfterMs,
    });
    runtime.lastLeaves = result.leaves;

    const step = runtime.machine.step({ now, value: result.value });
    this.scheduleRecheck(runtime, step.nextCheckAt);

    if (step.reason === "rate-cap") {
      this.trip(runtime);
      return;
    }
    if (step.reason !== undefined) {
      if (runtime.lastSuppressedReason !== step.reason) {
        runtime.lastSuppressedReason = step.reason;
        this.audit(rule.id, "suppressed", { reason: step.reason });
        this.publish(rule, "suppressed", { reason: step.reason });
      }
    } else {
      runtime.lastSuppressedReason = null;
    }

    if (step.fire) this.fire(runtime, trigger?.type ?? "timer", depth);
    if (step.recover) this.recover(runtime, depth);
  }

  private fire(runtime: Runtime, trigger: string, depth: number): void {
    const { rule } = runtime;
    this.audit(rule.id, "fired", { trigger, depth, leaves: runtime.lastLeaves });
    this.publish(rule, "fired");
    this.runBranch(runtime, rule.then, { state: "fired", depth, trigger });
  }

  private recover(runtime: Runtime, depth: number): void {
    const { rule } = runtime;
    this.audit(rule.id, "recovered", { depth });
    this.publish(rule, "recovered");
    this.runBranch(runtime, rule.else, { state: "recovered", depth, trigger: "condition-false" });
  }

  private trip(runtime: Runtime): void {
    const { rule } = runtime;
    const now = this.clock.now();
    runtime.enabled = false;
    runtime.disabledUntil = null;
    runtime.lastSuppressedReason = null;
    this.clearDisableTimer(runtime);
    this.cancelRecheck(runtime);
    runtime.machine.setEnabled(false, now);
    this.audit(rule.id, "tripped", { reason: "rate-cap", perMinute: this.rateCap });
    this.publish(rule, "tripped", { reason: "rate-cap" });
    this.logger.warn({ ruleId: rule.id, perMinute: this.rateCap }, "rule tripped and disabled");
  }

  // ------------------------------------------------------------------ enable / disable

  private applyEnabled(id: string, enabled: boolean, options: SetEnabledOptions, origin: Origin): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error(`unknown rule "${id}"`);
    const now = this.clock.now();
    const until = enabled ? null : this.resolveUntil(options, now);

    this.clearDisableTimer(runtime);
    if (enabled) {
      runtime.disabledUntil = null;
    } else {
      runtime.disabledUntil = until;
      if (until !== null) {
        const handle = this.clock.setTimeout(() => this.enqueue({ kind: "expire", rt: runtime }), until - now);
        runtime.disableTimer = { handle };
      }
    }

    if (runtime.enabled === enabled) return;
    runtime.enabled = enabled;
    runtime.machine.setEnabled(enabled, now);
    this.cancelRecheck(runtime);

    const state: RuleEventState = enabled ? "enabled" : "disabled";
    const detail: Record<string, unknown> = { until: until === null ? null : new Date(until).toISOString() };
    if (origin.actor !== undefined) detail["actor"] = origin.actor;
    this.audit(id, state, { reason: origin.reason, ...detail });
    this.publish(runtime.rule, state, { reason: origin.reason, actor: origin.actor, depth: origin.depth, detail });
  }

  private resolveUntil(options: SetEnabledOptions, now: number): number | null {
    if (options.for !== undefined && options.until !== undefined) {
      throw new Error("give either for or until, not both");
    }
    if (options.for !== undefined) {
      const ms = parseDuration(options.for);
      if (ms === null || ms <= 0) throw new Error(`invalid duration "${options.for}"`);
      return now + ms;
    }
    if (options.until !== undefined) {
      const at = typeof options.until === "number" ? options.until : Date.parse(options.until);
      if (!Number.isFinite(at) || at <= now) throw new Error("until must be a future time");
      return at;
    }
    return null;
  }

  // ------------------------------------------------------------------ actions

  private runBranch(runtime: Runtime, actions: RuleAction[], context: BranchContext): void {
    if (actions.length === 0) return;
    if (context.depth >= MAX_CHAIN_DEPTH) {
      this.audit(runtime.rule.id, "suppressed", { reason: "chain-depth", depth: context.depth, branch: context.state });
      return;
    }
    this.runActions(runtime, actions, context);
  }

  /**
   * Runs actions in order. Synchronous actions run inline, so a later `rule` action has taken effect before
   * the next event is handled. Only a notify call makes the chain asynchronous.
   */
  private runActions(runtime: Runtime, actions: RuleAction[], context: BranchContext): void {
    let index = 0;
    const runFrom = (): Promise<unknown> | undefined => {
      while (index < actions.length) {
        const action = actions[index] as RuleAction;
        index += 1;
        const pending = this.runAction(runtime, action, context);
        if (pending !== undefined) return pending.then(runFrom);
      }
      return undefined;
    };
    const chain = runFrom();
    if (chain !== undefined) this.track(chain);
  }

  private track(chain: Promise<unknown>): void {
    const settled = chain.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(settled);
    void settled.then(() => {
      this.pending.delete(settled);
    });
  }

  /** Runs one action. Returns a promise only for an async action. Never throws. */
  private runAction(runtime: Runtime, action: RuleAction, context: BranchContext): Promise<unknown> | undefined {
    const { rule } = runtime;
    if (rule.mode === "dry") {
      this.actionAudit(rule.id, action.type, "would-have-run", context);
      return undefined;
    }
    try {
      switch (action.type) {
        case "notify":
          return this.runNotify(runtime, action, context);
        case "emit":
          this.publish(rule, context.state, {
            actor: `${RULE_ACTOR_PREFIX}${rule.id}`,
            depth: context.depth + 1,
            detail: action.data ?? {},
          });
          this.actionAudit(rule.id, "emit", "ok", context, { depth: context.depth + 1 });
          return undefined;
        case "rule":
          if (action.ruleId === rule.id) throw new Error("a rule may not enable or disable itself");
          this.applyEnabled(
            action.ruleId,
            action.enabled,
            { for: action.for },
            { reason: "rule-action", actor: `${RULE_ACTOR_PREFIX}${rule.id}`, depth: context.depth + 1 },
          );
          this.actionAudit(rule.id, "rule", "ok", context, { target: action.ruleId, enabled: action.enabled });
          return undefined;
        case "action":
        case "http": {
          const issues = safetyIssues(action);
          if (issues.length > 0) {
            this.actionAudit(rule.id, action.type, "refused", context, { issues });
          } else {
            this.actionAudit(rule.id, action.type, "would-run-not-implemented", context, {
              message: "would run (not implemented in this bite)",
            });
          }
          return undefined;
        }
      }
    } catch (err) {
      this.actionFailed(rule, action.type, context, err);
    }
    return undefined;
  }

  private runNotify(runtime: Runtime, action: Extract<RuleAction, { type: "notify" }>, context: BranchContext): Promise<void> {
    const { rule } = runtime;
    const vars = { time: this.iso(), rule: rule.name };
    const subject = renderTemplate(action.subject, vars);
    const body = renderTemplate(action.body, vars);
    return (async () => {
      await this.notify.send(action.contact, subject, body);
      this.actionAudit(rule.id, "notify", "ok", context, { contact: action.contact });
    })().catch((err: unknown) => this.actionFailed(rule, "notify", context, err));
  }

  private actionAudit(
    ruleId: string,
    type: RuleAction["type"],
    status: string,
    context: BranchContext,
    extra: Record<string, unknown> = {},
  ): void {
    this.audit(ruleId, "action", { type, status, branch: context.state, depth: context.depth, ...extra });
  }

  private actionFailed(rule: Rule, type: RuleAction["type"], context: BranchContext, err: unknown): void {
    const error = errorText(err);
    this.actionAudit(rule.id, type, "failed", context, { error });
    this.logger.warn({ ruleId: rule.id, type, error }, "rule action failed");
  }

  // ------------------------------------------------------------------ helpers

  private build(rule: Rule): Runtime {
    const machine = new RuleStateMachine(rule, { rateCapPerMinute: this.rateCap });
    return {
      rule,
      machine,
      enabled: rule.enabled,
      disabledUntil: null,
      recheckTimer: null,
      disableTimer: null,
      lastLeaves: [],
      lastSuppressedReason: null,
    };
  }

  private scheduleRecheck(runtime: Runtime, at: number | null): void {
    this.cancelRecheck(runtime);
    if (at === null) return;
    const delay = Math.max(0, at - this.clock.now());
    const handle = this.clock.setTimeout(() => this.enqueue({ kind: "recheck", rt: runtime }), delay);
    runtime.recheckTimer = { handle };
  }

  private cancelRecheck(runtime: Runtime): void {
    if (runtime.recheckTimer !== null) {
      this.clock.clearTimeout(runtime.recheckTimer.handle);
      runtime.recheckTimer = null;
    }
  }

  private clearDisableTimer(runtime: Runtime): void {
    if (runtime.disableTimer !== null) {
      this.clock.clearTimeout(runtime.disableTimer.handle);
      runtime.disableTimer = null;
    }
  }

  private dropRuntime(runtime: Runtime): void {
    this.cancelRecheck(runtime);
    this.clearDisableTimer(runtime);
  }

  private world(): unknown {
    try {
      return this.ctxWorld();
    } catch (err) {
      this.logger.warn({ error: errorText(err) }, "world state unavailable for rule evaluation");
      return undefined;
    }
  }

  private iso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private audit(ruleId: string, kind: RuleAuditKind, detail: Record<string, unknown>): void {
    const entry: RuleAuditEntry = { at: this.iso(), ruleId, kind, detail };
    try {
      this.onAudit(entry);
    } catch (err) {
      this.logger.error({ ruleId, error: errorText(err) }, "rule audit sink failed");
    }
  }

  private publish(
    rule: Rule,
    state: RuleEventState,
    extra: { reason?: string | undefined; actor?: string | undefined; depth?: number | undefined; detail?: Record<string, unknown> | undefined } = {},
  ): void {
    const data: RuleEventPayload = { ruleId: rule.id, name: rule.name, state, at: this.iso() };
    if (extra.reason !== undefined) data.reason = extra.reason;
    if (extra.actor !== undefined) data.actor = extra.actor;
    if (extra.depth !== undefined) data.depth = extra.depth;
    if (extra.detail !== undefined) data.detail = extra.detail;
    try {
      this.broker.emit({ type: "rule", data });
    } catch (err) {
      this.logger.error({ ruleId: rule.id, state, error: errorText(err) }, "rule event publish failed");
    }
  }
}
