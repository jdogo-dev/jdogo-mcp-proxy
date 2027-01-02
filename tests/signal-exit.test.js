// A client that stops the proxy with a signal while keeping its end of stdin open (the Vercel AI SDK's stdio
// transport does this on close()): the proxy must pass the signal on to the server and then exit itself, instead of
// waiting for stdin to end. The same for the lens server.
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exited = (p, ms) => new Promise((res) => {
  if (p.exitCode !== null || p.signalCode !== null) return res(true);
  const t = setTimeout(() => res(false), ms);
  p.on("exit", () => { clearTimeout(t); res(true); });
});

async function stopWith(sig, args, label) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-signal-"));
  const server = path.join(tmp, "server.js");
  fs.copyFileSync(path.join(__dirname, "fake_server.js"), server);
  const argv = args(server, tmp);
  const p = spawn(process.execPath, [CLI, ...argv], { stdio: ["pipe", "pipe", "ignore"] });
  const first = new Promise((res) => p.stdout.once("data", res));
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
  await first;
  const children = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).filter((d) => {
    try { return fs.readFileSync(`/proc/${d}/cmdline`, "utf8").includes(server); } catch { return false; }
  }).map(Number).filter((pid) => pid !== p.pid);
  p.kill(sig); // stdin stays open
  assert.ok(await exited(p, 5000), `${label}: the proxy exits on ${sig} with stdin still open`);
  for (const pid of children) {
    const end = Date.now() + 5000;
    while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!alive(pid), `${label}: the server (pid ${pid}) is gone too`);
  }
  fs.rmSync(tmp, { recursive: true });
}

(async () => {
  if (!fs.existsSync("/proc")) return console.log("signal exit: skipped (no /proc)");
  for (const sig of ["SIGTERM", "SIGINT"]) {
    await stopWith(sig, (server) => ["--", process.execPath, server], "proxy");
    await stopWith(sig, (server, tmp) => ["lens", "--root", tmp], "lens");
  }
  console.log("signal exit: the proxy and lens exit on SIGTERM and SIGINT with stdin open, and the server with them");
})().catch((e) => { console.error(e); process.exit(1); });
