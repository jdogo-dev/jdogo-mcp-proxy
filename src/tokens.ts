// Exact token counts, the same as the Java proxy's (jtokkit). Like jtokkit, text that spells a special token such as
// <|endoftext|> is refused (it throws), and the proxy then forwards the whole message unchanged.
// The tokenizer core and the two encodings are copied from js-tiktoken into dist/vendor at build time
// (scripts/vendor-tokenizer.js), so an install fetches about 3.4 MB instead of the whole 22 MB package.
import type { Tiktoken as TiktokenType, TiktokenBPE } from "js-tiktoken/lite";
const { Tiktoken } = require("./vendor/js-tiktoken/lite.cjs") as { Tiktoken: typeof TiktokenType };
const o200k_base = require("./vendor/js-tiktoken/o200k_base.cjs") as TiktokenBPE;
const cl100k_base = require("./vendor/js-tiktoken/cl100k_base.cjs") as TiktokenBPE;

let name = "o200k_base";
let enc: TiktokenType | undefined;

/** o200k_base (the default) or cl100k_base. */
export function setEncoding(encoding: string): void {
  if (encoding !== "o200k_base" && encoding !== "cl100k_base") throw new Error("Unsupported encoding: " + encoding);
  if (encoding !== name) enc = undefined;
  name = encoding;
}

export function countTokens(text: string): number {
  if (!text) return 0;
  enc ??= new Tiktoken(name === "cl100k_base" ? cl100k_base : o200k_base);
  return enc.encode(text).length;
}
