/**
 * File persistence for event rules (bite 5). One JSON file per rule (`<id>.json`) plus `rules-state.json`, which
 * holds the temporary disables (`{ id: { disabledUntil } }`). Both are written atomically (tmp file, then rename).
 *
 * The file name is always derived from a validated rule id, so a path cannot leave the rules directory. A file
 * that cannot be read or validated is skipped and reported; loading never throws.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { scrubText } from "../log/redact.js";
import { validateRule } from "./schema.js";
import type { Rule } from "./types.js";

export const RULES_STATE_FILE = "rules-state.json";
const RULE_FILE_SUFFIX = ".json";
/** Ids that would collide with files kept in the same directory. */
const RESERVED_IDS: ReadonlySet<string> = new Set(["rules-state"]);
const ID_PATTERN = /^[a-z0-9-]{1,64}$/;

export interface RuleFileProblem {
  /** File name relative to the rules directory. */
  file: string;
  errors: string[];
}

export interface LoadedRules {
  rules: Rule[];
  problems: RuleFileProblem[];
}

export interface TempDisableEntry {
  /** ISO time when the temporary disable ends. */
  disabledUntil: string;
}

export interface TempDisableRead {
  entries: Record<string, TempDisableEntry>;
  /** Set when the state file exists but cannot be read; the entries are then empty. */
  error?: string | undefined;
}

/** True for an id that is safe to use as a file name in the rules directory. */
export function isSafeRuleId(id: unknown): id is string {
  return typeof id === "string" && ID_PATTERN.test(id) && !RESERVED_IDS.has(id);
}

function errorText(err: unknown): string {
  return scrubText(err instanceof Error ? err.message : String(err));
}

export class RuleStore {
  readonly dir: string;
  /** Rules as of the last loadAll or save. */
  private readonly rules = new Map<string, Rule>();

  constructor(dir: string) {
    this.dir = resolve(dir);
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      // A missing directory surfaces as a load problem and as an error on the first save.
    }
  }

  /** Reads and validates every rule file. Invalid or unreadable files are skipped and listed in `problems`. */
  loadAll(): LoadedRules {
    this.rules.clear();
    const rules: Rule[] = [];
    const problems: RuleFileProblem[] = [];
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (err) {
      return { rules, problems: [{ file: this.dir, errors: [`cannot read rules directory: ${errorText(err)}`] }] };
    }
    for (const file of names.sort()) {
      if (!file.endsWith(RULE_FILE_SUFFIX) || file === RULES_STATE_FILE) continue;
      const expectedId = file.slice(0, -RULE_FILE_SUFFIX.length);
      if (!isSafeRuleId(expectedId)) {
        problems.push({ file, errors: ["file name must be <id>.json, with a valid rule id"] });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(this.dir, file), "utf8"));
      } catch (err) {
        problems.push({ file, errors: [`unreadable: ${errorText(err)}`] });
        continue;
      }
      const checked = validateRule(parsed);
      if (!checked.ok) {
        problems.push({ file, errors: checked.errors });
        continue;
      }
      if (checked.rule.id !== expectedId) {
        problems.push({ file, errors: [`rule id "${checked.rule.id}" does not match the file name`] });
        continue;
      }
      rules.push(checked.rule);
      this.rules.set(checked.rule.id, checked.rule);
    }
    return { rules, problems };
  }

  /** The rule as of the last loadAll or save. */
  get(id: string): Rule | undefined {
    return this.rules.get(id);
  }

  /** Every rule as of the last loadAll or save, sorted by id. */
  list(): Rule[] {
    return [...this.rules.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Writes `<id>.json` atomically. Throws on an unsafe id or a write failure. */
  save(rule: Rule): void {
    const target = this.pathFor(rule.id);
    const tmp = join(this.dir, `.${rule.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, `${JSON.stringify(rule, null, 2)}\n`, { flag: "wx" });
      renameSync(tmp, target);
    } catch (err) {
      removeQuietly(tmp);
      throw err;
    }
    this.rules.set(rule.id, rule);
  }

  /** Removes `<id>.json`. Returns false when there was no such file. Throws on an unsafe id. */
  delete(id: string): boolean {
    const target = this.pathFor(id);
    this.rules.delete(id);
    if (!existsSync(target)) return false;
    rmSync(target, { force: true });
    return true;
  }

  /** Reads `rules-state.json`. A missing file is an empty state; an unreadable one is reported, never thrown. */
  readTempDisables(): TempDisableRead {
    let raw: string;
    try {
      raw = readFileSync(this.statePath(), "utf8");
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return code === "ENOENT" ? { entries: {} } : { entries: {}, error: errorText(err) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { entries: {}, error: `invalid JSON: ${errorText(err)}` };
    }
    const entries: Record<string, TempDisableEntry> = {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { entries, error: "state file must be an object" };
    }
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isSafeRuleId(id)) continue;
      const until = typeof value === "object" && value !== null ? (value as Record<string, unknown>)["disabledUntil"] : undefined;
      if (typeof until !== "string" || !Number.isFinite(Date.parse(until))) continue;
      entries[id] = { disabledUntil: until };
    }
    return { entries };
  }

  /** Replaces `rules-state.json` atomically. */
  writeTempDisables(entries: Record<string, TempDisableEntry>): void {
    this.writeAtomic(this.statePath(), `${JSON.stringify(entries, null, 2)}\n`);
  }

  setTempDisable(id: string, disabledUntil: string): void {
    this.pathFor(id);
    const { entries } = this.readTempDisables();
    entries[id] = { disabledUntil };
    this.writeTempDisables(entries);
  }

  /** Drops the temporary disable of a rule, if it has one. */
  clearTempDisable(id: string): void {
    const { entries } = this.readTempDisables();
    if (!(id in entries)) return;
    delete entries[id];
    this.writeTempDisables(entries);
  }

  private statePath(): string {
    return join(this.dir, RULES_STATE_FILE);
  }

  /** The file for a rule id. Throws for an id that is not safe to use as a file name. */
  private pathFor(id: string): string {
    if (!isSafeRuleId(id)) throw new Error(`invalid rule id "${String(id)}"`);
    const target = join(this.dir, `${id}${RULE_FILE_SUFFIX}`);
    const rel = relative(this.dir, target);
    if (rel.startsWith("..") || isAbsolute(rel) || rel.includes("/")) throw new Error(`invalid rule id "${id}"`);
    return target;
  }

  private writeAtomic(target: string, content: string): void {
    const tmp = join(this.dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, content, { flag: "wx" });
      renameSync(tmp, target);
    } catch (err) {
      removeQuietly(tmp);
      throw err;
    }
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // nothing more to do
  }
}
