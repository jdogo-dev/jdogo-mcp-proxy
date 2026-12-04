// Exact token counts, the same as the Java proxy's (jtokkit). Like jtokkit, text that spells a special token such as
// <|endoftext|> is refused (it throws), and the proxy then forwards the whole message unchanged.
import { Tiktoken } from "js-tiktoken/lite";
import o200k_base from "js-tiktoken/ranks/o200k_base";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

let name = "o200k_base";
let enc: Tiktoken | undefined;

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
