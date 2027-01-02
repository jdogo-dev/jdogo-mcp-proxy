"""Shared by the Python framework tests: the proxy command, the demo data, raw JSON-RPC calls to the proxy (no
framework) for comparison, the expected balance, and process checks."""
import csv
import json
import os
import shlex
import subprocess
from decimal import Decimal
from pathlib import Path

SHARED = Path(__file__).resolve().parent
DATA = SHARED / "data"
DEMO_SERVER = SHARED / "demo_server.js"
# The proxy command: the published package by default; CI sets JDOGO_PROXY to this repository's build.
PROXY = shlex.split(os.environ.get("JDOGO_PROXY", "npx -y @jdogo/mcp-proxy"))
PATHS = {"invoices": "invoices.csv", "payments": "payments.csv"}
BALANCE_QUERY = ("sum(invoices.amount - payments.amount) from invoices left join totals(payments) "
                 "on payments.invoice_id = invoices.id")


def orders_cmd(server: Path = DEMO_SERVER) -> list[str]:
    """The demo server wrapped by the proxy."""
    return [*PROXY, "--", "node", str(server)]


def lens_cmd(*extra: str) -> list[str]:
    """The proxy's lens server over the demo data."""
    return [*PROXY, "lens", "--root", str(DATA), *extra]


def direct(cmd: list[str], calls: list[tuple[str, dict]]) -> list[dict]:
    """Calls tools on the proxy over raw JSON-RPC and returns each result."""
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    out: dict[int, dict] = {}

    def send(m):
        p.stdin.write(json.dumps({"jsonrpc": "2.0", **m}) + "\n")
        p.stdin.flush()

    def wait(i):
        while i not in out:
            m = json.loads(p.stdout.readline())
            if "id" in m:
                out[m["id"]] = m

    send({"id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                                       "clientInfo": {"name": "direct", "version": "1"}}})
    wait(0)
    send({"method": "notifications/initialized"})
    results = []
    for i, (name, args) in enumerate(calls, 1):
        send({"id": i, "method": "tools/call", "params": {"name": name, "arguments": args}})
        wait(i)
        results.append(out[i]["result"])
    p.stdin.close()
    p.wait(timeout=20)
    return results


def expected_balance() -> Decimal:
    inv = {r["id"]: Decimal(r["amount"]) for r in csv.DictReader(open(DATA / "invoices.csv"))}
    paid: dict[str, Decimal] = {}
    for r in csv.DictReader(open(DATA / "payments.csv")):
        paid[r["invoice_id"]] = paid.get(r["invoice_id"], Decimal(0)) + Decimal(r["amount"])
    return sum((a - paid.get(k, Decimal(0)) for k, a in inv.items()), Decimal(0))


def answer_json(text: str) -> dict:
    """The JSON answer in a lens text: the first JSON object, after the handle card when there is one, and before
    the one-line summary ("Answer: ...") that may follow it."""
    start = 0 if text.startswith("{") else text.index("\n{") + 1
    return json.JSONDecoder().raw_decode(text, start)[0]


def handle_in(text: str) -> str:
    start = text.index("ctx_")
    return text[start:start + 20]


def pids_with(marker: str) -> list[int]:
    """Processes whose command line contains marker (Linux: /proc)."""
    found = []
    for d in Path("/proc").iterdir():
        if d.name.isdigit():
            try:
                if marker in (d / "cmdline").read_bytes().decode(errors="replace"):
                    found.append(int(d.name))
            except OSError:
                pass
    return found
