// A client that reads slowly must not make the proxy buffer the server's output in memory: the proxy stops
// reading the server until the client catches up. Linux only (reads the proxy's memory from /proc).
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

if (process.platform !== "linux") { console.log("- backpressure test skipped (Linux only)"); process.exit(0); }

// A server that writes 300 MB of messages as fast as it can (each line passes through unchanged)
const serverJs = `
const line = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "x".repeat(100000) } }) + "\\n";
let n = 0;
function pump() { while (n < 3000) { n++; if (!process.stdout.write(line)) { process.stdout.once("drain", pump); return; } } }
pump();`;
const proxy = spawn("node", [path.join(__dirname, "..", "dist", "cli.js"), "--", "node", "-e", serverJs], { stdio: ["pipe", "pipe", "inherit"] });
proxy.stdout.pause(); // the slow client: read nothing for a while

const rss = () => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${proxy.pid}/status`, "utf8"))[1]) * 1024;
setTimeout(() => {
  const held = rss();
  let got = 0;
  proxy.stdout.on("data", (b) => { got += b.length; });
  proxy.stdout.resume();
  proxy.on("close", () => {
    assert.ok(held < 150 * 1024 * 1024, `proxy held ${Math.round(held / 1048576)} MB while the client was not reading`);
    assert.ok(got >= 3000 * 100000, `client got ${got} bytes`);
    console.log(`✓ Backpressure: ${Math.round(held / 1048576)} MB held while the client paused; all ${Math.round(got / 1048576)} MB delivered after`);
  });
  proxy.stdin.end();
}, 2000);
