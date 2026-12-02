// Test-only Node loader hook (A12): page modules import a CSS file that only the bundler understands. Under tsx the
// import is replaced by an empty module so the real server components can be rendered in unit tests.
import { register } from "node:module";
register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function load(url, context, next) {
  if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
  return next(url, context);
}`),
  import.meta.url,
);
