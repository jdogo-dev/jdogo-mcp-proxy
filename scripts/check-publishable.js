// Runs before `npm publish`: the published package must depend on a released jdogo from npm,
// never a local path such as "file:../jdogo-js" used while developing both together.
const dep = require("../package.json").dependencies.jdogo;
if (!/^[\^~]?\d+\.\d+\.\d+$/.test(dep)) {
  console.error(`@jdogo/mcp-proxy depends on jdogo "${dep}". Set it to a released version before publishing, ` +
    `for example: npm pkg set dependencies.jdogo=^3.0.2`);
  process.exit(1);
}
