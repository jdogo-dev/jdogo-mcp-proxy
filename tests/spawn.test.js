// Windows command lines for cmd.exe: every argument stays one argument, whatever it contains.
const assert = require("assert");
const { quoteWindowsArg, windowsCommandLine } = require("../dist/spawn.js");

assert.strictEqual(quoteWindowsArg("plain"), '^"plain^"');
assert.strictEqual(quoteWindowsArg("a b"), '^"a^ b^"');
assert.strictEqual(quoteWindowsArg('say "hi"'), '^"say^ \\^"hi\\^"^"');
assert.strictEqual(quoteWindowsArg("x & del *"), '^"x^ ^&^ del^ ^*^"');
assert.strictEqual(quoteWindowsArg("trailing\\"), '^"trailing\\\\^"');
assert.strictEqual(quoteWindowsArg("%PATH%"), '^"^%PATH^%^"');
assert.strictEqual(windowsCommandLine("npx", ["-y", "server|evil"]), 'npx ^"-y^" ^"server^|evil^"');
// no metacharacter survives unescaped
for (const arg of ['a&b', 'a|b', 'a>b', 'a<b', 'a^b', '(a)', 'a"b', 'a%b%', 'a!b']) {
  const q = quoteWindowsArg(arg);
  assert.ok(!/(^|[^^])[&|<>()%!]/.test(q), `${arg} -> ${q}`);
}
console.log("✓ Windows command lines: quoted and escaped");
