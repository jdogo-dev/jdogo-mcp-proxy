// Shared by the framework tests: raw JSON-RPC calls to the proxy (no framework), the expected balance, and processes.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DATA, PROXY } from "../servers.js";

export const PATHS = { invoices: "invoices.csv", payments: "payments.csv" };
export const BALANCE_QUERY =
  "sum(invoices.amount - payments.amount) from invoices left join totals(payments) on payments.invoice_id = invoices.id";

/** Calls tools on the proxy over raw JSON-RPC and returns each result. */
export async function direct(args, calls) {
  const p = spawn(PROXY[0], [...PROXY.slice(1), ...args], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  readline.createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.id !== undefined && waiting.has(m.id)) waiting.get(m.id)(m);
  });
  const ask = (id, method, params) => new Promise((res) => {
    waiting.set(id, res);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await ask(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "direct", version: "1" } });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const out = [];
  for (const [i, [name, a]] of calls.entries()) out.push((await ask(i + 1, "tools/call", { name, arguments: a })).result);
  p.stdin.end();
  await new Promise((res) => p.on("exit", res));
  return out;
}

/** The outstanding balance in cents, computed from the CSV files. */
export function expectedBalanceCents() {
  const rows = (f) => fs.readFileSync(path.join(DATA, f), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
  const cents = (s) => Math.round(Number(s) * 100);
  const paid = new Map();
  for (const [, inv, amt] of rows("payments.csv")) paid.set(inv, (paid.get(inv) ?? 0) + cents(amt));
  return rows("invoices.csv").reduce((t, [id, , amt]) => t + cents(amt) - (paid.get(id) ?? 0), 0);
}

/** The JSON answer in a lens text (after the handle card, when there is one). */
export function answerJson(text) {
  const i = text.indexOf("\n{");
  return JSON.parse(i >= 0 ? text.slice(i + 1) : text);
}

export const handleIn = (text) => /ctx_[0-9a-f]{16}/.exec(text)[0];

/** Processes whose command line contains marker (Linux: /proc). */
export function pidsWith(marker) {
  return fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).filter((d) => {
    try { return fs.readFileSync(`/proc/${d}/cmdline`, "utf8").includes(marker); } catch { return false; }
  });
}

export async function gone(marker, ms = 20_000) {
  const end = Date.now() + ms;
  while (pidsWith(marker).length && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  return pidsWith(marker);
}
