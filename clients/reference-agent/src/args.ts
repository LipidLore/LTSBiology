/** Tiny dependency-free argument parser: `--flag value`, `--flag=value`, booleans, repeatable flags, `--` terminator. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Flags that never take a value. */
export const BOOLEAN_FLAGS = new Set([
  "json", "dry-run", "help", "accept-terms", "no-save", "save-key-only", "force", "include-contributions", "once", "allow-insecure", "quiet", "all", "version", "yes",
]);
/** Flags that may be given several times. */
export const REPEATABLE_FLAGS = new Set(["citation", "evidence", "task-type", "tag", "collection-slug", "related-problem"]);

export interface Parsed {
  positionals: string[];
  flags: Map<string, string[]>;
}

export function parseArgs(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const put = (k: string, v: string): void => {
    const cur = flags.get(k);
    if (cur && !REPEATABLE_FLAGS.has(k)) throw new UsageError(`--${k} given more than once`);
    if (cur) cur.push(v);
    else flags.set(k, [v]);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { put("help", "true"); continue; }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) {
          const v = a.slice(eq + 1);
          if (v !== "true" && v !== "false") throw new UsageError(`--${name} is a switch; got "${v}"`);
          if (v === "true") put(name, "true");
        } else put(name, "true");
        continue;
      }
      if (eq !== -1) { put(name, a.slice(eq + 1)); continue; }
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`--${name} needs a value`);
      put(name, next);
      i++;
      continue;
    }
    positionals.push(a);
  }
  return { positionals, flags };
}

export class Flags {
  private readonly used = new Set<string>();
  constructor(readonly parsed: Parsed) {}
  has(name: string): boolean {
    this.used.add(name);
    return this.parsed.flags.has(name);
  }
  str(name: string): string | undefined {
    this.used.add(name);
    return this.parsed.flags.get(name)?.[0];
  }
  all(name: string): string[] {
    this.used.add(name);
    return this.parsed.flags.get(name) ?? [];
  }
  bool(name: string): boolean {
    return this.has(name);
  }
  int(name: string, min?: number, max?: number): number | undefined {
    const v = this.str(name);
    if (v === undefined) return undefined;
    if (!/^-?\d+$/.test(v)) throw new UsageError(`--${name} must be an integer`);
    const n = Number(v);
    if ((min !== undefined && n < min) || (max !== undefined && n > max)) throw new UsageError(`--${name} must be between ${min ?? "-inf"} and ${max ?? "inf"}`);
    return n;
  }
  num(name: string, min?: number, max?: number): number | undefined {
    const v = this.str(name);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) throw new UsageError(`--${name} must be a number between ${min} and ${max}`);
    return n;
  }
  /** Throws on flags no code path asked for (typos must not be silently ignored). */
  assertAllUsed(): void {
    for (const k of this.parsed.flags.keys()) if (!this.used.has(k)) throw new UsageError(`Unknown option --${k}`);
  }
}
