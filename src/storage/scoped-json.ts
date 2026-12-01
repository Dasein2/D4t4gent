import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../errors.js";
import type { z } from "zod";

/** Private, atomic JSON records partitioned by a 64-character business-context scope. */
export class ScopedJsonStore<T> {
  constructor(private readonly root: string, private readonly idPattern: RegExp, private readonly label: string, private readonly schema: z.ZodType<T>) {}

  private directory(scope: string): string {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw new AppError("INVALID_INPUT", `Invalid ${this.label} scope`);
    return join(this.root, scope);
  }

  private path(scope: string, id: string): string {
    if (!this.idPattern.test(id)) throw new AppError("INVALID_INPUT", `Invalid ${this.label} ID`);
    return join(this.directory(scope), `${id}.json`);
  }

  list(scope: string): T[] {
    let names: string[];
    try { names = readdirSync(this.directory(scope)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: T[] = [];
    for (const name of names) {
      if (!this.idPattern.test(name.replace(/\.json$/, "")) || !name.endsWith(".json")) continue;
      try {
        const value = this.readFile(join(this.directory(scope), name));
        if (value) records.push(value);
      } catch {
        // One damaged record must not hide the rest of a private library.
      }
    }
    return records;
  }

  get(scope: string, id: string): T | undefined {
    return this.readFile(this.path(scope, id));
  }

  write(scope: string, id: string, value: T): void {
    const directory = this.directory(scope), path = this.path(scope, id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  remove(scope: string, id: string): void {
    rmSync(this.path(scope, id));
  }

  private readFile(path: string): T | undefined {
    try { return this.schema.parse(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}
