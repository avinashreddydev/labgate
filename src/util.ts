import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline/promises";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);

export const ok = (text: string) => console.log(`${green("✓")} ${text}`);
export const warn = (text: string) => console.log(`${yellow("!")} ${text}`);
export const bad = (text: string) => console.log(`${red("✗")} ${text}`);
export const step = (text: string) => console.log(`${cyan("›")} ${text}`);

/** A failure the user can act on. Printed without a stack trace. */
export class Fail extends Error {}

/** Quote one word for a POSIX shell. */
export function quote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export const shellJoin = (words: string[]) => words.map(quote).join(" ");

/** Quote a remote path but let the remote shell expand a leading `~/`. */
export function remotePath(path: string): string {
  if (path === "~") return '"$HOME"';
  return path.startsWith("~/") ? `"$HOME"/${quote(path.slice(2))}` : quote(path);
}

export interface Captured {
  code: number;
  out: string;
  err: string;
}

/** Run a local program and capture its output. A missing program gives code 127. */
export function capture(program: string, args: string[], options: { input?: string; timeoutMs?: number } = {}): Captured {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    input: options.input,
    timeout: options.timeoutMs,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (result.error) return { code: 127, out: "", err: result.error.message };
  return { code: result.status ?? 1, out: result.stdout, err: result.stderr };
}

/** Run a local program attached to the terminal. */
export function run(program: string, args: string[]): number {
  const result = spawnSync(program, args, { stdio: "inherit" });
  if (result.error) throw new Fail(`${program}: ${result.error.message}`);
  return result.status ?? 1;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `probe` returns a value, or give up after `timeoutMs`. */
export async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, everyMs = 2000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() + everyMs > deadline) return undefined;
    await sleep(everyMs);
  }
}

export function tcpReachable(host: string, port: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function ask(question: string, fallback = ""): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await reader.question(fallback ? `${question} ${dim(`[${fallback}]`)} ` : `${question} `)).trim();
    return answer || fallback;
  } finally {
    reader.close();
  }
}

export async function confirm(question: string, assumeYes: boolean): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) throw new Fail(`${question} Needs a terminal to confirm, or pass --yes.`);
  return /^y(es)?$/i.test(await ask(`${question} [y/N]`));
}
