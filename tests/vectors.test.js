// Replays every session in tests/fixtures/mcp_proxy_vectors.json (a copy of jdogo-spec fixtures/mcp_proxy_vectors.json
// at spec commit 89e5317, spec 2.4): each server message must come out
// byte for byte as the Java reference wrote it, and the counters must match at the end.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const P = require("../dist/proxy.js");

const file = path.join(__dirname, "fixtures", "mcp_proxy_vectors.json");
const V = JSON.parse(fs.readFileSync(file, "utf8"));
const bytes = (step, name) => (step[name] !== undefined ? Buffer.from(step[name], "utf8") : Buffer.from(step[name + "Base64"], "base64"));

let failures = 0;
for (const c of V.cases) {
  const o = c.config || {};
  const cfg = P.defaultConfig({
    minChars: o.minChars ?? 400, exclude: new Set(o.exclude || []), dryRun: !!o.dryRun, sessionNote: o.sessionNote ?? true, endMark: !!o.endMark, maxResultChars: o.maxResultChars ?? 0,
    maxFrameBytes: o.maxFrameBytes ?? P.DEFAULT_MAX_FRAME_BYTES, maxBlockChars: o.maxBlockChars ?? P.DEFAULT_MAX_BLOCK_CHARS,
    maxPendingCalls: o.maxPendingCalls ?? P.DEFAULT_MAX_PENDING_CALLS, pendingTtlMillis: o.pendingTtlMillis ?? P.DEFAULT_PENDING_TTL_MILLIS,
    mode: o.mode === "compact" ? "compact" : "readable",
  });
  let now = 0;
  const st = new P.ProxyState(cfg, () => now);
  try {
    c.steps.forEach((s, k) => {
      now = s.atMillis;
      const msg = bytes(s, "message");
      const oversized = msg.length > cfg.maxFrameBytes;
      if (s.from === "client") {
        if (!oversized) P.trackClientMessage(st, msg);
        return;
      }
      let out;
      if (oversized) { st.oversizedFrames++; out = msg; } else out = P.rewriteServerMessage(st, msg);
      const want = bytes(s, "expected");
      assert.ok(Buffer.compare(Buffer.from(out), want) === 0,
        `step ${k}: bytes differ\n   got: ${Buffer.from(out).toString("utf8").slice(0, 300)}\n  want: ${want.toString("utf8").slice(0, 300)}`);
    });
    const t = {};
    for (const [name, s] of [...st.tools.entries()].sort()) t[name] = { ...s };
    const got = { droppedCalls: st.droppedCalls, expiredCalls: st.expiredCalls, cancelledCalls: st.cancelledCalls,
      oversizedFrames: st.oversizedFrames, oversizedBlocks: st.oversizedBlocks, tools: t };
    assert.deepStrictEqual(got, c.counters, "counters differ");
  } catch (e) {
    failures++;
    console.log(`FAIL ${c.name}: ${e.message.split("\n").slice(0, 3).join(" | ")}`);
  }
}
console.log(`${V.cases.length - failures} of ${V.cases.length} proxy sessions match the Java reference byte for byte`);
process.exit(failures ? 1 : 0);
