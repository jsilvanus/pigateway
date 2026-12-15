/**
 * Persistence-aware wrapper around the rules engine (bite 5). Every change made through here is written to the rules
 * directory as well as applied to the engine:
 *
 * - upsert / remove: the rule file is written or deleted.
 * - setEnabled: a plain enable or disable changes the persisted `enabled` default (permanent). A disable with `for`
 *   or `until` is stored in `rules-state.json` with its expiry, so it is restored after a restart.
 * - Changes the engine makes itself (a `rule` action, a rate-cap trip, a temporary disable running out) reach the
 *   store through onEngineAudit, which the app calls from the engine's audit hook.
 *
 * Nothing here throws on a bad rule document; validation problems come back as `{ ok: false, errors }`.
 */

import type { RuleAuditEntry, RuleRuntimeState, RulesEngine, RulesLogger, SetEnabledOptions } from "./engine.js";
import { RuleStore, type RuleFileProblem } from "./store.js";
import { validateRule } from "./schema.js";
import type { Rule } from "./types.js";

/** The engine methods the service uses. Tests pass a fake with the same shape. */
export type RulesEngineLike = Pick<RulesEngine, "setRules" | "upsertRule" | "removeRule" | "setEnabled" | "getRuleState">;

export interface RulesServiceOptions {
  engine: RulesEngineLike;
  store: RuleStore;
  logger?: RulesLogger | undefined;
  /** Epoch ms; used to drop expired temporary disables at start. */
  now?: (() => number) | undefined;
}

export interface RulesStartReport {
  loaded: number;
  problems: RuleFileProblem[];
  /** Rules whose temporary disable was put back on the engine. */
  restoredDisables: string[];
  /** Temporary disables dropped at start: expired, for a rule that is off for good, or for an unknown rule. */
  droppedDisables: string[];
  /** Set when rules-state.json could not be read. */
  stateError?: string | undefined;
}

export type UpsertResult = { ok: true; rule: Rule } | { ok: false; errors: string[] };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class RulesService {
  private readonly engine: RulesEngineLike;
  private readonly store: RuleStore;
  private readonly logger: RulesLogger | undefined;
  private readonly now: () => number;

  constructor(options: RulesServiceOptions) {
    this.engine = options.engine;
    this.store = options.store;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  /** Loads every rule file into the engine and restores the temporary disables that have not expired. */
  start(): RulesStartReport {
    const { rules, problems } = this.store.loadAll();
    this.engine.setRules(rules);

    const report: RulesStartReport = { loaded: rules.length, problems, restoredDisables: [], droppedDisables: [] };
    const { entries, error } = this.store.readTempDisables();
    if (error !== undefined) report.stateError = error;

    const now = this.now();
    const kept: Record<string, { disabledUntil: string }> = {};
    for (const [id, { disabledUntil }] of Object.entries(entries)) {
      const until = Date.parse(disabledUntil);
      const rule = this.store.get(id);
      // A rule that is off for good has no temporary disable; the expiry would switch it back on.
      if (until <= now || rule === undefined || !rule.enabled) {
        report.droppedDisables.push(id);
        continue;
      }
      try {
        this.engine.setEnabled(id, false, { until });
        kept[id] = { disabledUntil: new Date(until).toISOString() };
        report.restoredDisables.push(id);
      } catch {
        report.droppedDisables.push(id);
      }
    }
    if (report.droppedDisables.length > 0 && error === undefined) this.store.writeTempDisables(kept);
    return report;
  }

  /** Validates, applies and saves a rule. Replacing a rule resets its runtime state, so any temporary disable is cleared. */
  upsert(input: unknown): UpsertResult {
    const checked = validateRule(input);
    if (!checked.ok) return checked;
    const rule = checked.rule;
    try {
      this.engine.upsertRule(rule);
    } catch (err) {
      return { ok: false, errors: [errorText(err)] };
    }
    this.store.clearTempDisable(rule.id);
    this.store.save(rule);
    return { ok: true, rule };
  }

  /** Removes a rule from the engine and deletes its file. Returns false when there was no such rule. */
  remove(id: string): boolean {
    const removed = this.engine.removeRule(id);
    this.store.clearTempDisable(id);
    const deleted = this.store.delete(id);
    return removed || deleted;
  }

  /**
   * Enables or disables a rule. Throws for an unknown rule or bad options, before anything is written.
   * Enable and a permanent disable change the persisted `enabled`; a disable with `for` or `until` is temporary.
   */
  setEnabled(id: string, enabled: boolean, options: SetEnabledOptions = {}): RuleRuntimeState | undefined {
    const rule = this.store.get(id);
    if (rule === undefined) throw new Error(`unknown rule "${id}"`);
    const temporary = !enabled && (options.for !== undefined || options.until !== undefined);
    // The expiry re-enables the rule, so a temporary disable of a rule that is off for good would switch it back on.
    if (temporary && !rule.enabled) throw new Error(`rule "${id}" is disabled; enable it before a temporary disable`);

    this.engine.setEnabled(id, enabled, options);
    if (temporary) {
      const disabledUntil = this.engine.getRuleState(id)?.disabledUntil;
      if (disabledUntil) this.store.setTempDisable(id, disabledUntil);
    } else {
      this.store.clearTempDisable(id);
      this.persistEnabled(id, enabled);
    }
    return this.engine.getRuleState(id);
  }

  /**
   * Keeps the store in step with changes the engine made on its own. Engine-originated changes are audited with a
   * reason of "rule-action" (another rule enabled or disabled this one), "expired" (a temporary disable ran out) or
   * are "tripped" (rate cap). Changes requested through setEnabled are already persisted and are ignored here.
   */
  onEngineAudit(entry: RuleAuditEntry): void {
    try {
      const reason = entry.detail["reason"];
      const id = entry.ruleId;
      if (entry.kind === "tripped") {
        this.store.clearTempDisable(id);
        this.persistEnabled(id, false);
      } else if (entry.kind === "disabled" && reason === "rule-action") {
        const until = entry.detail["until"];
        if (typeof until === "string") {
          this.store.setTempDisable(id, until);
        } else {
          this.store.clearTempDisable(id);
          this.persistEnabled(id, false);
        }
      } else if (entry.kind === "enabled" && reason === "expired") {
        this.store.clearTempDisable(id);
      } else if (entry.kind === "enabled" && reason === "rule-action") {
        this.store.clearTempDisable(id);
        this.persistEnabled(id, true);
      }
    } catch (err) {
      this.logger?.error({ ruleId: entry.ruleId, error: errorText(err) }, "rules persistence failed");
    }
  }

  private persistEnabled(id: string, enabled: boolean): void {
    const rule = this.store.get(id);
    if (rule === undefined || rule.enabled === enabled) return;
    this.store.save({ ...rule, enabled });
  }
}
