// 4.4: refresh options outside the proxy itself: `init` writes them for one server, `doctor` checks them, and lens
// refuses them (file handles are not refreshed in this release).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runInitCli, wrapCommand, refreshOptionsError } = require("../dist/init");
const { checkRefreshOptions } = require("../dist/doctor");
const { Lens, parseLensArgs } = require("../dist/lens");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-refresh-config-"));
let checks = 0;
const check = (name, fn) => { try { fn(); checks++; } catch (e) { console.error(`FAILED: ${name}`); throw e; } };

function config() {
  const f = path.join(tmp, `claude-${checks}.json`);
  fs.writeFileSync(f, JSON.stringify({ mcpServers: {
    k8s: { command: "npx", args: ["-y", "mcp-server-kubernetes"] },
    files: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
  } }, null, 2));
  return f;
}
const run = (args) => { let out = "", err = ""; const rc = runInitCli("init", args, (s) => { out += s; }, (s) => { err += s; }); return { rc, out, err }; };

check("init writes refresh options into the one named server only", () => {
  const f = config();
  const r = run(["--file", f, "--server", "k8s", "--pkg", "@jdogo/mcp-proxy@^4.4.0",
    "--refresh-tools", "pods_list,events_list", "--refresh-read-only", "pods_list,events_list", "--refresh-policy", "pods_list=max_age:30", "--refresh-rate-limit", "4"]);
  assert.strictEqual(r.rc, 0, r.err);
  const cfg = JSON.parse(fs.readFileSync(f, "utf8")).mcpServers;
  const a = cfg.k8s.args;
  const sep = a.indexOf("--");
  const proxyPart = a.slice(0, sep).join(" ");
  assert.ok(proxyPart.includes("--adaptive --refresh-tools pods_list,events_list --refresh-read-only pods_list,events_list --refresh-policy pods_list=max_age:30 --refresh-rate-limit 4"), proxyPart);
  assert.deepStrictEqual(a.slice(sep + 1), ["npx", "-y", "mcp-server-kubernetes"]);
  assert.strictEqual(cfg.files.command, "npx");
  assert.ok(!cfg.files.args.join(" ").includes("jdogo"), "the other server is untouched");
});

check("init refuses refresh options it cannot apply safely", () => {
  const cases = [
    [["--refresh-tools", "a"], /exactly one server/],
    [["--server", "k8s,files", "--refresh-tools", "a"], /exactly one server/],
    [["--server", "k8s", "--no-adaptive", "--refresh-tools", "a"], /adaptive/],
    [["--server", "k8s", "--refresh-policy", "a=max_age:5"], /need --refresh-tools/],
    [["--server", "k8s", "--refresh-tools", "a", "--refresh-read-only", "a", "--refresh-policy", "b=max_age:5"], /not in --refresh-tools/],
    [["--server", "k8s", "--refresh-tools", "a", "--refresh-read-only", "b"], /not in --refresh-tools/],
    [["--server", "k8s", "--refresh-tools", "a"], /confirm that a only read data/],
    [["--server", "k8s", "--refresh-tools", "a,b", "--refresh-read-only", "a"], /confirm that b only read data/],
    [["--server", "k8s", "--refresh-tools", "a", "--refresh-read-only", "a", "--refresh-policy", "a=5"], /tool=max_age:SECONDS/],
    [["--server", "k8s", "--refresh-tools", "a", "--refresh-read-only", "a", "--refresh-rate-limit", "0"], /1 to 1000/],
  ];
  for (const [args, re] of cases) {
    const f = config();
    const before = fs.readFileSync(f, "utf8");
    const r = run(["--file", f, ...args]);
    assert.strictEqual(r.rc, 1, args.join(" "));
    assert.ok(re.test(r.err), `${args.join(" ")}: ${r.err}`);
    assert.strictEqual(fs.readFileSync(f, "utf8"), before, "nothing written");
  }
});

check("wrapCommand without refresh options is unchanged", () => {
  const w = wrapCommand("uvx", ["mcp-server-sqlite"], { adaptive: true, report: false, pkgSpec: "@jdogo/mcp-proxy@^4.4.0" });
  assert.deepStrictEqual(w.args, ["-y", "@jdogo/mcp-proxy@^4.4.0", "--adaptive", "--", "uvx", "mcp-server-sqlite"]);
  assert.strictEqual(refreshOptionsError(new Map([["--refresh-tools", "a"], ["--refresh-read-only", "a"]]), { servers: new Set(["x"]), adaptive: true }), undefined);
});

check("doctor: clock file, missing --adaptive, policy outside the list, unconfirmed tools, lens, and a plain summary", () => {
  const f = (proxyArgs, lens = false) => checkRefreshOptions({ name: "k8s", proxyArgs, lens });
  assert.ok(f(["--adaptive", "--clock-file", "/tmp/c"]).some((x) => x.level === "warn" && /tests and benchmarks/.test(x.message)));
  assert.ok(f(["--refresh-tools", "a", "--refresh-read-only", "a"]).some((x) => x.level === "warn" && /without --adaptive/.test(x.message)));
  assert.ok(f(["--adaptive", "--refresh-tools", "a", "--refresh-read-only", "a", "--refresh-policy", "b=max_age:3"]).some((x) => x.level === "error" && /names b/.test(x.message)));
  const unconfirmed = f(["--adaptive", "--refresh-tools", "a,b", "--refresh-read-only", "b"]);
  assert.ok(unconfirmed.some((x) => x.level === "error" && /a is in --refresh-tools but not confirmed/.test(x.message)), JSON.stringify(unconfirmed));
  assert.ok(!unconfirmed.some((x) => x.level === "info"), "no all-clear summary while a tool is unconfirmed");
  assert.ok(f(["--adaptive", "--refresh-policy", "b=max_age:3"]).some((x) => x.level === "error" && /without --refresh-tools/.test(x.message)));
  assert.ok(f(["--root", "/data", "--refresh-tools", "a"], true).some((x) => x.level === "error" && /not refreshed in 4\.4/.test(x.message)));
  const info = f(["--adaptive", "--refresh-tools", "a,b", "--refresh-read-only", "a,b"]).find((x) => x.level === "info");
  assert.ok(/may refresh a, b/.test(info.message) && /You confirmed they only read data/.test(info.message) && /only tools that read data/.test(info.action), info.message);
  assert.deepStrictEqual(f(["--adaptive"]), [], "nothing to say without refresh options");
});

check("lens refuses refresh options and freshness requests with a clear error", () => {
  const root = fs.mkdtempSync(path.join(tmp, "lens-"));
  fs.writeFileSync(path.join(root, "t.csv"), "id,v\n1,2\n2,3\n");
  for (const opt of ["--refresh-tools", "--refresh-policy", "--freshness-info", "--clock-file"]) {
    const r = parseLensArgs(["--root", root, opt, "x"]);
    assert.ok(typeof r === "string" && r.startsWith("Unsupported operation") && r.includes("not refreshed in 4.4"), String(r));
  }
  const lens = new Lens(parseLensArgs(["--root", root]));
  const h = /ctx_[a-f0-9]{16}/.exec(lens.call("lens_open", { path: "t.csv" }).text)[0];
  const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)", freshness: "latest" });
  assert.ok(r.isError && /Unsupported operation/.test(r.text) && /lens_open again/.test(r.text), r.text);
  assert.strictEqual(JSON.parse(lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" }).text).value, 5, "ordinary queries unchanged");
});

check("proxy CLI: --refresh-read-only must name exactly the tools in --refresh-tools", () => {
  const { parseArgs } = require("../dist/cli");
  const errs = [];
  const quiet = (a) => { const orig = process.stderr.write; process.stderr.write = (s) => { errs.push(String(s)); return true; }; try { return parseArgs(a); } finally { process.stderr.write = orig; } };
  const ok = quiet(["--adaptive", "--refresh-tools", "a,b", "--refresh-read-only", "a,b", "--", "srv"]);
  assert.ok(ok && ok.config.refreshReadOnly.has("a") && ok.config.refreshReadOnly.has("b"));
  assert.strictEqual(quiet(["--adaptive", "--refresh-tools", "a,b", "--refresh-read-only", "b", "--", "srv"]), null, "a is not confirmed");
  assert.ok(errs.some((e) => /confirm that a only read data/.test(e)));
  assert.strictEqual(quiet(["--adaptive", "--refresh-tools", "a", "--", "srv"]), null, "a server annotation is not a confirmation");
  assert.strictEqual(quiet(["--adaptive", "--refresh-tools", "a", "--refresh-read-only", "c", "--", "srv"]), null);
  assert.ok(errs.some((e) => /names c, which is not in --refresh-tools/.test(e)));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`refresh-config: ${checks} init, doctor and lens checks passed`);
