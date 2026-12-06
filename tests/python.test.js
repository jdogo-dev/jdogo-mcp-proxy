// Spec 2.4 rule 3.7: what the Python-literal reader accepts and refuses, the same cases as the Java proxy's
// PythonLiteralTest, so the two readers cannot drift apart.
const assert = require("assert");
const { pythonToJson } = require("../dist/python");

const accepted = [
  ["[{'id': 1, 'ok': True, 'no': False, 'gone': None}]", [{ id: 1, ok: true, no: false, gone: null }]],
  ["{'a': [1, -2, 0.5, 1e+16, 1.5e-07, -0.0], 'b': {}}", { a: [1, -2, 0.5, 1e16, 1.5e-7, -0], b: {} }],
  ["[\"O'Brien\", 'say \"hi\"']", ["O'Brien", 'say "hi"']],
  ["['Z\\xfcrich', '\\u20ac', '\\U0001f600', 'a\\tb\\nc\\\\d\\'e']", ["Zürich", "€", "😀", "a\tb\nc\\d'e"]],
  ["[\n  {'a': 1},\n  {'a': 2}\n]", [{ a: 1 }, { a: 2 }]],
];
for (const [py, want] of accepted) {
  const json = pythonToJson(py);
  assert.notStrictEqual(json, null, py);
  assert.deepStrictEqual(JSON.parse(json), want, py);
}
assert.strictEqual(pythonToJson("[123456789012345678901234567890]"), "[123456789012345678901234567890]");

const refused = [
  "[(1, 2)]", "[{1, 2}]", "{1: 'a'}", "{(1, 2): 'a'}", "[b'raw']", "[r'raw']", "[u'text']", "[f'x']",
  "[Decimal('1.5')]", "[datetime.date(2026, 12, 6)]", "[nan]", "[inf]", "[-inf]", "[1j]", "[1_000]", "[01]",
  "[1.]", "[.5]", "[+1]", "[- 1]", "[1, 2,]", "{'a': 1,}", "['a' 'b']", "['\\a']", "['\\0']", "['\\N{DASH}']",
  "['\\ud800']", "['\\U00110000']", "['line\nbreak']", "[True, true]", "[Nonesuch]", "[1] tail", "'top-level string'",
  "42", "", "[", "[1, [2, [3]]", "[{'a': 1}] [{'b': 2}]",
];
for (const py of refused) assert.strictEqual(pythonToJson(py), null, JSON.stringify(py));

assert.notStrictEqual(pythonToJson("[".repeat(64) + "]".repeat(64)), null);
assert.strictEqual(pythonToJson("[".repeat(70) + "]".repeat(70)), null);
console.log(`✓ Python literals: ${accepted.length + 1} read, ${refused.length} refused, depth bounded (same cases as Java)`);
