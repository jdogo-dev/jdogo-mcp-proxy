import { spawn, ChildProcess } from "child_process";

// cmd.exe treats these specially; inside a command line they are escaped with '^'.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** One argument for cmd.exe: quoted for the C runtime's parser, then every cmd.exe metacharacter escaped. */
export function quoteWindowsArg(arg: string): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  a = `"${a}"`;
  return a.replace(CMD_META, "^$1");
}

/** The command line passed to `cmd.exe /d /s /c`: every part quoted and escaped, so no argument is re-parsed as cmd syntax. */
export function windowsCommandLine(cmd: string, args: string[]): string {
  const exe = cmd.replace(CMD_META, "^$1");
  return [exe, ...args.map(quoteWindowsArg)].join(" ");
}

/**
 * Starts the MCP server without a shell on POSIX. On Windows, `.cmd` and `.bat` launchers (npx, uvx) need
 * cmd.exe, so the server runs through `cmd.exe /d /s /c` with each argument quoted and escaped:
 * a space, a quote or `&` in an argument stays part of that argument instead of becoming a new command.
 */
export function spawnServer(cmd: string, args: string[]): ChildProcess {
  const stdio: ["pipe", "pipe", "inherit"] = ["pipe", "pipe", "inherit"];
  if (process.platform !== "win32") return spawn(cmd, args, { stdio, shell: false });
  const line = windowsCommandLine(cmd, args);
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
    stdio, shell: false, windowsVerbatimArguments: true,
  });
}
