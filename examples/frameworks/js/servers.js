// The two MCP servers of the JS examples, each through the JDogo MCP proxy:
//   orders  the demo server (../shared/demo_server.js) wrapped by the proxy: its JSON tables reach the model as JDogo
//   lens    the proxy's lens server over ../shared/data (invoices.csv, payments.csv)
// JDOGO_PROXY is the proxy command: the published package by default; the tests set it to this repository's build.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SHARED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "shared");
export const DATA = path.join(SHARED, "data");
export const PROXY = (process.env.JDOGO_PROXY ?? "npx -y @jdogo/mcp-proxy").split(" ").filter(Boolean);

/** command and args for each server, as a stdio MCP client takes them. */
export function servers() {
  return {
    orders: { command: PROXY[0], args: [...PROXY.slice(1), "--", "node", path.join(SHARED, "demo_server.js")] },
    lens: { command: PROXY[0], args: [...PROXY.slice(1), "lens", "--root", DATA] },
  };
}
