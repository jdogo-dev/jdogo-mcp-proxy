// Answers the oracle's queries with the lens, for duckdb_joins.py: reads a manifest of seed folders and queries,
// prints one JSON object per line: {seed, name, value, verified, extra}.
"use strict";
const fs = require("fs");
const { Lens, parseLensArgs } = require("../../dist/lens");

const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const { seed, dir, tables, queries } of manifest) {
  const L = new Lens(parseLensArgs(["--root", dir]));
  const opened = L.call("lens_open", { paths: tables });
  const handle = /ctx_[0-9a-f]{16}/.exec(opened.text)?.[0];
  for (const { name, expr } of queries) {
    if (!handle) { console.log(JSON.stringify({ seed, name, error: opened.text })); continue; }
    const r = L.call("jdogo_ctx", { op: "query", handle, expr });
    if (r.isError) { console.log(JSON.stringify({ seed, name, error: r.text })); continue; }
    const o = JSON.parse(r.text);
    console.log(JSON.stringify({ seed, name, value: o.value, verified: o.verified, groups: o.groups, totals: o.totals, rows_in_duplicates: o.rows_in_duplicates }));
  }
}
