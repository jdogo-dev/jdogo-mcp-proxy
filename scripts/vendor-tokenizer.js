// Copies the parts of js-tiktoken the proxy uses (the lite tokenizer and the o200k_base and cl100k_base
// encodings) into dist/vendor, so the published package does not depend on the whole js-tiktoken package
// (22 MB, every encoding). The code and data are unchanged; the proxy vectors check the counts.
const fs = require("fs");
const path = require("path");

// js-tiktoken's "exports" map does not expose package.json, so start from its exported lite entry (dist/lite.cjs).
const src = path.dirname(path.dirname(require.resolve("js-tiktoken/lite")));
const pkg = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
const out = path.join(__dirname, "..", "dist", "vendor", "js-tiktoken");
fs.mkdirSync(out, { recursive: true });

const files = { "lite.cjs": "dist/lite.cjs", "o200k_base.cjs": "dist/ranks/o200k_base.cjs", "cl100k_base.cjs": "dist/ranks/cl100k_base.cjs" };
for (const [to, from] of Object.entries(files)) fs.copyFileSync(path.join(src, from), path.join(out, to));

fs.writeFileSync(path.join(out, "LICENSE"),
`These files are copied unchanged from js-tiktoken ${pkg.version} (https://github.com/dqbd/tiktoken),
released under the MIT License (the licence file of that repository):

MIT License

Copyright (c) 2022 OpenAI, Shantanu Jain

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of
the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS
OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`);
console.log(`vendored js-tiktoken ${pkg.version}: ${Object.keys(files).join(", ")}`);
