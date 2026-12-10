// Registered via `node --import` for tests: resolves OMP host subpath imports
// (`@oh-my-pi/pi-coding-agent/<path>`, `@oh-my-pi/pi-utils/<path>`) to a local stub; OMP maps them itself at runtime.
import { register } from "node:module";

const stub = new URL("./fixtures/host-stub.mjs", import.meta.url).href;
const source = `export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@oh-my-pi/pi-coding-agent/") || specifier.startsWith("@oh-my-pi/pi-utils/")) return { url: ${JSON.stringify(stub)}, shortCircuit: true };
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(source)}`);
