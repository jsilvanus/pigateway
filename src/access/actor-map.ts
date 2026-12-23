import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Maps a Tunnus subject to a random actor ID (`act_` + 12 hex). Pigateway keeps the mapping; the Pi apps only ever see the
 * ID, never a name or an e-mail address (pitimer stores it as a timer's owner). The ID for a subject is stable across
 * restarts when a file is given.
 */
export interface ActorMap {
  idFor(subject: string): string;
}

export function createActorMap(file?: string | undefined): ActorMap {
  const bySubject = new Map<string, string>();
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
      for (const [subject, id] of Object.entries(saved)) bySubject.set(subject, id);
    } catch {
      // no map yet
    }
  }
  const save = () => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(Object.fromEntries(bySubject)), { mode: 0o600 });
    } catch {
      // the map is rebuilt from new calls if it cannot be written
    }
  };
  return {
    idFor(subject: string): string {
      const known = bySubject.get(subject);
      if (known) return known;
      const id = `act_${randomBytes(6).toString("hex")}`;
      bySubject.set(subject, id);
      save();
      return id;
    }
  };
}
