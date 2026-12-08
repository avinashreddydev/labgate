// SSH to a cluster over one shared connection, so cluster password and Duo prompts happen once.
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cluster } from "./config.ts";
import { capture, type Captured, Fail, run } from "./util.ts";

/** `user@host`, or the user's own `Host <name>` alias when no login name is configured. */
export function target(name: string, cluster: Cluster): string {
  if (cluster.user) return `${cluster.user}@${cluster.host}`;
  const resolved = capture("ssh", ["-G", name]).out;
  const hostname = /^hostname (.+)$/m.exec(resolved)?.[1];
  if (hostname && hostname !== name) return name;
  throw new Fail(`No login name for ${name}. Run: lg config set ${name}.user YOUR_USERNAME`);
}

function options(): string[] {
  return [
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${join(homedir(), ".ssh", "labgate-%C")}`,
    "-o", "ControlPersist=8h",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=10",
  ];
}

export function sshArgv(dest: string, command?: string, tty = false): string[] {
  return ["ssh", ...options(), ...(tty ? ["-t"] : []), dest, ...(command ? [command] : [])];
}

/** True when a shared connection to `dest` is already open. Makes no network connection. */
export function masterAlive(dest: string): boolean {
  return capture("ssh", [...options(), "-O", "check", dest]).code === 0;
}

export function closeMaster(dest: string): void {
  capture("ssh", [...options(), "-O", "exit", dest]);
}

/** Run a remote command attached to the terminal. Without a command, open a login shell. */
export function sshRun(dest: string, command?: string, tty = !command): number {
  const [program, ...args] = sshArgv(dest, command, tty);
  return run(program, args);
}

/** Run a remote command and capture its output. Prompts still reach the terminal through SSH. */
export function sshCapture(dest: string, command: string, input?: string): Captured {
  const [program, ...args] = sshArgv(dest, command);
  return capture(program, args, { input });
}
