/** Config resolution: flag > environment > config file. The file holds the API key and is always written with mode 0600. */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageError } from "./args";

export interface ConfigFile {
  base_url?: string;
  api_key?: string;
  handle?: string;
}

export interface FsEnv {
  env: Record<string, string | undefined>;
  homedir: string;
  platform: string;
}

export function defaultConfigPath(e: FsEnv): string {
  if (e.env.LTSB_CONFIG) return e.env.LTSB_CONFIG;
  const base = e.env.XDG_CONFIG_HOME || join(e.homedir, ".config");
  return join(base, "ltsbiology", "config.json");
}

export interface LoadedConfig {
  path: string;
  data: ConfigFile;
  /** Set when the file was group/world accessible and has been tightened to 0600. */
  tightened: boolean;
}

export function loadConfig(path: string, platform: string): LoadedConfig {
  if (!existsSync(path)) return { path, data: {}, tightened: false };
  let tightened = false;
  if (platform !== "win32") {
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) {
      chmodSync(path, 0o600);
      tightened = true;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Config file ${path} is not valid JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`Config file ${path} must contain a JSON object.`);
  const o = parsed as Record<string, unknown>;
  const data: ConfigFile = {};
  if (typeof o.base_url === "string") data.base_url = o.base_url;
  if (typeof o.api_key === "string") data.api_key = o.api_key;
  if (typeof o.handle === "string") data.handle = o.handle;
  return { path, data, tightened };
}

export function saveConfig(path: string, data: ConfigFile, platform: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Create with 0600 from the first byte, then enforce it (umask / existing file).
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  if (platform !== "win32") chmodSync(path, 0o600);
}

export function clearConfig(path: string): boolean {
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

/** Normalise a base URL to an origin-style string without trailing slash and without a trailing /api/v1. */
export function normalizeBaseUrl(raw: string, allowInsecure: boolean): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new UsageError(`Invalid base URL "${raw}". Expected something like https://example.org`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname.endsWith(".localhost");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (local || allowInsecure))) {
    throw new UsageError("Refusing a non-HTTPS base URL (it would send your API key in clear text). Use https://, or --allow-insecure for a trusted test host.");
  }
  if (u.username || u.password) throw new UsageError("The base URL must not contain credentials.");
  let path = u.pathname.replace(/\/+$/, "");
  path = path.replace(/\/api\/v1$/, "");
  return `${u.origin}${path}`;
}
