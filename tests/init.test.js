// Tests for `jdogo-mcp-proxy init` / `unwrap` config installer (JSON + Codex TOML)
// and hardened ContextStore atomic disk persistence + disk quota eviction.
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { applyInit, runInitCli, transformCodexToml, transformJsonConfig, readCodexServers, defaultPkgSpec } = require("../dist/init");
const { ContextStore } = require("../dist/context");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-init-test-"));
try {
  // 1. JSON config (Claude Desktop / Cursor): wrap, idempotency, dry-run, backup, unwrap
  const jsonFile = path.join(tmpDir, "claude_desktop_config.json");
  const initialJson = {
    mcpServers: {
      postgres: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", "postgres://localhost/db"] },
      remote_api: { url: "https://mcp.example.com/sse" },
    },
  };
  fs.writeFileSync(jsonFile, JSON.stringify(initialJson, null, 2) + "\n", "utf8");

  // Dry-run does not write
  const dry = applyInit({
    action: "init", file: jsonFile, adaptive: true, report: true, pkgSpec: "@jdogo/mcp-proxy@next", dryRun: true,
  });
  assert.deepStrictEqual(dry.changed, ["postgres"]);
  assert.strictEqual(dry.backup, undefined);
  assert.strictEqual(JSON.parse(fs.readFileSync(jsonFile, "utf8")).mcpServers.postgres.args[1], "@modelcontextprotocol/server-postgres");

  // Real wrap creates backup and wraps stdio server while skipping URL-only server
  const wrapped = applyInit({
    action: "init", file: jsonFile, adaptive: true, report: true, pkgSpec: "@jdogo/mcp-proxy@next", dryRun: false,
  });
  assert.deepStrictEqual(wrapped.changed, ["postgres"]);
  assert.ok(wrapped.backup && fs.existsSync(wrapped.backup), "backup file must be created");
  const afterWrap = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  assert.strictEqual(afterWrap.mcpServers.postgres.command, "npx");
  assert.deepStrictEqual(afterWrap.mcpServers.postgres.args, [
    "-y", "@jdogo/mcp-proxy@next", "--adaptive", "--report", "--",
    "npx", "-y", "@modelcontextprotocol/server-postgres", "postgres://localhost/db",
  ]);
  assert.deepStrictEqual(afterWrap.mcpServers.remote_api, { url: "https://mcp.example.com/sse" });

  // Second wrap is 100% idempotent (never double-wraps!)
  const second = applyInit({
    action: "init", file: jsonFile, adaptive: true, report: true, pkgSpec: "@jdogo/mcp-proxy@next", dryRun: false,
  });
  assert.deepStrictEqual(second.changed, []);
  assert.ok(second.skipped.some((s) => s.includes("already wrapped")));

  // Unwrap restores original command + args cleanly
  const restored = applyInit({
    action: "unwrap", file: jsonFile, adaptive: true, report: false, pkgSpec: "@jdogo/mcp-proxy@next", dryRun: false,
  });
  assert.deepStrictEqual(restored.changed, ["postgres"]);
  const afterUnwrap = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  assert.deepStrictEqual(afterUnwrap.mcpServers.postgres, initialJson.mcpServers.postgres);

  // 2. Codex TOML config: wrap + preserve comments/subtables + idempotency + unwrap
  const tomlFile = path.join(tmpDir, "config.toml");
  const initialToml = [
    "# Codex config",
    'model = "o3"',
    "",
    "[mcp_servers.orders]",
    'command = "node"',
    'args = ["server.js", "--readonly"]',
    "",
    "[mcp_servers.orders.env]",
    'DB = "prod"',
    "",
  ].join("\n");
  fs.writeFileSync(tomlFile, initialToml, "utf8");

  let stdout = "";
  const rc1 = runInitCli("init", ["--file", tomlFile, "--pkg", "@jdogo/mcp-proxy@next"], (s) => { stdout += s; });
  assert.strictEqual(rc1, 0);
  assert.ok(stdout.includes("Wrapped 1 server(s)"));
  const wrappedToml = fs.readFileSync(tomlFile, "utf8");
  assert.ok(wrappedToml.includes("# Codex config"));
  assert.ok(wrappedToml.includes("[mcp_servers.orders.env]"));
  assert.ok(wrappedToml.includes('command = "npx"'));
  assert.ok(wrappedToml.includes('"@jdogo/mcp-proxy@next", "--adaptive", "--", "node", "server.js", "--readonly"'));

  const rc2 = runInitCli("unwrap", ["--file", tomlFile], () => {});
  assert.strictEqual(rc2, 0);
  const unwrappedToml = fs.readFileSync(tomlFile, "utf8");
  assert.ok(unwrappedToml.includes('command = "node"'));
  assert.ok(unwrappedToml.includes('args = ["server.js", "--readonly"]'));

  // 3. Hardened ContextStore: atomic writes (no .tmp leftovers), stale .tmp cleanup, and maxDiskBytes quota eviction
  const ctxDir = path.join(tmpDir, "ctx");
  fs.mkdirSync(ctxDir, { recursive: true });
  fs.writeFileSync(path.join(ctxDir, "stale.tmp"), "partial", "utf8");
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(path.join(ctxDir, "stale.tmp"), old, old); // left over from a crash an hour ago

  const store = new ContextStore({ persistDir: ctxDir, maxDiskBytes: 3000 });
  assert.strictEqual(fs.existsSync(path.join(ctxDir, "stale.tmp")), false, "startup must prune stale .tmp files");

  const bigRow = (i) => ({ id: i, payload: "x".repeat(400) });
  for (let batch = 0; batch < 5; batch++) {
    const rows = [bigRow(batch * 2), bigRow(batch * 2 + 1)];
    store.put("tool", `args_${batch}`, rows, rows, undefined, JSON.stringify(rows), 200);
  }
  const files = fs.readdirSync(ctxDir);
  assert.ok(!files.some((f) => f.endsWith(".tmp")), "atomic rename must leave zero .tmp files");
  const totalDisk = files.reduce((acc, f) => acc + fs.statSync(path.join(ctxDir, f)).size, 0);
  assert.ok(totalDisk <= 3000, `disk usage (${totalDisk}) must stay within maxDiskBytes (3000)`);

  // 4. Codex TOML edge cases found in review: never write a file that is not valid TOML, never lose arguments
  const o = (x = {}) => ({ action: "init", adaptive: true, report: false, pkgSpec: "@jdogo/mcp-proxy@^4.0.0", dryRun: false, ...x });
  const serverOf = (text, name) => readCodexServers(text).servers.find((s) => s.name === name);
  const argsOf = (text, name) => serverOf(text, name).args.value;
  const keyCount = (text, key) => text.split(/\r?\n/).filter((l) => new RegExp(`^\\s*${key}\\s*=`).test(l)).length;

  // 4a. multi-line args with comments and a trailing comma
  {
    const src = '[mcp_servers.fs]\ncommand = "npx" # runs the server\nargs = [\n  "-y", # yes\n  "@modelcontextprotocol/server-filesystem",\n  "/home/me",\n]\n\n[mcp_servers.fs.env]\nX = "1"\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, ["fs"]);
    assert.strictEqual(keyCount(r.text, "args"), 1, "exactly one args key");
    assert.deepStrictEqual(argsOf(r.text, "fs"), ["-y", "@jdogo/mcp-proxy@^4.0.0", "--adaptive", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/home/me"]);
    assert.ok(r.text.includes('command = "npx" # runs the server'), "comment on the command line kept");
    assert.ok(r.text.includes('[mcp_servers.fs.env]\nX = "1"'), "subtable kept");
    const back = transformCodexToml(r.text, o({ action: "unwrap" }));
    assert.deepStrictEqual(argsOf(back.text, "fs"), ["-y", "@modelcontextprotocol/server-filesystem", "/home/me"]);
  }
  // 4a2. Codex: init makes the server required (Codex waits for it), unwrap removes exactly that line
  {
    const { REQUIRED_LINE } = require("../dist/init");
    const src = '# mine\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "srv"]\n\n[mcp_servers.fs.env]\nX = "1"\n\n[mcp_servers.noargs]\ncommand = "srv2"\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, ["fs", "noargs"]);
    assert.strictEqual(r.text.split(REQUIRED_LINE).length - 1, 2, "one required line per wrapped server");
    assert.ok(serverOf(r.text, "fs").required.ours && serverOf(r.text, "noargs").required.ours);
    const back = transformCodexToml(r.text, o({ action: "unwrap" })).text;
    assert.ok(!back.includes("required"), "both required lines removed");
    // byte for byte, apart from the `args = []` unwrap has always left on a server that had no args
    assert.strictEqual(back, src.replace('command = "srv2"\n', 'command = "srv2"\nargs = []\n'));
    // a table that already sets required keeps its own value, on init and on unwrap
    const own = '[mcp_servers.fs]\ncommand = "npx"\nrequired = false\nargs = ["srv"]\n';
    const w = transformCodexToml(own, o());
    assert.ok(!w.text.includes(REQUIRED_LINE) && w.text.includes("required = false"));
    assert.strictEqual(transformCodexToml(w.text, o({ action: "unwrap" })).text, own);
    // CRLF files keep CRLF
    const crlf = transformCodexToml(src.replace(/\n/g, "\r\n"), o()).text;
    assert.ok(crlf.includes('"srv"]\r\n' + REQUIRED_LINE + "\r\n"));
  }
  // 4b. '#' inside strings, in command and args
  {
    const src = '[mcp_servers.gh]\ncommand = "/opt/c#tools/srv"\nargs = ["--tag=#prod", \'lit#eral\'] # note\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, ["gh"]);
    assert.strictEqual(keyCount(r.text, "args"), 1);
    assert.deepStrictEqual(argsOf(r.text, "gh").slice(4), ["/opt/c#tools/srv", "--tag=#prod", "lit#eral"]);
    assert.ok(r.text.endsWith("] # note\n" + require("../dist/init").REQUIRED_LINE + "\n"));
  }
  // 4c. quoted table names, including one with a dot
  {
    const src = '[mcp_servers."my.server"]\ncommand = "srv"\n\n[mcp_servers."my-server"]\ncommand = "srv2"\nargs = ["a"]\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, ["my.server", "my-server"]);
    assert.deepStrictEqual(argsOf(r.text, "my.server").slice(-1), ["srv"]);
    assert.deepStrictEqual(argsOf(r.text, "my-server").slice(-2), ["srv2", "a"]);
  }
  // 4d. Windows paths and escapes keep their exact values (literal strings, \\, \e, \u)
  {
    const src = "[mcp_servers.w]\ncommand = 'C:\\Program Files\\nodejs\\node.exe'\nargs = [\"C:\\\\srv\\\\index.js\", \"\\e[0m\", \"caf\\u00e9\"]\n";
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(argsOf(r.text, "w").slice(4), ["C:\\Program Files\\nodejs\\node.exe", "C:\\srv\\index.js", "\x1b[0m", "café"]);
  }
  // 4e. a --pkg that does not name @jdogo/mcp-proxy is still recognised on a second run
  {
    const pkg = "github:jdogo-dev/jdogo-js#main";
    const first = transformCodexToml('[mcp_servers.p]\ncommand = "srv"\n', o({ pkgSpec: pkg }));
    const second = transformCodexToml(first.text, o({ pkgSpec: pkg }));
    assert.deepStrictEqual(second.changed, []);
    assert.strictEqual(second.text, first.text);
    assert.strictEqual(keyCount(first.text, "args"), 1);
    const back = transformCodexToml(first.text, o({ action: "unwrap", pkgSpec: pkg }));
    assert.deepStrictEqual(back.changed, ["p"]);
    assert.strictEqual(serverOf(back.text, "p").command.value, "srv");
  }
  // 4f. CRLF files stay CRLF
  {
    const r = transformCodexToml('a = 1\r\n[mcp_servers.c]\r\ncommand = "srv"\r\n', o());
    assert.ok(!/[^\r]\n/.test(r.text), "every line break is CRLF");
    assert.deepStrictEqual(argsOf(r.text, "c").slice(-1), ["srv"]);
  }
  // 4g. what cannot be read exactly is skipped with a reason and left untouched
  {
    const src = '[mcp_servers]\nfs = { command = "srv", args = ["a"] }\n\n[mcp_servers.ml]\ncommand = """srv"""\n\n[mcp_servers.num]\ncommand = "srv"\nargs = ["a", 1]\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, []);
    assert.strictEqual(r.text, src);
    assert.ok(r.skipped.some((s) => s.startsWith("fs (inline table")));
    assert.ok(r.skipped.some((s) => s.startsWith("ml (command is not a single-line string")));
    assert.ok(r.skipped.some((s) => s.startsWith("num (args is not an array of strings")));
  }
  // 4h. a key's multi-line value elsewhere in the table is not mistaken for keys
  {
    const src = '[mcp_servers.t]\ncommand = "srv"\nenabled_tools = [\n  "a",\n]\nnotes = """\nargs = ["fake"]\n"""\n';
    const r = transformCodexToml(src, o());
    assert.deepStrictEqual(r.changed, ["t"]);
    assert.ok(r.text.includes('notes = """\nargs = ["fake"]\n"""'), "text inside a multi-line string untouched");
    assert.deepStrictEqual(argsOf(r.text, "t").slice(-1), ["srv"]);
  }

  // 5. JSON: non-string args are reported, not silently dropped
  {
    const r = transformJsonConfig(JSON.stringify({ mcpServers: { n: { command: "srv", args: ["--port", 8080] } } }), o());
    assert.deepStrictEqual(r.changed, []);
    assert.ok(r.skipped[0].startsWith("n (args is not an array of strings"));
  }

  // 6. the default package is this version and up, never the bare `latest` tag (3.2.0 rejects --adaptive)
  {
    const spec = defaultPkgSpec();
    const version = require("../package.json").version;
    assert.strictEqual(spec, `@jdogo/mcp-proxy@^${version}`);
  }

  // 7. writes go through symlinks, keep the file mode, and leave no temp files
  {
    const real = path.join(tmpDir, "real.json");
    const link = path.join(tmpDir, "link.json");
    fs.writeFileSync(real, JSON.stringify({ mcpServers: { a: { command: "srv" } } }));
    fs.chmodSync(real, 0o600);
    fs.symlinkSync(real, link);
    const r = applyInit(o({ file: link }));
    assert.ok(fs.lstatSync(link).isSymbolicLink(), "symlink kept");
    assert.strictEqual(fs.statSync(real).mode & 0o777, 0o600, "mode kept");
    assert.strictEqual(fs.statSync(r.backup).mode & 0o777, 0o600, "backup as private as the original");
    assert.strictEqual(JSON.parse(fs.readFileSync(real, "utf8")).mcpServers.a.command, "npx");
    assert.ok(!fs.readdirSync(tmpDir).some((f) => f.endsWith(".tmp")));
  }

  // 8. ContextStore on disk: shared folders, privacy, quota, and reloading after a restart
  {
    const dir = path.join(tmpDir, "ctx-shared");
    const rows = (n, pad = 10) => Array.from({ length: n }, (_, i) => ({ id: "r" + i, v: i, pad: "x".repeat(pad) }));
    const put = (s, tool, r) => s.put(tool, "k_" + tool, r, r, undefined, JSON.stringify(r), 1000).entry;
    const a = new ContextStore({ persistDir: dir, sessionId: "sess_a" });
    // another proxy's in-flight temp file survives our writes
    const foreign = path.join(dir, "ctx_0123456789abcdef.json.99999.deadbeef.tmp");
    fs.writeFileSync(foreign, "in-flight");
    put(a, "t1", rows(30));
    assert.ok(fs.existsSync(foreign), "a fresh temp file of another process is not deleted");
    // private permissions
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    const f = fs.readdirSync(dir).find((n) => n.endsWith(".json"));
    assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
    // the file just written is never evicted by the quota; an entry larger than the quota stays in memory only
    const qdir = path.join(tmpDir, "ctx-quota");
    const q = new ContextStore({ persistDir: qdir, sessionId: "sess_q", maxDiskBytes: 6000 });
    const e1 = put(q, "small1", rows(25));
    const e2 = put(q, "small2", rows(25));
    assert.ok(fs.existsSync(path.join(qdir, e2.handle + ".json")), "newest file kept");
    const big = put(q, "big", rows(200, 100));
    assert.ok(!fs.existsSync(path.join(qdir, big.handle + ".json")), "oversized entry not written");
    assert.ok(fs.existsSync(path.join(qdir, e2.handle + ".json")), "oversized entry does not wipe the folder");
    assert.ok(q.get(big.handle), "oversized entry still usable in memory");
    void e1;
    // reload after a restart with the same session id; a different session cannot read it
    const rdir = path.join(tmpDir, "ctx-restart");
    const before = new ContextStore({ persistDir: rdir, sessionId: "codex-orders" });
    const h = put(before, "t", rows(30)).handle;
    assert.ok(new ContextStore({ persistDir: rdir, sessionId: "codex-orders" }).get(h), "same session id reloads the handle");
    assert.strictEqual(new ContextStore({ persistDir: rdir, sessionId: "other" }).get(h), undefined, "other sessions cannot");
    assert.strictEqual(new ContextStore({ persistDir: rdir }).get(h), undefined, "a random session cannot");
  }

  console.log("✓ init/unwrap CLI (JSON + Codex TOML) & atomic disk-quota ContextStore tests all passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
