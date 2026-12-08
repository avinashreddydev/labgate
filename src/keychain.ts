// Secrets live in the macOS login Keychain, never in labgate's own files.
import { capture, Fail, run } from "./util.ts";

export const KEYCHAIN_SERVICE = "labgate";

/** Keychain account for the UCF VPN sign-in password, and for the Microsoft session that follows it. */
export const UCF_VPN_ACCOUNT = "vpn-ucf";
export const UCF_VPN_SESSION = "vpn-ucf-session";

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

export function readSecret(name: string): string | undefined {
  const result = capture("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
  return result.code === 0 ? result.out.replace(/\n$/, "") : undefined;
}

/**
 * Store a value labgate produced itself. It goes to `security` on standard input, so it never shows
 * in the process list. Returns false for values the `security` command line cannot carry.
 */
export function writeSecret(name: string, value: string): boolean {
  if (process.platform !== "darwin" || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value)) return false;
  const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -l "labgate ${name}" -w "${value}"\n`;
  return capture("security", ["-i"], { input: command }).code === 0;
}
