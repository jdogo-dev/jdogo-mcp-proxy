// Delta sync must be lossless: a client that applies every result it gets (full result, handle snapshot, UNCHANGED or
// patch) must end up with exactly the server's rows, property presence included:
//   applyDelta(S_t, diff(S_t, S_t+1)) = S_t+1
// Found by the long-session benchmark (jdogo scripts/bench/long_session, L1): in 4.3.1 a property that disappeared
// from a row reached the client as `null` through a patch, because a patch has no way to say "removed".
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ProxyState, defaultConfig, trackClientLine, interceptClientLine, rewriteServerLine } = require("../dist/proxy");
const { decode } = require("jdogo");

let nextId = 1;
const callMsg = (id, name, args = {}) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const respMsg = (id, text) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

/** Sorted-key JSON, so property order does not matter but presence and values do. */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",")}}`;
  return JSON.stringify(v);
}
const sameRows = (a, b) => assert.deepStrictEqual([...a].map(canon).sort(), [...b].map(canon).sort());

function decodeBlock(text) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith("@"));
  return decode(lines.slice(at).join("\n"));
}

/** A client that keeps what a model would know about one tool's result. */
class Client {
  constructor(st, tool = "list_rows") {
    this.st = st;
    this.tool = tool;
    this.rows = null;
    this.version = null;
    this.routes = [];
  }

  call(serverRows) {
    const id = nextId++;
    trackClientLine(this.st, callMsg(id, this.tool));
    const out = JSON.parse(rewriteServerLine(this.st, respMsg(id, JSON.stringify(serverRows))));
    const text = out.result.content[0].text;
    if (text.startsWith("JDogo Lazy Context Handle:")) {
      const handle = text.split(/\s+/)[4];
      const version = Number(text.split(" v")[1].split(/\s/)[0]);
      const snap = JSON.parse(interceptClientLine(this.st, callMsg(nextId++, "jdogo_ctx", { op: "snapshot", handle, version, format: "json", maxRows: 2000 })));
      const s = snap.result.content[0].text;
      this.rows = JSON.parse(s.slice(s.indexOf("[")));
      this.version = version;
      this.routes.push("handle");
    } else if (text.startsWith("JDogo Delta Sync [UNCHANGED]")) {
      this.routes.push("unchanged");
    } else if (text.startsWith("JDogo Delta Sync [PATCH]")) {
      const from = Number(text.split("(v")[1].split("->")[0]);
      assert.ok(this.version === from || this.version === "full", `patch from v${from}, client holds v${this.version}`);
      this.applyPatch(text);
      this.version = Number(text.split("->v")[1].split(/\s/)[0]);
      this.routes.push("patch");
    } else {
      try { this.rows = JSON.parse(text); } catch { this.rows = decodeBlock(text); }
      this.version = "full";
      this.routes.push("full");
    }
    sameRows(this.rows, serverRows);
  }

  applyPatch(text) {
    const [head, ...lines] = text.split("\n");
    const key = head.split("key=")[1].split(/\s/)[0];
    const groups = { "+": [], "~": [], "-": [] };
    let cur = null;
    for (let ln of lines) {
      if ("+~-".includes(ln[0]) && (ln[1] === "@" || ln[1] === "[" || cur === null)) { cur = ln[0]; ln = ln.slice(1); }
      groups[cur].push(ln);
    }
    const by = new Map(this.rows.map((r) => [r[key], { ...r }]));
    if (groups["+"].length) for (const r of decode(groups["+"].join("\n"))) by.set(r[key], r);
    if (groups["~"].length) for (const r of decode(groups["~"].join("\n"))) {
      assert.ok(by.has(r[key]), `patch changes unknown row ${r[key]}`);
      Object.assign(by.get(r[key]), r);
    }
    if (groups["-"].length) for (const k of JSON.parse(groups["-"].join("\n"))) by.delete(k);
    this.rows = [...by.values()];
  }
}

const MODES = {
  adaptive: () => new ProxyState(defaultConfig({ lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10 })),
  deltaOnly: () => new ProxyState(defaultConfig({ lazyThresholdTokens: 0, deltaSync: true, minChars: 10 })),
};

function base(n = 30) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ id: `R-${String(i).padStart(3, "0")}`, status: ["ok", "warn", "down"][i % 3], n: i * 7, tag: `t${i % 4}`,
               meta: { zone: `z${i % 2}`, labels: { team: `team-${i % 3}` } }, list: [i, i + 1], note: i % 5 ? `note ${i}` : null });
  }
  return out;
}
const edit = (rows, i, fn) => rows.map((r, j) => (j === i ? fn({ ...r, meta: JSON.parse(JSON.stringify(r.meta)) }) : r));
const without = (r, k) => { const c = { ...r }; delete c[k]; return c; };

// ---------------------------------------------------------------- deterministic cases

const CASES = {
  "value to missing": (r) => edit(r, 3, (x) => without(x, "tag")),
  "null to missing": (r) => edit(r, 0, (x) => without(x, "note")),
  "missing to null": (r) => edit(edit(r, 3, (x) => without(x, "tag")), 3, (x) => x),
  "missing to value": (r) => r,
  "value to null": (r) => edit(r, 4, (x) => ({ ...x, tag: null })),
  "nested property removed": (r) => edit(r, 5, (x) => { delete x.meta.labels.team; return x; }),
  "nested object emptied": (r) => edit(r, 6, (x) => ({ ...x, meta: {} })),
  "empty array": (r) => edit(r, 7, (x) => ({ ...x, list: [] })),
  "mixed-type value": (r) => edit(r, 8, (x) => ({ ...x, n: "n/a" })),
  "row deleted": (r) => r.filter((_, j) => j !== 9),
  "row reinserted": (r) => r,
  "column added to every row": (r) => r.map((x) => ({ ...x, extra: x.n % 2 })),
  "column removed from every row": (r) => r.map((x) => without(x, "tag")),
  "duplicate id for one step": (r) => edit(r, 10, (x) => ({ ...x, id: r[11].id })),
};

for (const [mode, make] of Object.entries(MODES)) {
  for (const [name, change] of Object.entries(CASES)) {
    const st = make();
    const c = new Client(st);
    const v1 = base();
    c.call(v1);
    c.call(v1); // UNCHANGED
    let v2 = change(v1);
    if (name === "missing to null") v2 = edit(v2, 3, (x) => ({ ...x, tag: null }));
    if (name === "missing to value") { c.call(edit(v1, 3, (x) => without(x, "tag"))); v2 = v1; }
    if (name === "row reinserted") { c.call(v1.filter((_, j) => j !== 9)); v2 = v1; }
    try {
      c.call(v2);
      c.call(change(v2) === v2 ? v2 : v2); // a repeat after the change
    } catch (e) {
      e.message = `[${mode}] ${name}: ${e.message}`;
      throw e;
    }
  }
}

// The minimal fixture from the benchmark: one property left out of one row (failed on 4.3.1)
{
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "delta-removed-field.json"), "utf8"));
  for (const make of Object.values(MODES)) {
    const c = new Client(make());
    for (const rows of fx.versions) c.call(rows);
  }
}

// jdogo_ctx diff between two versions with a removed property never returns a lossy patch
{
  const st = MODES.adaptive();
  const c = new Client(st);
  const v1 = base();
  c.call(v1);
  c.call(edit(v1, 2, (x) => without(x, "tag")));
  const handle = [...st.context.entries.keys()][0];
  const d = JSON.parse(interceptClientLine(st, callMsg(nextId++, "jdogo_ctx", { op: "diff", handle, fromVersion: 1, toVersion: 2 })));
  const text = d.result.content[0].text;
  assert.ok(!text.startsWith("JDogo Delta Sync [PATCH]"), "a removed property must not be shown as a patch");
  assert.ok(/snapshot/.test(text), "the reply points to op=snapshot");
}

// Restart with --context-dir and --session-id: the restored handle continues losslessly
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jdogo-delta-rt-"));
  const cfg = { lazyThresholdTokens: 10, lazyMinRows: 1, deltaSync: true, minChars: 10, contextDir: dir, sessionId: "rt" };
  const a = new ProxyState(defaultConfig(cfg));
  const c = new Client(a);
  const v1 = base();
  c.call(v1);
  const v2 = edit(v1, 1, (x) => ({ ...x, n: 1 }));
  c.call(v2);
  const handle = [...a.context.entries.keys()][0];
  const b = new ProxyState(defaultConfig(cfg));
  c.st = b;
  const desc = JSON.parse(interceptClientLine(b, callMsg(nextId++, "jdogo_ctx", { op: "describe", handle })));
  assert.ok(!desc.result.isError, "the handle is restored after a restart");
  c.call(edit(v2, 4, (x) => without(x, "tag")));
  c.call(edit(v2, 4, (x) => ({ ...without(x, "tag"), n: 5 })));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- randomized sequences

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function randomStep(rows, r, nextKey) {
  const out = rows.map((x) => ({ ...x, meta: JSON.parse(JSON.stringify(x.meta)) }));
  const ops = 1 + Math.floor(r() * 4);
  for (let k = 0; k < ops; k++) {
    const i = Math.floor(r() * out.length);
    const row = out[i];
    switch (Math.floor(r() * 12)) {
      case 0: delete row.tag; break;                               // value or null to missing
      case 1: row.tag = null; break;                               // to null
      case 2: row.tag = `t${Math.floor(r() * 9)}`; break;          // to value
      case 3: delete row.note; break;
      case 4: row.note = r() < 0.5 ? null : `n${Math.floor(r() * 99)}`; break;
      case 5: delete row.meta.labels; break;                       // nested removal
      case 6: row.meta.labels = { team: `team-${Math.floor(r() * 5)}` }; break;
      case 7: row.n = r() < 0.2 ? "n/a" : Math.floor(r() * 1000); break;
      case 8: row.list = r() < 0.3 ? [] : [Math.floor(r() * 9)]; break;
      case 9: out.splice(i, 1); break;                             // delete
      case 10: out.push({ ...base(1)[0], id: `R-${nextKey()}` }); break; // insert
      case 11: if (r() < 0.2) out.forEach((x) => { x.extra = Math.floor(r() * 3); }); break; // schema change
    }
  }
  return out;
}

let checked = 0;
const routeCount = {};
for (const [mode, make] of Object.entries(MODES)) {
  for (let seed = 1; seed <= 8; seed++) {
    const r = rng(seed * 7919);
    let key = 1000;
    const c = new Client(make());
    let rows = base(40);
    c.call(rows);
    for (let step = 0; step < 120; step++) {
      rows = r() < 0.15 ? rows : randomStep(rows, r, () => key++);
      try {
        c.call(rows);
      } catch (e) {
        e.message = `[${mode}] seed ${seed} step ${step}: ${e.message}`;
        throw e;
      }
      checked++;
    }
    for (const r of c.routes) routeCount[r] = (routeCount[r] || 0) + 1;
  }
}
// the random runs must exercise patches, not only full results
assert.ok(routeCount.patch > 300, `patches exercised: ${JSON.stringify(routeCount)}`);

console.log(`✓ delta round trip: ${Object.keys(CASES).length} cases × ${Object.keys(MODES).length} modes, the 4.3.1 fixture, diff with a removed property, restart, and ${checked} randomized steps (${JSON.stringify(routeCount)}) reconstruct the server's rows exactly`);
