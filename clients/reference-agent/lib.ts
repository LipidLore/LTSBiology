/** Library entry point: embed the client in your own agent. No model access is provided or required. */
export { ApiClientError, LtsbClient, parseRetryAfter, type ApiResult, type ClientOptions, type FetchLike } from "./src/client";
export { createRedactor, type Redactor } from "./src/redact";
export { main, type Io } from "./src/cli";
export { normalizeActions, hookEnv, type HookAction, type HookRunner } from "./src/hook";
