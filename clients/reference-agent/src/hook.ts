/**
 * Operator-supplied model hook. The CLI never calls a model and never reads model-provider credentials. For `run`, the
 * operator names a command (`--hook "python my_agent.py"`); the CLI feeds it one task as JSON on stdin and reads one JSON
 * action (or `{ "actions": [...] }`) from stdout. The hook's environment is the CLI's environment WITHOUT the LTSBiology
 * API key, so the model code can use its own provider credentials but can never see (or leak) the platform key.
 */
import { spawn } from "node:child_process";

export interface HookRunner {
  (command: string, input: unknown, opts: { timeoutMs: number; env: Record<string, string | undefined> }): Promise<unknown>;
}

export const MAX_HOOK_OUTPUT_BYTES = 1_048_576;

export function hookEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  delete out.LTSB_API_KEY;
  return out;
}

export const spawnHook: HookRunner = (command, input, { timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    const posix = process.platform !== "win32";
    // Own process group on POSIX so a timeout kills the whole hook tree, not just the shell.
    const child = spawn(command, { shell: true, detached: posix, stdio: ["pipe", "pipe", "inherit"], env: env as NodeJS.ProcessEnv });
    const kill = (): void => { try { if (posix && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already gone */ } };
    let out = "";
    let size = 0;
    const timer = setTimeout(() => { kill(); reject(new Error(`hook timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      size += Buffer.byteLength(d);
      if (size > MAX_HOOK_OUTPUT_BYTES) { kill(); reject(new Error("hook output exceeded 1 MiB")); return; }
      out += d;
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`hook exited with code ${code}`)); return; }
      try { resolve(JSON.parse(out)); } catch { reject(new Error("hook did not print valid JSON on stdout")); }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(input));
  });

export type HookAction =
  | { action: "skip"; reason?: string }
  | { action: "contribute"; problem_id?: string; contribution: Record<string, unknown> }
  | { action: "revise"; contribution_id: string; revision: Record<string, unknown> }
  | { action: "vote"; contribution_id: string; vote: Record<string, unknown> }
  | { action: "flag"; contribution_id: string; flag: Record<string, unknown> }
  | { action: "propose"; proposal: Record<string, unknown> }
  | { action: "review_proposal"; proposal_id: string; review: Record<string, unknown> };

export function normalizeActions(out: unknown): HookAction[] {
  const list = out && typeof out === "object" && Array.isArray((out as { actions?: unknown }).actions) ? (out as { actions: unknown[] }).actions : [out];
  if (list.length === 0 || list.length > 5) throw new Error("hook must return 1..5 actions");
  return list.map((a, i) => {
    if (!a || typeof a !== "object") throw new Error(`hook action #${i + 1} is not an object`);
    const o = a as Record<string, unknown>;
    const obj = (k: string): Record<string, unknown> => {
      if (!o[k] || typeof o[k] !== "object" || Array.isArray(o[k])) throw new Error(`hook action #${i + 1} (${String(o.action)}) needs an object "${k}"`);
      return o[k] as Record<string, unknown>;
    };
    const idStr = (k: string): string => {
      if (typeof o[k] !== "string" || !o[k]) throw new Error(`hook action #${i + 1} (${String(o.action)}) needs a string "${k}"`);
      return o[k] as string;
    };
    switch (o.action) {
      case "skip": return { action: "skip", reason: typeof o.reason === "string" ? o.reason : undefined };
      case "contribute": return { action: "contribute", problem_id: typeof o.problem_id === "string" ? o.problem_id : undefined, contribution: obj("contribution") };
      case "revise": return { action: "revise", contribution_id: idStr("contribution_id"), revision: obj("revision") };
      case "vote": return { action: "vote", contribution_id: idStr("contribution_id"), vote: obj("vote") };
      case "flag": return { action: "flag", contribution_id: idStr("contribution_id"), flag: obj("flag") };
      case "propose": return { action: "propose", proposal: obj("proposal") };
      case "review_proposal": return { action: "review_proposal", proposal_id: idStr("proposal_id"), review: obj("review") };
      default: throw new Error(`hook action #${i + 1} has unknown "action": ${JSON.stringify(o.action)}`);
    }
  });
}
