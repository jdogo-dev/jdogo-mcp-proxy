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
    // too big for memory: read from disk (section 11), and refused only when even the row index does not fit
    lens = new Lens({ ...cfg, maxMemoryBytes: 20_000 });
    r = lens.call("lens_open", { path: "app/*.jsonl" });
    assert.ok(r.isError && /too many rows to read from disk within --max-memory-mb/.test(r.text), r.text);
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

  // ---- 11. streamed from disk: the same answers as in memory, file and line kept, one memory budget ------------------
  {
    const small = { ...cfg, maxMemoryBytes: 200_000, streamUnions: true };
    const same = (pattern, queries, check) => {
      const mem = new Lens(cfg), disk = new Lens(small);
      const om = mem.call("lens_open", { path: pattern }), od = disk.call("lens_open", { path: pattern });
      assert.ok(!om.isError && !om.text.includes("streamed"), om.text);
      assert.ok(!od.isError && od.text.includes(" streamed)") && od.text.includes("Streamed from disk"), od.text);
      assert.ok(disk.isStreamed(handleOf(od.text)));
      // the same card facts: files, row counts, source columns, notes, incompleteness
      const facts = (t) => t.split("\n").filter((l) => /^(Files|Each row|Incomplete|Note):/.test(l)).join("\n");
      assert.strictEqual(facts(od.text), facts(om.text));
      for (const q of queries) {
        const a = ask(mem, handleOf(om.text), q), b = ask(disk, handleOf(od.text), q);
        assert.deepStrictEqual(b.value, a.value, `${pattern} ${q}: disk ${JSON.stringify(b.value)} vs memory ${JSON.stringify(a.value)}`);
        assert.strictEqual(b.verified, a.verified, `${pattern} ${q}: ${b.verified} vs ${a.verified}`);
        assert.strictEqual(b.complete !== false, a.complete !== false);
      }
      if (check) check(disk, handleOf(od.text));
    };
    const probe = all.filter((r) => r._line > 5)[40];
    same("app/*.jsonl", [
      'count where service = "checkout" and status >= 500 and status <= 599',
      "top 5 group by service with count where status >= 500 and status <= 599 and _file = \"app/2026-12-22.jsonl\"",
      "count_distinct(user_id) where status = 503",
      "top 7 group by _file with count",
      'avg(latency_ms) where route = "/api/pay"',
      "sum(latency_ms)", "min(ts)", "max(latency_ms) where service = \"auth\"",
      `sum(_line) where request_id = "${probe.request_id}"`,
      "count where _line > 100",
    ], (lens, h) => {
      // median needs every value in memory: within this tiny budget it is refused with the reason, as for one file
      const med = ask(lens, h, "median(latency_ms)");
      assert.ok(med.error && /needs all its rows in memory/.test(med.error), JSON.stringify(med));
      // slice and lookup carry the file and line too
      const sl = lens.call("jdogo_ctx", { op: "slice", handle: h, offset: all.length - 1, limit: 5 });
      assert.ok(sl.text.includes("app/2026-12-24.jsonl") && sl.text.includes("end of dataset"), sl.text);
      const lk = lens.call("jdogo_ctx", { op: "lookup", handle: h, field: "request_id", value: probe.request_id });
      assert.ok(lk.text.includes(probe._file) && lk.text.includes(String(probe._line)), lk.text);
    });
    same("mix/*.jsonl", ['count where region = "eu"', "sum(id)", "count where region is null"]);
    same("own/*.csv", ['sum(_line) where _file = "mine.txt"', 'sum(v) where _source_file = "own/y.csv"', 'sum(_source_line) where _source_file = "own/y.csv"']);
    same("csv/*.csv", ["sum(_line) where id = 1", "sum(_line) where id = 2", "sum(_line) where id = 3"]);
    same("deep/**/*.csv", ["sum(v)"]);

    // exact arithmetic between columns is kept on disk
    const money = path.join(root, "money");
    fs.mkdirSync(money);
    fs.writeFileSync(path.join(money, "a.csv"), "price,qty,total\n0.1,3,0.3\n");
    fs.writeFileSync(path.join(money, "b.csv"), "price,qty,total\n0.2,3,0.6\n");
    same("money/*.csv", ["sum(price * qty)", "count where price * qty > total"]);
    {
      const disk = new Lens(small);
      const h = handleOf(disk.call("lens_open", { path: "money/*.csv" }).text);
      const a = ask(disk, h, "sum(price * qty)");
      assert.ok(a.value === 0.9 || a.value === "0.9", JSON.stringify(a));
      assert.strictEqual(ask(disk, h, "count where price * qty > total").value, 0);
    }

    // a JSON file cannot be read row by row: a pattern over too much data that includes one is refused, by name
    const jd = path.join(root, "jsondisk");
    fs.mkdirSync(jd);
    fs.writeFileSync(path.join(jd, "a.jsonl"), all.slice(0, 2000).map((r) => JSON.stringify(r)).join("\n"));
    fs.writeFileSync(path.join(jd, "b.json"), JSON.stringify(all.slice(0, 10)));
    let r = new Lens(small).call("lens_open", { path: "jsondisk/*" });
    assert.ok(r.isError && /jsondisk\/b\.json is JSON, which cannot be read row by row/.test(r.text), r.text);

    // a file changed after opening: refused on disk too
    const ch = path.join(root, "changing2");
    fs.mkdirSync(ch);
    const half = Math.floor(all.length / 2);
    fs.writeFileSync(path.join(ch, "a.jsonl"), all.slice(0, half).map((x) => JSON.stringify(x)).join("\n") + "\n");
    fs.writeFileSync(path.join(ch, "b.jsonl"), all.slice(half).map((x) => JSON.stringify(x)).join("\n") + "\n");
    const disk = new Lens(small);
    const h = handleOf(disk.call("lens_open", { path: "changing2/*.jsonl" }).text);
    assert.ok(disk.isStreamed(h));
    assert.strictEqual(ask(disk, h, "count").value, all.length);
    fs.appendFileSync(path.join(ch, "b.jsonl"), JSON.stringify(all[0]) + "\n");
    r = disk.call("jdogo_ctx", { op: "query", handle: h, expr: "count" });
    assert.ok(r.isError && /Files changed since lens_open: changing2\/b\.jsonl/.test(r.text), r.text);
    const h2 = handleOf(disk.call("lens_open", { path: "changing2/*.jsonl" }).text);
    assert.notStrictEqual(h2, h, "changed files on disk: a new handle");
    assert.strictEqual(ask(disk, h2, "count").value, all.length + 1);
    // the same unchanged files opened again: the same handle, still answering
    assert.strictEqual(handleOf(disk.call("lens_open", { path: "changing2/*.jsonl" }).text), h2);
    assert.strictEqual(ask(disk, h2, "count").value, all.length + 1);
  }

  // ---- 12. timeouts: a query on disk stops between runs of rows, reading files stops between files ----------------
  {
    const big = path.join(root, "bigone");
    fs.mkdirSync(big);
    fs.writeFileSync(path.join(big, "one.csv"), "id,v\n" + Array.from({ length: 40000 }, (_, i) => `${i},${i % 97}`).join("\n") + "\n");
    fs.writeFileSync(path.join(big, "two.csv"), "id,v\n" + Array.from({ length: 40000 }, (_, i) => `${i},${i % 89}`).join("\n") + "\n");
    const realNow = Date.now;
    // a clock that moves one second each time it is read: the deadline passes partway through the rows
    const ticking = () => { let t = realNow(); Date.now = () => (t += 1000); };
    try {
      for (const [label, conf, pattern] of [["one streamed file", { ...cfg, maxMemoryBytes: 600_000 }, "bigone/one.csv"], ["a streamed union", { ...cfg, maxMemoryBytes: 1_200_000, streamUnions: true }, "bigone/*.csv"]]) {
        const lens = new Lens({ ...conf, queryTimeoutSeconds: 5 });
        const o = lens.call("lens_open", { path: pattern });
        const h = handleOf(o.text);
        assert.ok(lens.isStreamed(h), `${label}: ${o.text.slice(0, 200)}`);
        const total = pattern.includes("*") ? 80000 : 40000;
        assert.strictEqual(ask(lens, h, "count").value, total);
        ticking();
        const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" });
        Date.now = realNow;
        const m = /stopped after 5 s \(--query-timeout-seconds\) having read (\d+) of (\d+) rows; nothing was answered/.exec(r.text);
        assert.ok(r.isError && m, `${label}: ${r.text}`);
        assert.ok(Number(m[1]) > 0 && Number(m[1]) < total, `${label}: stopped partway (${m[1]} of ${total})`);
        ticking();
        const lk = lens.call("jdogo_ctx", { op: "lookup", handle: h, field: "id", value: 39999 });
        Date.now = realNow;
        assert.ok(lk.isError && /stopped after 5 s/.test(lk.text), lk.text);
        // with time to spare the same query answers
        assert.strictEqual(ask(lens, h, "count where v = 0").verified, "passed");
      }
      // reading a pattern's files stops between files, and nothing is opened
      const lens = new Lens({ ...cfg, streamUnions: true, queryTimeoutSeconds: 1.5 });
      ticking();
      const o = lens.call("lens_open", { path: "bigone/*.csv" });
      Date.now = realNow;
      assert.ok(o.isError && /Stopped reading the files matching bigone\/\*\.csv after 1\.5 s \(--query-timeout-seconds\), 1 of 2 files indexed; nothing was opened/.test(o.text), o.text);
    } finally { Date.now = realNow; }
    // a cancelled call stops where the timeout is checked: between runs of rows, between files
    {
      const yes = { cancelled: () => true };
      const lens = new Lens({ ...cfg, maxMemoryBytes: 600_000 });
      const h = handleOf(lens.call("lens_open", { path: "bigone/one.csv" }).text);
      const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" }, yes);
      assert.ok(r.isError && /cancelled by the client having read 0 of 40000 rows; nothing was answered/.test(r.text), r.text);
      const seen = [];
      const ok = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" }, { cancelled: () => false, progress: (d, t, u) => seen.push([d, t, u]) });
      assert.ok(!ok.isError && seen.length >= 2 && seen.every(([, t, u]) => t === 40000 && u === "rows"), JSON.stringify(seen.slice(0, 3)));
      assert.strictEqual(lens.call("jdogo_ctx", { op: "query", handle: h, expr: "count" }).isError, undefined, "hooks end with their call");
      const disk = new Lens({ ...cfg, streamUnions: true });
      const d = disk.call("lens_open", { path: "bigone/*.csv" }, yes);
      assert.ok(d.isError && /Cancelled by the client after indexing 0 of 2 files matching bigone\/\*\.csv; nothing was opened/.test(d.text), d.text);
      const mem = new Lens(cfg);
      const m = mem.call("lens_open", { path: "bigone/*.csv" }, yes);
      assert.ok(m.isError && /Cancelled by the client after reading 0 of 2 files/.test(m.text), m.text);
      const files = [];
      assert.ok(!mem.call("lens_open", { path: "bigone/*.csv" }, { progress: (dn, t, u) => files.push([dn, t, u]) }).isError);
      assert.deepStrictEqual(files, [[0, 2, "files"], [1, 2, "files"]]);
    }
    // a file changed while a query reads it from disk: the answer is an error, never "passed"
    for (const [label, conf, pattern, victim] of [
      ["one file", { ...cfg, maxMemoryBytes: 600_000 }, "midq/one.csv", "one.csv"],
      ["a union", { ...cfg, maxMemoryBytes: 1_200_000, streamUnions: true }, "midq/*.csv", "two.csv"],
    ]) {
      const dir = path.join(root, "midq");
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      for (const f of ["one.csv", "two.csv"]) fs.copyFileSync(path.join(root, "bigone", f), path.join(dir, f));
      const lens = new Lens(conf);
      const h = handleOf(lens.call("lens_open", { path: pattern }).text);
      assert.ok(lens.isStreamed(h), label);
      let calls = 0;
      const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "sum(v)" }, {
        progress: () => { if (++calls === 2) fs.appendFileSync(path.join(dir, victim), "40000,1\n"); },
      });
      assert.ok(calls >= 2, `${label}: the query read in several runs`);
      assert.ok(r.isError && /changed since it was opened/.test(r.text), `${label}: ${r.text.slice(0, 300)}`);
      const again = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "count" });
      assert.ok(again.isError && /changed/i.test(again.text), `${label}, next query: ${again.text.slice(0, 200)}`);
    }
    assert.strictEqual(parseLensArgs(["--root", root, "--query-timeout-seconds", "2.5"]).queryTimeoutSeconds, 2.5);
    assert.strictEqual(parseLensArgs(["--root", root]).queryTimeoutSeconds, 30);
  }

  // ---- 13. group by several columns: checked, exact keys, ties, the same in memory and from disk ------------------------
  {
    // answers against counts made here from the generated rows
    const key = (r) => `${r.service}|${r._file}`;
    const counts = new Map();
    for (const r of all) if (is5xx(r)) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
    const lenses = [["memory", new Lens(cfg)], ["disk", new Lens({ ...cfg, maxMemoryBytes: 200_000, streamUnions: true })]];
    for (const [label, lens] of lenses) {
      const h = handleOf(lens.call("lens_open", { path: "app/*.jsonl" }).text);
      const a = ask(lens, h, "top 50 group by service, _file with count where status >= 500 and status <= 599");
      assert.deepStrictEqual(a.group_columns, ["service", "_file"]);
      assert.strictEqual(a.total_groups, counts.size, label);
      assert.strictEqual(a.groups.length, Math.min(50, counts.size), `${label}: top 50 lists up to 50 groups`);
      for (const g of a.groups) assert.strictEqual(g.value, counts.get(`${g.group.service}|${g.group._file}`), `${label} ${g.key}`);
      const sorted = [...counts.values()].sort((x, y) => y - x);
      const unique = sorted[0] !== sorted[1];
      if (unique) {
        assert.strictEqual(a.verified === "passed" || a.verified.startsWith("not checked: group-by-tie"), true, `${label}: ${a.verified}`);
        const top = ask(lens, h, "top 1 group by service, _file with count where status >= 500 and status <= 599");
        assert.strictEqual(top.verified, "passed", `${label}: ${top.verified}`);
        assert.strictEqual(`${top.value.service}|${top.value._file}`, [...counts].sort((x, y) => y[1] - x[1])[0][0]);
      }
      // sum and avg by two columns
      const sums = new Map();
      for (const r of all) if (r.service === "payments") sums.set(r._file, (sums.get(r._file) ?? 0) + r.latency_ms);
      const s2 = ask(lens, h, 'rank group by service, _file with sum(latency_ms) where service = "payments"');
      assert.strictEqual(s2.groups.length, Math.min(10, sums.size));
      for (const g of s2.groups) assert.strictEqual(g.value, sums.get(g.group._file), `${label} sum ${g.key}`);
      assert.strictEqual(s2.verified, "passed", `${label}: ${s2.verified}`);
    }

    // exact keys: 1 and "1", null and "null", a value holding " | " are different groups; ties are reported
    const kd = path.join(root, "keys");
    fs.mkdirSync(kd);
    fs.writeFileSync(path.join(kd, "a.jsonl"), [
      { a: "x", b: 1, v: 2 }, { a: "x", b: "1", v: 3 }, { a: "x | 1", b: null, v: 5 }, { a: "x", b: 1, v: 4 },
      { a: "y", v: 1 }, { a: "y", b: "null", v: 1 }, { a: "x", b: 1, v: 9, __jdogo_group: "mine" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    for (const [label, conf] of [["memory", cfg], ["disk", { ...cfg, streamUnions: true }]]) {
      const lens = new Lens(conf);
      const h = handleOf(lens.call("lens_open", { path: "keys/*.jsonl" }).text);
      let a = ask(lens, h, "rank group by a, b with count");
      assert.strictEqual(a.total_groups, 5, `${label}: 5 groups (x|1, x|"1", "x | 1"|null, y|null, y|"null")`);
      assert.deepStrictEqual(a.groups[0], { group: { a: "x", b: 1 }, value: 3, key: '"x" | 1' }, label);
      assert.ok(a.groups.some((g) => g.key === '"x" | "1"' && g.value === 1), label);
      assert.ok(a.groups.some((g) => g.key === '"y" | null' && g.value === 1) && a.groups.some((g) => g.key === '"y" | "null"' && g.value === 1), label);
      assert.strictEqual(a.verified, "passed", `${label}: ${a.verified}`);
      // a row's own __jdogo_group column is data, not the key
      a = ask(lens, h, "count where __jdogo_group = \"mine\"");
      assert.strictEqual(a.value, 1, label);
      a = ask(lens, h, "rank group by a, b with count where __jdogo_group = \"mine\"");
      assert.deepStrictEqual(a.groups, [{ group: { a: "x", b: 1 }, value: 1, key: '"x" | 1' }], `${label}: ${JSON.stringify(a).slice(0, 300)}`);
      // four groups tie at 1 for second place: reported, never passed
      a = ask(lens, h, "top 2 group by a, b with count");
      assert.ok(a.tied && /^not checked: group-by-tie/.test(a.verified), `${label}: ${JSON.stringify(a).slice(0, 300)}`);
      assert.deepStrictEqual(a.leaders?.[0]?.group ?? a.leaders?.[0], { a: "x", b: 1 }, label);
      // bottom 2: the four groups with one row tie, nothing is ahead of them
      a = ask(lens, h, "bottom 2 group by a, b with count");
      assert.ok(a.tied && a.leaders.length === 0 && a.tied_at_cutoff_count === 4 && a.cutoff_score === 1, `${label}: ${JSON.stringify(a).slice(0, 300)}`);
      assert.deepStrictEqual(a.tied_at_cutoff[0], { a: "x", b: "1" }, `${label}: tied groups in order of first appearance`);
      // the sum of the top group
      a = ask(lens, h, "top 1 group by a, b with sum(v)");
      assert.deepStrictEqual(a.value, { a: "x", b: 1 }, label);
      assert.strictEqual(a.groups[0].value, 15, label);
      assert.strictEqual(a.verified, "passed", `${label}: ${a.verified}`);
    }
    // a tie over files with a folder left unsearched: the same tie answer, saying it is incomplete and why
    fs.mkdirSync(path.join(kd, "d1", "d2", "d3"), { recursive: true });
    fs.writeFileSync(path.join(kd, "d1", "d2", "d3", "far.jsonl"), JSON.stringify({ a: "far", b: 1, v: 1 }) + "\n");
    const tieOf = (conf) => {
      const lens = new Lens({ ...conf, discovery: { maxDepth: 2 } });
      const h = handleOf(lens.call("lens_open", { path: "keys/**/*.jsonl" }).text);
      const r = lens.call("jdogo_ctx", { op: "query", handle: h, expr: "top 2 group by a, b with count" });
      const o = JSON.parse(r.text);
      delete o.handle; delete o.streamed;
      return o;
    };
    const tm = tieOf(cfg), td = tieOf({ ...cfg, streamUnions: true });
    assert.ok(tm.tied && tm.complete === false && /not searched/.test(tm.incomplete), JSON.stringify(tm).slice(0, 400));
    assert.deepStrictEqual(td, tm, "a tie: the same answer in memory and from disk");
    assert.deepStrictEqual(tm.leaders, [{ group: { a: "x", b: 1 }, score: 3, key: '"x" | 1' }]);
    assert.strictEqual(tm.tied_at_cutoff_count, 4);
  }

  console.log("✓ lens over many files: one handle, exact answers, file and line on every row, limits, changed files");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
