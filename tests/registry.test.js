// server.json is the entry for the official MCP registry. The registry checks that the npm package's mcpName equals the
// entry's name, so both files must agree, and the entry must name the version being released.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const server = JSON.parse(fs.readFileSync(path.join(root, "server.json"), "utf8"));
assert.strictEqual(pkg.mcpName, server.name, "package.json mcpName must equal server.json name");
assert.strictEqual(server.version, pkg.version, "server.json version");
assert.strictEqual(server.packages[0].identifier, pkg.name);
assert.strictEqual(server.packages[0].version, pkg.version, "server.json packages[0].version");
assert.ok(server.description.length <= 100, "the registry allows 100 characters");
const vendored = path.join(root, "dist", "vendor", "js-tiktoken", "LICENSE");
if (fs.existsSync(vendored)) assert.match(fs.readFileSync(vendored, "utf8"), /Copyright \(c\) 2022 OpenAI, Shantanu Jain/);
console.log("registry: ok");
