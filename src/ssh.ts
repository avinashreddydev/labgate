// SSH to a cluster over one shared connection, so cluster password and Duo prompts happen once.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cluster } from "./config.ts";
import { capture, type Captured, Fail, run } from "./util.ts";

// Saved cluster passwords live in the macOS login Keychain, never in labgate's own files.
const KEYCHAIN_SERVICE = "labgate";
const ASKPASS = `#!/bin/sh
# Answers SSH password prompts from the macOS Keychain. Every other prompt (Duo, host keys) goes to the terminal.
case "$1" in
  *[Pp]assword*) exec /usr/bin/security find-generic-password -s ${KEYCHAIN_SERVICE} -a "$LABGATE_ASKPASS_ACCOUNT" -w ;;
esac
printf '%s' "$1" > /dev/tty
IFS= read -r reply < /dev/tty
printf '%s\n' "$reply"
`;

export function hasSavedPassword(name: string): boolean {
  return process.platform === "darwin" && capture("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).code === 0;
}

/** Ask for the password with the Keychain's own hidden prompt, so it never passes through labgate. */
export function savePassword(name: string): number {
  if (process.platform !== "darwin") throw new Fail("Saved passwords use the macOS Keychain");
  return run("security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-l", `labgate ${name}`, "-w"]);
}

export function clearPassword(name: string): boolean {
  return capture("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).code === 0;
}

/** Make later ssh calls answer this cluster's password prompt from the Keychain, when one is saved. */
function useSavedPassword(name: string): void {
  if (!hasSavedPassword(name)) return;
  const directory = process.env.LABGATE_HOME ?? join(homedir(), ".labgate");
  const script = join(directory, "askpass.sh");
  mkdirSync(directory, { recursive: true });
  writeFileSync(script, ASKPASS);
  chmodSync(script, 0o700);
  process.env.SSH_ASKPASS = script;
  process.env.SSH_ASKPASS_REQUIRE = "prefer";
  process.env.LABGATE_ASKPASS_ACCOUNT = name;
}

/** `user@host`, or the user's own `Host <name>` alias when no login name is configured. */
export function target(name: string, cluster: Cluster): string {
  useSavedPassword(name);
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
    // A dead link is noticed within a minute instead of hanging.
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    // One try with a saved password, so a stale one cannot lock the account.
    ...(process.env.LABGATE_ASKPASS_ACCOUNT ? ["-o", "NumberOfPasswordPrompts=1"] : []),
    // With no terminal and no saved password nobody can answer a prompt, so do not spend login attempts on it.
    ...(!process.env.LABGATE_ASKPASS_ACCOUNT && !process.stdin.isTTY ? ["-o", "BatchMode=yes"] : []),
  ];
}

export function sshArgv(dest: string, command?: string, tty = false): string[] {
  return ["ssh", ...options(), ...(tty ? ["-t"] : []), dest, ...(command ? [command] : [])];
}

/** True when a shared connection to `dest` is already open. Makes no network connection. */
export function masterAlive(dest: string): boolean {
  return capture("ssh", [...options(), "-O", "check", dest]).code === 0;
}

/**
 * Drop a shared connection that no longer answers, such as one left over from before the VPN dropped.
 * Returns true when a dead connection was removed.
 */
export function dropStaleMaster(dest: string): boolean {
  if (!masterAlive(dest)) return false;
  const [program, ...args] = sshArgv(dest, "true");
  if (capture(program, args, { timeoutMs: 8000 }).code === 0) return false;
  closeMaster(dest);
  return true;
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
