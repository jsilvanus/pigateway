/**
 * Append-only audit log for event rules (bite 5): one JSON object per line in `rules-audit.jsonl`, rotated by size
 * (`.1`, `.2`, `.3`, oldest dropped). Strings go through the gateway's redaction helper. Transcript and translation
 * text never reach the file: fields named text, transcript, caption or captions are dropped at any depth.
 *
 * Writing never throws. A failed write is logged and the entry is lost; the rules engine must not stop because
 * the disk is full.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { scrubText } from "../log/redact.js";
import type { RuleAuditEntry, RuleAuditKind, RulesLogger } from "./engine.js";

export const AUDIT_FILE = "rules-audit.jsonl";
export const DEFAULT_AUDIT_MAX_BYTES = 1_000_000;
export const DEFAULT_AUDIT_KEEP = 3;

/** Field names whose values are never written: they carry speech or captions. */
const DROPPED_FIELDS: ReadonlySet<string> = new Set(["text", "transcript", "caption", "captions"]);
const MAX_DEPTH = 12;

export interface AuditLogOptions {
  maxBytes?: number | undefined;
  /** How many rotated files to keep besides the current one. */
  keep?: number | undefined;
  logger?: RulesLogger | undefined;
}

export interface AuditFilter {
  ruleId?: string | undefined;
  kind?: RuleAuditKind | undefined;
}

function errorText(err: unknown): string {
  return scrubText(err instanceof Error ? err.message : String(err));
}

/** A copy of the value that is safe to write: strings redacted, transcript/caption fields removed. */
export function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeForAudit(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROPPED_FIELDS.has(key) || item === undefined) continue;
      out[key] = sanitizeForAudit(item, depth + 1);
    }
    return out;
  }
  return value;
}

function isEntry(value: unknown): value is RuleAuditEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record["at"] === "string" && typeof record["ruleId"] === "string" && typeof record["kind"] === "string";
}

export class AuditLog {
  readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly logger: RulesLogger | undefined;

  constructor(dir: string, options: AuditLogOptions = {}) {
    const root = resolve(dir);
    this.file = join(root, AUDIT_FILE);
    this.maxBytes = options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES;
    this.keep = options.keep ?? DEFAULT_AUDIT_KEEP;
    this.logger = options.logger;
    try {
      mkdirSync(root, { recursive: true });
    } catch (err) {
      this.logger?.error({ error: errorText(err) }, "rules audit directory unavailable");
    }
  }

  /** Appends one entry. Never throws; a failed write is logged. */
  append(entry: RuleAuditEntry): void {
    try {
      const line = `${JSON.stringify(sanitizeForAudit(entry))}\n`;
      this.rotateIfNeeded(Buffer.byteLength(line));
      appendFileSync(this.file, line);
    } catch (err) {
      this.logger?.error({ error: errorText(err) }, "rules audit write failed");
    }
  }

  /** An onAudit callback for the rules engine. */
  sink(): (entry: RuleAuditEntry) => void {
    return (entry) => this.append(entry);
  }

  /**
   * The newest entries first, from the current file and then the rotated ones. Lines that are not valid entries
   * (for example a line cut short by a crash) are skipped.
   */
  read(limit = 100, filter: AuditFilter = {}): RuleAuditEntry[] {
    const max = Math.max(0, Math.floor(limit));
    const out: RuleAuditEntry[] = [];
    for (const file of this.files()) {
      if (out.length >= max) break;
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && out.length < max; i -= 1) {
        const line = (lines[i] ?? "").trim();
        if (line === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isEntry(parsed)) continue;
        if (filter.ruleId !== undefined && parsed.ruleId !== filter.ruleId) continue;
        if (filter.kind !== undefined && parsed.kind !== filter.kind) continue;
        out.push(parsed);
      }
    }
    return out;
  }

  /** Current file first, then .1 (newest rotated) to .keep (oldest). */
  private files(): string[] {
    const rotated = Array.from({ length: this.keep }, (_, i) => `${this.file}.${i + 1}`);
    return [this.file, ...rotated];
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let size = 0;
    try {
      size = statSync(this.file).size;
    } catch {
      size = 0;
    }
    if (size === 0 || size + incomingBytes <= this.maxBytes) return;
    if (this.keep === 0) {
      rmSync(this.file, { force: true });
      return;
    }
    rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i -= 1) renameIfPresent(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    renameIfPresent(this.file, `${this.file}.1`);
  }
}

function renameIfPresent(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as { code?: unknown }).code !== "ENOENT") throw err;
  }
}
