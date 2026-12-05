// Runs before `npm publish`. In the repository the proxy depends on the jdogo package beside it ("file:.."),
// so CI tests the proxy against the current jdogo code. A published package must depend on a released
// jdogo instead: the release job sets it (npm pkg set dependencies.jdogo=^<version>) before publishing.
const dep = require("../package.json").dependencies.jdogo;
if (!/^[\^~]?\d+\.\d+\.\d+$/.test(dep)) {
  console.error(`@jdogo/mcp-proxy depends on jdogo "${dep}". Set it to a released version before publishing, ` +
    `for example: npm pkg set dependencies.jdogo=^${require("../../package.json").version.replace(/-.*/, "")}`);
  process.exit(1);
}
