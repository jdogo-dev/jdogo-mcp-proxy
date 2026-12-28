// 4.5A: one lens handle over every file a pattern matches. Answers are checked against values computed here from the
// generated rows (not through the proxy); provenance, limits, and the cases where the result must not say "passed".
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Lens, parseLensArgs, parseDelimited } = require("../dist/lens");
const { patternToRegExp } = require("../dist/lens-union");

// a small seeded generator, so the week of logs is the same on every run
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(4501);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const SERVICES = ["auth", "catalog", "checkout", "payments", "search"];
const ROUTES = { auth: "/api/login", catalog: "/api/items", checkout: "/api/cart", payments: "/api/pay", search: "/api/search" };
const DAYS = ["2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"];

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-union-")));
const root = path.join(tmp, "root");
const app = path.join(root, "app");
fs.mkdirSync(app, { recursive: true });
const all = []; // every generated request with its file and line, the independent answer key
for (const day of DAYS) {
  const n = 300 + Math.floor(rnd() * 200);
  const out = [];
  let line = 0;
  for (let i = 0; i < n; i++) {
    if (rnd() < 0.02) { out.push(""); line++; } // blank lines: a row's line is not its position
    const service = pick(SERVICES);
    const r = rnd();
    const status = r < 0.06 ? pick([500, 502, 503, 504]) : r < 0.1 ? 404 : 200;
    const row = { ts: `${day}T${String(Math.floor(rnd() * 24)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}:00.000Z`,
      service, route: ROUTES[service], status, latency_ms: 20 + Math.floor(rnd() * 400), request_id: `req-${day}-${i}`, user_id: `u${String(Math.floor(rnd() * 120)).padStart(3, "0")}` };
    out.push(JSON.stringify(row));
    line++;
    all.push({ ...row, _file: `app/${day}.jsonl`, _line: line });
  }
  fs.writeFileSync(path.join(app, `${day}.jsonl`), out.join("\n") + "\n");
}

const cfg = { roots: [root], maxFileBytes: 64 << 20, maxMemoryBytes: 256 << 20 };
const handleOf = (text) => /ctx_[0-9a-f]{16}/.exec(text)[0];
const ask = (lens, handle, expr) => {
  const r = lens.call("jdogo_ctx", { op: "query", handle, expr });
  if (r.isError) return { error: r.text };
  return JSON.parse(r.text);
};
const is5xx = (r) => r.status >= 500 && r.status <= 599;

try {
  // ---- 1. a week of daily files as one table, answers equal to the generated rows ---------------------------------
  {
    const lens = new Lens(cfg);
    const opened = lens.call("lens_open", { path: "app/*.jsonl" });
    assert.ok(!opened.isError, opened.text);
    const h = handleOf(opened.text);
    assert.ok(opened.text.includes(`rows=${all.length}`), "every row of every file");
    assert.ok(opened.text.includes("Files (7): app/2026-12-18.jsonl ("), opened.text);
    // files in a fixed order: by path
    const order = [...opened.text.matchAll(/app\/(2026-12-\d\d)\.jsonl \(/g)].map((m) => m[1]);
    assert.deepStrictEqual(order, DAYS);
    assert.ok(/Schema: .*_file:str,_line:num/.test(opened.text), opened.text);

    const checkout = all.filter((r) => r.service === "checkout" && is5xx(r)).length;
    let a = ask(lens, h, 'count where service = "checkout" and status >= 500 and status <= 599');
    assert.strictEqual(a.value, checkout);
    assert.strictEqual(a.verified, "passed");

    const day = "2026-12-22";
    const byService = {};
    for (const r of all) if (r._file === `app/${day}.jsonl` && is5xx(r)) byService[r.service] = (byService[r.service] ?? 0) + 1;
    a = ask(lens, h, `top 5 group by service with count where status >= 500 and status <= 599 and _file = "app/${day}.jsonl"`);
    assert.deepStrictEqual(Object.fromEntries(a.groups.map((g) => [g.group, g.value])), byService);

    const users = new Set(all.filter((r) => r.status === 503).map((r) => r.user_id)).size;
    a = ask(lens, h, "count_distinct(user_id) where status = 503");
    assert.strictEqual(a.value, users);

    const perFile = {};
    for (const r of all) perFile[r._file] = (perFile[r._file] ?? 0) + 1;
    const busiest = Object.entries(perFile).sort((x, y) => y[1] - x[1])[0][0];
    a = ask(lens, h, "top 1 group by _file with count");
    assert.strictEqual(a.value, busiest);

    const pay = all.filter((r) => r.route === "/api/pay");
    a = ask(lens, h, 'avg(latency_ms) where route = "/api/pay"');
    assert.ok(Math.abs(a.value - pay.reduce((s, r) => s + r.latency_ms, 0) / pay.length) < 1e-9);

    const hour = all.filter((r) => r.service === "payments" && is5xx(r) && r.ts >= "2026-12-24T14:00:00" && r.ts < "2026-12-24T15:00:00").length;
    a = ask(lens, h, 'count where service = "payments" and status >= 500 and status <= 599 and ts >= "2026-12-24T14:00:00" and ts < "2026-12-24T15:00:00"');
    assert.strictEqual(a.value, hour);

    // provenance: a row's _file and _line are where it is in the files (blank lines counted)
    const probe = all.filter((r) => r._line > 5)[17];
    a = ask(lens, h, `sum(_line) where request_id = "${probe.request_id}"`);
    assert.strictEqual(a.value, probe._line);
    const fileLines = fs.readFileSync(path.join(root, probe._file), "utf8").split("\n");
    assert.strictEqual(JSON.parse(fileLines[probe._line - 1]).request_id, probe.request_id);

    // open and answer in one call
    const one = lens.call("lens_open", { path: "app/*.jsonl", query: 'count where service = "checkout" and status >= 500 and status <= 599' });
    assert.ok(!one.isError && one.text.includes(`"value":${checkout}`), one.text);
  }

  // ---- 2. one file: unchanged (no source columns, no file list) ------------------------------------------------
  {
    const lens = new Lens(cfg);
    const one = lens.call("lens_open", { path: "app/2026-12-18.jsonl" });
    assert.ok(!one.isError && !one.text.includes("Files (") && !one.text.includes("_file"), one.text);
  }

  // ---- 3. patterns: ** across folders, ? and [..], nothing matched, outside the roots ---------------------------
  {
    assert.ok(patternToRegExp("**/*.csv").test("a/b/c.csv") && patternToRegExp("**/*.csv").test("c.csv"));
    assert.ok(!patternToRegExp("*.csv").test("a/c.csv"));
    assert.ok(patternToRegExp("2026-12-2[0-2].jsonl").test("2026-12-21.jsonl") && !patternToRegExp("2026-12-2[0-2].jsonl").test("2026-12-23.jsonl"));
    assert.ok(patternToRegExp("d?.csv").test("d1.csv") && !patternToRegExp("d?.csv").test("d10.csv"));
    const lens = new Lens(cfg);
    let r = lens.call("lens_open", { path: "app/2026-12-2[0-2].jsonl" });
    assert.ok(r.text.includes("Files (3):"), r.text);
    r = lens.call("lens_open", { path: "**/*.jsonl" });
    assert.ok(r.text.includes("Files (7):"), r.text);
    r = lens.call("lens_open", { path: "nothing/*.csv" });
    assert.ok(r.isError && /No table files match/.test(r.text), r.text);
    r = lens.call("lens_open", { path: "../*.csv" });
    assert.ok(r.isError && /Outside the allowed folders/.test(r.text), r.text);
    r = lens.call("lens_open", { path: path.join(tmp, "*.csv") });
    assert.ok(r.isError && /Outside the allowed folders/.test(r.text), r.text);
  }

  // ---- 4. mixed files: missing columns, a type clash, a malformed file, an unreadable file ------------------------
  {
    const mix = path.join(root, "mix");
    fs.mkdirSync(mix);
    fs.writeFileSync(path.join(mix, "a.jsonl"), '{"id":1,"amount":10,"region":"eu"}\n{"id":2,"amount":20,"region":"us"}\n');
    fs.writeFileSync(path.join(mix, "b.jsonl"), '{"id":3,"amount":"thirty"}\n{"id":4,"amount":40}\n'); // no region; amount text once
    fs.writeFileSync(path.join(mix, "c.jsonl"), '{"id":5,"amount":50,"region":"eu"}\nnot json\n{"id":6,"amount":60,"region":"eu"}\n');
    fs.writeFileSync(path.join(mix, "d.json"), '{"not":"a table"}');
    const lens = new Lens(cfg);
    const o = lens.call("lens_open", { path: "mix/*" });
    assert.ok(!o.isError, o.text);
    assert.ok(o.text.includes("mix/d.json (unreadable)"), o.text);
    assert.ok(/Incomplete: .*mix\/c\.jsonl: 1 line was not JSON.*mix\/d\.json could not be read/.test(o.text), o.text);
    assert.ok(/column amount has different types across files \(number in mix\/a\.jsonl, mix\/b\.jsonl, mix\/c\.jsonl; text in mix\/b\.jsonl\)/.test(o.text), o.text);
    assert.ok(/not in every file \(null where missing\): region/.test(o.text), o.text);
    const h = handleOf(o.text);
    const a = ask(lens, h, 'count where region = "eu"');
    assert.strictEqual(a.value, 3);
    assert.ok(a.verified.startsWith("incomplete:"), `an answer over a malformed file never says passed: ${a.verified}`);
  }

  // ---- 5. a file that already has _file and _line keeps them; the source columns move aside ------------------------
  {
    const own = path.join(root, "own");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "x.csv"), "_file,_line,v\nmine.txt,99,1\n");
    fs.writeFileSync(path.join(own, "y.csv"), "_file,_line,v\nother.txt,7,2\n");
    const lens = new Lens(cfg);
    const o = lens.call("lens_open", { path: "own/*.csv" });
    assert.ok(/source columns are _source_file and _source_line/.test(o.text), o.text);
    const h = handleOf(o.text);
    assert.strictEqual(ask(lens, h, 'sum(_line) where _file = "mine.txt"').value, 99);
    assert.strictEqual(ask(lens, h, 'sum(v) where _source_file = "own/y.csv"').value, 2);
    assert.strictEqual(ask(lens, h, 'sum(_source_line) where _source_file = "own/y.csv"').value, 2);
  }

  // ---- 6. CSV lines: quoted newlines and blank lines; parseDelimited's row starts --------------------------------
  {
    const starts = [];
    const rows = parseDelimited('a,b\n1,"x\ny"\n\n2,z\n', ",", starts);
    assert.deepStrictEqual(rows, [["a", "b"], ["1", "x\ny"], ["2", "z"]]);
    assert.deepStrictEqual(starts, [0, 4, 13]);
    const csv = path.join(root, "csv");
    fs.mkdirSync(csv);
    fs.writeFileSync(path.join(csv, "q.csv"), 'id,note\r\n1,"two\r\nlines"\r\n\r\n2,plain\r\n');
    fs.writeFileSync(path.join(csv, "r.csv"), "id,note\n3,x\n");
    const lens = new Lens(cfg);
    const h = handleOf(lens.call("lens_open", { path: "csv/*.csv" }).text);
    assert.strictEqual(ask(lens, h, "sum(_line) where id = 1").value, 2);
    assert.strictEqual(ask(lens, h, "sum(_line) where id = 2").value, 5);
    assert.strictEqual(ask(lens, h, "sum(_line) where id = 3").value, 2);
  }

  // ---- 7. two names for one file are read once; a link out of the root is left out ---------------------------------
  {
    const al = path.join(root, "alias");
    fs.mkdirSync(al);
    fs.writeFileSync(path.join(al, "a.csv"), "v\n1\n2\n");
    fs.symlinkSync(path.join(al, "a.csv"), path.join(al, "b.csv"));
    fs.writeFileSync(path.join(tmp, "secret.csv"), "v\n1000\n");
    fs.symlinkSync(path.join(tmp, "secret.csv"), path.join(al, "c.csv"));
    const lens = new Lens(cfg);
    const o = lens.call("lens_open", { path: "alias/*.csv" });
    assert.ok(/alias\/b\.csv is the same file as alias\/a\.csv and is read once/.test(o.text), o.text);
    assert.ok(/alias\/c\.csv left out: Outside the allowed folders/.test(o.text), o.text);
    assert.strictEqual(ask(lens, handleOf(o.text), "sum(v)").value, 3);
  }

  // ---- 8. limits: more files than --max-files (refused before reading), too many bytes, file size -------------------
  {
    const many = path.join(root, "many");
    fs.mkdirSync(many);
    for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(many, `f${String(i).padStart(3, "0")}.csv`), "v\n1\n");
    let lens = new Lens(cfg);
    let r = lens.call("lens_open", { path: "many/*.csv" });
    assert.ok(r.isError && /matches more than 200 files \(--max-files\)/.test(r.text), r.text);
    lens = new Lens({ ...cfg, maxFiles: 201 });
    r = lens.call("lens_open", { path: "many/*.csv" });
    assert.ok(!r.isError && r.text.includes("Files (201):") && r.text.includes(", and 181 more."), r.text.slice(0, 400));
    assert.strictEqual(ask(lens, handleOf(r.text), "sum(v)").value, 201);
    lens = new Lens({ ...cfg, maxMemoryBytes: 20_000 });
    r = lens.call("lens_open", { path: "app/*.jsonl" });
    assert.ok(r.isError && /more than the memory for open files/.test(r.text), r.text);
    lens = new Lens({ ...cfg, maxFileBytes: 1000 });
    r = lens.call("lens_open", { path: "app/*.jsonl" });
    assert.ok(r.isError && /above the limit of 1000 \(--max-file-mb\)/.test(r.text), r.text);
    const parsed = parseLensArgs(["--root", root, "--max-files", "50"]);
    assert.strictEqual(parsed.maxFiles, 50);
    assert.strictEqual(parseLensArgs(["--root", root]).maxFiles, 200);
    assert.ok(typeof parseLensArgs(["--root", root, "--max-files", "0"]) === "string");
  }

  // ---- 9. a file changed after lens_open: no answer from the old rows, reopening reads it again ----------------------
  {
    const ch = path.join(root, "changing");
    fs.mkdirSync(ch);
    fs.writeFileSync(path.join(ch, "a.csv"), "v\n1\n");
    fs.writeFileSync(path.join(ch, "b.csv"), "v\n2\n");
    const lens = new Lens(cfg);
    const h = handleOf(lens.call("lens_open", { path: "changing/*.csv" }).text);
    assert.strictEqual(ask(lens, h, "sum(v)").value, 3);
    fs.appendFileSync(path.join(ch, "b.csv"), "40\n");
    const stale = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" });
    assert.ok(stale.isError && /Files changed since lens_open: changing\/b\.csv/.test(stale.text), stale.text);
    // the same files opened again: the same handle, a new version, the current rows
    assert.strictEqual(handleOf(lens.call("lens_open", { path: "changing/*.csv" }).text), h, "reopening keeps the handle");
    assert.strictEqual(ask(lens, h, "sum(v)").value, 43);
    fs.unlinkSync(path.join(ch, "a.csv"));
    const gone = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" });
    assert.ok(gone.isError && /changing\/a\.csv \(gone\)/.test(gone.text), gone.text);
    // a different set of files is a different table: a new handle
    const h2 = handleOf(lens.call("lens_open", { path: "changing/*.csv" }).text);
    assert.notStrictEqual(h2, h);
    assert.strictEqual(ask(lens, h2, "sum(v)").value, 42);
    assert.ok(!lens.call("jdogo_ctx", { op: "release", handle: h2 }).isError);
  }

  // ---- 10. review findings (4.5A round 1) ---------------------------------------------------------------------------
  {
    // a literal file name with pattern characters opens that file, not what the pattern would match
    const lit = path.join(root, "lit");
    fs.mkdirSync(lit);
    fs.writeFileSync(path.join(lit, "order[1].csv"), "amount\n100\n");
    fs.writeFileSync(path.join(lit, "order1.csv"), "amount\n7\n");
    let lens = new Lens(cfg);
    let o = lens.call("lens_open", { path: "lit/order[1].csv", query: "sum(amount)" });
    assert.ok(!o.isError && o.text.includes('"value":100') && !o.text.includes("Files ("), o.text);
    // ... and as a pattern when no such file exists
    fs.unlinkSync(path.join(lit, "order[1].csv"));
    o = lens.call("lens_open", { path: "lit/order[1].csv", query: "sum(amount)" });
    assert.ok(!o.isError && o.text.includes('"value":7') && o.text.includes("Files (1)"), o.text);

    // a match deeper than the depth limit is never silently missing: the answer is incomplete, not passed
    const deep = path.join(root, "deep");
    let d = deep;
    for (let i = 0; i < 4; i++) d = path.join(d, `l${i}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(deep, "top.csv"), "v\n1\n");
    fs.writeFileSync(path.join(d, "bottom.csv"), "v\n2\n");
    lens = new Lens({ ...cfg, discovery: { maxDepth: 3 } });
    o = lens.call("lens_open", { path: "deep/**/*.csv" });
    assert.ok(!o.isError && /Incomplete: deep\/l0\/l1\/l2 was not searched \(more than 3 folders deep\)/.test(o.text), o.text);
    let a = ask(lens, handleOf(o.text), "sum(v)");
    assert.strictEqual(a.value, 1);
    assert.ok(a.verified.startsWith("incomplete:") && a.complete === false, JSON.stringify(a));
    // with the default depth both files are found and the answer is complete
    lens = new Lens(cfg);
    a = ask(lens, handleOf(lens.call("lens_open", { path: "deep/**/*.csv" }).text), "sum(v)");
    assert.strictEqual(a.value, 3);
    assert.strictEqual(a.verified, "passed");
    // a pattern without ** never reaches the depth limit: folders it cannot match are not searched
    lens = new Lens({ ...cfg, discovery: { maxDepth: 1 } });
    o = lens.call("lens_open", { path: "deep/*.csv" });
    assert.ok(!o.isError && !o.text.includes("Incomplete"), o.text);

    // a folder that cannot be listed makes the answer incomplete (skipped when running as root, which reads anyway)
    if (process.getuid && process.getuid() !== 0) {
      const locked = path.join(root, "locked");
      fs.mkdirSync(path.join(locked, "in"), { recursive: true });
      fs.writeFileSync(path.join(locked, "a.csv"), "v\n1\n");
      fs.writeFileSync(path.join(locked, "in", "b.csv"), "v\n2\n");
      fs.chmodSync(path.join(locked, "in"), 0o000);
      try {
        lens = new Lens(cfg);
        o = lens.call("lens_open", { path: "locked/**/*.csv" });
        assert.ok(/Incomplete: could not list locked\/in \(EACCES\)/.test(o.text), o.text);
        assert.ok(ask(lens, handleOf(o.text), "sum(v)").verified.startsWith("incomplete:"));
      } finally { fs.chmodSync(path.join(locked, "in"), 0o755); }
    }

    // too many folder entries: refused, not cut short
    lens = new Lens({ ...cfg, discovery: { maxEntries: 50 } });
    o = lens.call("lens_open", { path: "**/*.csv" });
    assert.ok(o.isError && /looked at more than 50 folder entries/.test(o.text), o.text);

    // the file cap counts unique, permitted files: a file and a link to it are one file
    const one = path.join(root, "one");
    fs.mkdirSync(one);
    fs.writeFileSync(path.join(one, "a.csv"), "v\n5\n");
    fs.symlinkSync(path.join(one, "a.csv"), path.join(one, "b.csv"));
    fs.symlinkSync(path.join(tmp, "secret.csv"), path.join(one, "c.csv")); // out of the root: not counted either
    lens = new Lens({ ...cfg, maxFiles: 1 });
    o = lens.call("lens_open", { path: "one/*.csv", query: "sum(v)" });
    assert.ok(!o.isError && o.text.includes('"value":5'), o.text);
    fs.writeFileSync(path.join(one, "d.csv"), "v\n6\n");
    o = lens.call("lens_open", { path: "one/*.csv" });
    assert.ok(o.isError && /matches more than 1 files/.test(o.text), o.text);
  }

  console.log("✓ lens over many files: one handle, exact answers, file and line on every row, limits, changed files");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
