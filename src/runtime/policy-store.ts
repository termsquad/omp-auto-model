import { Database } from "bun:sqlite";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { policySchema, type Policy } from "../core/policy";

const MAX_POLICY_BYTES = 1_048_576;
export interface PolicySnapshot { policy: Policy; revision: string | null }
export class PolicyConflict extends Error {
  constructor() { super("The model pool changed in another session. Reopen it and try again."); }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function parsePolicy(text: string): Policy {
  // JSON.parse first validates syntax. Scan complete string tokens to reject
  // duplicate object keys (including escaped spellings) before schema parsing.
  const parsed: unknown = JSON.parse(text);
  const frames: Array<Set<string> | undefined> = [];
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/gs)) {
    switch (match[0]) {
      case "{": frames.push(new Set()); break;
      case "[": frames.push(undefined); break;
      case "}": case "]": frames.pop(); break;
      default:
        if (match[2]) {
          const key = JSON.parse(match[1]!) as string;
          const seen = frames.at(-1)!;
          if (seen.has(key) || key === "__proto__" || key === "constructor" || key === "prototype") {
            throw new Error("Duplicate or reserved key in Auto Model policy.");
          }
          seen.add(key);
        }
    }
  }
  return policySchema.parse(parsed);
}

export class PolicyStore {
  readonly directory: string;
  readonly path: string;
  #cached: PolicySnapshot | undefined;

  constructor(agentDir: string) {
    this.directory = join(agentDir, "omp-auto-model");
    this.path = join(this.directory, "config.json");
  }

  read(): PolicySnapshot {
    let fd: number;
    try {
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      if (this.#cached?.revision !== null) this.#cached = { revision: null, policy: policySchema.parse({ version: 1 }) };
      return this.#cached!;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_POLICY_BYTES) throw new Error("Auto Model policy must be a regular file under 1 MiB.");
      const text = readFileSync(fd, "utf8");
      if (this.#cached?.revision === text) return this.#cached;
      return this.#cached = { revision: text, policy: parsePolicy(text) };
    } finally { closeSync(fd); }
  }

  save(before: PolicySnapshot, policy: Policy): PolicySnapshot {
    const normalized = policySchema.parse(policy);
    const revision = `${JSON.stringify(normalized, null, 2)}\n`;
    if (Buffer.byteLength(revision) > MAX_POLICY_BYTES) throw new Error("Auto Model policy exceeds 1 MiB.");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const root = lstatSync(this.directory);
    if (!root.isDirectory() || (process.platform !== "win32" && (root.mode & 0o077) !== 0)) {
      throw new Error("Make the Auto Model configuration directory a private directory before saving.");
    }
    using lock = new Database(join(this.directory, "policy-lock.sqlite"));
    lock.run("PRAGMA busy_timeout = 1500");
    const save = lock.transaction(() => {
      if (this.read().revision !== before.revision) throw new PolicyConflict();
      if (revision === before.revision) return;
      const temporary = join(this.directory, `.config-${crypto.randomUUID()}`);
      const fd = openSync(temporary, "wx", 0o600);
      let installed = false;
      try {
        try { writeFileSync(fd, revision); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temporary, this.path);
        installed = true;
        if (process.platform !== "win32") {
          const directory = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY);
          try { fsyncSync(directory); } finally { closeSync(directory); }
        }
      } finally { if (!installed) unlinkSync(temporary); }
    });
    save.immediate();
    return this.#cached = { revision, policy: normalized };
  }
}
