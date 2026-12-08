// Drive the official campus VPN clients on macOS.
//
// UF HiPerGator uses eduVPN, which installs a system VPN service that `scutil --nc` can read and stop.
// UCF uses Cisco Secure Client, whose `vpn` CLI reports state and disconnects.
// Both campuses sign in through browser SSO and MFA, so starting a session opens the client and waits
// for the user to approve it. Nothing here stores or types a password.
import { existsSync } from "node:fs";
import type { Campus } from "./config.ts";
import { capture, dim, Fail, ok, shellJoin, step, waitFor, warn } from "./util.ts";

export type VpnState = "connected" | "connecting" | "disconnected" | "missing";

export interface VpnStatus {
  state: VpnState;
  /** Why the client is unusable, or extra context for the user. */
  note?: string;
}

const EDUVPN_APP = "/Applications/eduVPN.app";
const CISCO_APP = "/Applications/Cisco/Cisco Secure Client.app";
const CISCO_CLI = "/opt/cisco/secureclient/bin/vpn";

export const CAMPUS_LABEL: Record<Campus, string> = {
  uf: "UF eduVPN",
  ucf: "UCF Cisco Secure Client",
};

function normalize(raw: string): VpnState {
  const value = raw.toLowerCase();
  if (value === "connected") return "connected";
  if (value === "connecting" || value === "reconnecting") return "connecting";
  return "disconnected";
}

/** Find the eduVPN service in `scutil --nc list` output. */
export function parseScutilList(out: string): { id: string; state: VpnState } | undefined {
  const match = /^\*?\s*\((\w+)\)\s+([0-9A-Fa-f-]{36})\s+VPN \(org\.eduvpn\.app[^)]*\)/m.exec(out);
  return match ? { id: match[2], state: normalize(match[1]) } : undefined;
}

/** eduVPN stores when the current authorization ends. Read only that field. */
export function parseSessionExpiry(out: string): Date | undefined {
  const match = /sessionExpiresAt\s*:\s*(\d+)/.exec(out);
  return match ? new Date(Number(match[1]) * 1000) : undefined;
}

/** The Cisco CLI prints several state lines while it attaches. The last one is current. */
export function parseCiscoState(out: string): VpnState | undefined {
  const states = [...out.matchAll(/>>\s*state:\s*(\w+)/g)].map((match) => match[1]);
  return states.length ? normalize(states[states.length - 1]) : undefined;
}

function eduvpnService() {
  return parseScutilList(capture("scutil", ["--nc", "list"]).out);
}

function eduvpnExpiry(id: string) {
  return parseSessionExpiry(capture("scutil", ["--nc", "show", id]).out);
}

export function status(campus: Campus): VpnStatus {
  if (process.platform !== "darwin") return { state: "missing", note: "VPN control needs macOS" };
  if (campus === "uf") {
    if (!existsSync(EDUVPN_APP)) return { state: "missing", note: "eduVPN is not installed. Get it from https://www.eduvpn.org/client-apps/" };
    const service = eduvpnService();
    if (!service) return { state: "disconnected", note: "eduVPN has no server yet. Add the University of Florida HiPerGator server in the app." };
    const expiry = eduvpnExpiry(service.id);
    if (!expiry) return { state: service.state };
    const when = expiry.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    return { state: service.state, note: expiry < new Date() ? `authorization ended ${when}, so the app will ask for browser sign-in` : `authorized until ${when}` };
  }
  if (!existsSync(CISCO_CLI)) return { state: "missing", note: "Cisco Secure Client is not installed. Get it from https://secure.vpn.ucf.edu/" };
  const result = capture(CISCO_CLI, ["state"], { timeoutMs: 15000 });
  const state = parseCiscoState(result.out);
  return state ? { state } : { state: "disconnected", note: "the Cisco agent did not report a state" };
}

/** The local commands `up` and `down` run, for `--dry-run`. */
export function plan(campus: Campus, action: "up" | "down", gateway: string): string[] {
  if (campus === "uf") {
    return action === "up"
      ? ["scutil --nc start <eduVPN service>", shellJoin(["open", "-a", EDUVPN_APP]), "scutil --nc status <eduVPN service>   # until Connected"]
      : ["scutil --nc stop <eduVPN service>"];
  }
  return action === "up"
    ? [shellJoin(["open", "-a", CISCO_APP]), `${CISCO_CLI} state   # until Connected to ${gateway}`]
    : [`${CISCO_CLI} disconnect`];
}

export interface UpOptions {
  gateway: string;
  timeoutSeconds: number;
  dryRun: boolean;
}

/**
 * Bring the campus VPN up, waiting for the user to finish SSO in the official client.
 * Returns true when a new tunnel was started, which means older SSH connections through it are dead.
 */
export async function up(campus: Campus, options: UpOptions): Promise<boolean> {
  const label = CAMPUS_LABEL[campus];
  if (options.dryRun) {
    for (const line of plan(campus, "up", options.gateway)) console.log(line);
    return false;
  }
  const current = status(campus);
  if (current.state === "missing") throw new Fail(current.note!);
  if (current.state === "connected") {
    ok(`${label} is connected`);
    return false;
  }
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) {
      // Works when the app allows outside starts. Current eduVPN builds refuse it, and then the app opens.
      capture("scutil", ["--nc", "start", service.id]);
      const started = await waitFor(() => (status("uf").state !== "disconnected" ? true : undefined), 4000, 1000);
      if (!started) capture("open", ["-a", EDUVPN_APP]);
    } else {
      capture("open", ["-a", EDUVPN_APP]);
    }
    step(`${label}: turn the connection on in the eduVPN window${current.note ? ` (${current.note})` : ""}`);
    console.log(dim("  Federated users pick their home institution on the sign-in page, then approve the session."));
  } else {
    capture("open", ["-a", existsSync(CISCO_APP) ? CISCO_APP : "Cisco Secure Client"]);
    step(`${label}: press Connect for ${options.gateway} and finish UCF sign-in and MFA`);
  }
  step(`Waiting up to ${options.timeoutSeconds}s for the tunnel…`);
  const connected = await waitFor(() => (status(campus).state === "connected" ? true : undefined), options.timeoutSeconds * 1000);
  if (!connected) throw new Fail(`${label} did not connect within ${options.timeoutSeconds}s. Finish sign-in in the client and run the command again.`);
  ok(`${label} is connected`);
  return true;
}

export function down(campus: Campus, options: { gateway: string; dryRun: boolean }): void {
  const label = CAMPUS_LABEL[campus];
  if (options.dryRun) {
    for (const line of plan(campus, "down", options.gateway)) console.log(line);
    return;
  }
  const current = status(campus);
  if (current.state === "missing") throw new Fail(current.note!);
  if (current.state === "disconnected") {
    ok(`${label} is already disconnected`);
    return;
  }
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) capture("scutil", ["--nc", "stop", service.id]);
  } else {
    capture(CISCO_CLI, ["disconnect"], { timeoutMs: 30000 });
  }
  if (status(campus).state === "disconnected") ok(`${label} disconnected`);
  else warn(`${label} is still up. Disconnect it in the client.`);
}
