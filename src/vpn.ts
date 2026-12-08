// Drive the official campus VPN clients on macOS.
//
// UF HiPerGator uses eduVPN, which installs a system VPN service that `scutil --nc` can read and stop.
// UCF uses Cisco Secure Client, whose `vpn` CLI reports state and disconnects.
// Both campuses sign in through SSO and MFA, so starting a session opens the client and waits for the
// user to approve it.
//
// UCF has a second path with no sign-in window: when a VPN password is saved in the Keychain, labgate
// signs in to Microsoft itself (see sso.ts) and opens the tunnel with openconnect.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Campus } from "./config.ts";
import { hasSavedPassword, readSecret, UCF_VPN_ACCOUNT, UCF_VPN_SESSION, writeSecret } from "./keychain.ts";
import { CLIENT_AGENT, CLIENT_VERSION_STRING, Jar, sessionCookie } from "./sso.ts";
import { capture, dim, Fail, ok, run, shellJoin, step, waitFor, warn } from "./util.ts";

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
  ucf: "UCF VPN",
};

export function openconnectPath(): string | undefined {
  return ["/opt/homebrew/bin/openconnect", "/usr/local/bin/openconnect"].find((path) => existsSync(path));
}

export function ocproxyPath(): string | undefined {
  return ["/opt/homebrew/bin/ocproxy", "/usr/local/bin/ocproxy"].find((path) => existsSync(path));
}

/** Loopback port of the SOCKS proxy that carries SSH in proxy mode. */
export const PROXY_PORT = 11080;

const pidFile = () => join(process.env.LABGATE_HOME ?? join(homedir(), ".labgate"), "ucf-openconnect.pid");

/** The openconnect process labgate started, if it is still running. */
function tunnelPid(): number | undefined {
  return tunnel()?.pid;
}

function tunnel(): { pid: number; proxy: boolean } | undefined {
  let pid: number;
  try {
    pid = Number(readFileSync(pidFile(), "utf8").trim());
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  const command = capture("ps", ["-p", String(pid), "-o", "command="]).out;
  return /openconnect/.test(command) ? { pid, proxy: command.includes("--script-tun") } : undefined;
}

/**
 * `ocproxy` set: openconnect runs as the user and hands the tunnel to ocproxy, which serves it as a
 * loopback SOCKS proxy. Nothing on the Mac is rerouted. Unset: a system-wide tunnel, run under sudo.
 */
function openconnectArgv(program: string, gateway: string, ocproxy?: string): string[] {
  return [
    program, "--protocol=anyconnect", "--cookie-on-stdin", "--background", "--quiet", "--syslog", `--pid-file=${pidFile()}`,
    ...(ocproxy ? ["--script-tun", "--script", `${ocproxy} -D ${PROXY_PORT} -k 30`] : []),
    `--useragent=${CLIENT_AGENT}`, `--version-string=${CLIENT_VERSION_STRING}`, "--os=mac-intel", `https://${gateway}`,
  ];
}

/** The ProxyCommand that sends SSH through the UCF proxy, when a proxy-mode session is running. */
export function sshProxyCommand(campus: Campus): string | undefined {
  return campus === "ucf" && tunnel()?.proxy ? `/usr/bin/nc -X 5 -x 127.0.0.1:${PROXY_PORT} %h %p` : undefined;
}

/** Whether `host:port` answers through the UCF proxy. */
export function proxyReachable(host: string, port: number): boolean {
  return capture("/usr/bin/nc", ["-z", "-X", "5", "-x", `127.0.0.1:${PROXY_PORT}`, host, String(port)], { timeoutMs: 8000 }).code === 0;
}

/** How UCF sign-in is set up. `useClient` forces the Cisco window. */
export interface UcfSignIn {
  user: string;
  group: string;
  mode: "tunnel" | "proxy";
  useClient: boolean;
}

/** True when UCF sign-in runs in the terminal: a VPN password is saved and the Cisco window was not asked for. */
export function terminalSignIn(ucf: UcfSignIn | undefined): ucf is UcfSignIn {
  return !!ucf && !ucf.useClient && hasSavedPassword(UCF_VPN_ACCOUNT);
}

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
  const running = tunnel();
  if (running) return { state: "connected", note: running.proxy ? `openconnect, SSH only through a proxy on 127.0.0.1:${PROXY_PORT}` : "openconnect" };
  if (!existsSync(CISCO_CLI)) {
    if (openconnectPath()) return { state: "disconnected", note: "openconnect" };
    return { state: "missing", note: "Cisco Secure Client is not installed. Get it from https://secure.vpn.ucf.edu/" };
  }
  const result = capture(CISCO_CLI, ["state"], { timeoutMs: 15000 });
  const state = parseCiscoState(result.out);
  return state ? { state, note: "Cisco Secure Client" } : { state: "disconnected", note: "the Cisco agent did not report a state" };
}

/** The local commands `up` and `down` run, for `--dry-run`. */
export function plan(campus: Campus, action: "up" | "down", gateway: string, ucf?: UcfSignIn): string[] {
  if (campus === "uf") {
    return action === "up"
      ? ["scutil --nc start <eduVPN service>", shellJoin(["open", "-a", EDUVPN_APP]), "scutil --nc status <eduVPN service>   # until Connected"]
      : ["scutil --nc stop <eduVPN service>"];
  }
  if (action === "up" && terminalSignIn(ucf)) {
    const signIn = `# sign in to Microsoft as ${ucf.user || "ucfVpnUser"}: password from the Keychain, MFA on your phone`;
    const program = openconnectPath() ?? "openconnect";
    return ucf.mode === "proxy"
      ? [signIn, shellJoin(openconnectArgv(program, gateway, ocproxyPath() ?? "ocproxy"))]
      : ["sudo -v", signIn, shellJoin(["sudo", ...openconnectArgv(program, gateway)])];
  }
  return action === "up"
    ? [shellJoin(["open", "-a", CISCO_APP]), `${CISCO_CLI} state   # until Connected to ${gateway}`]
    : ["kill -INT <openconnect pid>   # when lg opened the tunnel, with sudo in tunnel mode", `${CISCO_CLI} disconnect`];
}

export interface UpOptions {
  gateway: string;
  timeoutSeconds: number;
  dryRun: boolean;
  ucf?: UcfSignIn;
}

/** Sign in to UCF from the terminal and open the tunnel with openconnect. */
async function terminalUp(ucf: UcfSignIn, options: UpOptions): Promise<void> {
  const label = CAMPUS_LABEL.ucf;
  const program = openconnectPath();
  if (!program) throw new Fail("Terminal sign-in needs openconnect. Install it with: brew install openconnect");
  if (!ucf.user) throw new Fail("Set your UCF sign-in name first: lg config set ucfVpnUser NID@ucf.edu");
  const ocproxy = ucf.mode === "proxy" ? ocproxyPath() : undefined;
  if (ucf.mode === "proxy") {
    if (!ocproxy) throw new Fail("Proxy mode needs ocproxy. Install it with: brew install ocproxy");
    if (capture("/usr/bin/nc", ["-z", "127.0.0.1", String(PROXY_PORT)], { timeoutMs: 3000 }).code === 0) {
      throw new Fail(`Port ${PROXY_PORT} on this Mac is already in use, so the SSH proxy cannot start there`);
    }
  } else {
    // sudo comes first, so nothing waits between the MFA approval and the tunnel.
    step(`${label}: openconnect needs sudo to create the tunnel. Your Mac password may be asked for.`);
    if (run("sudo", ["-v"]) !== 0) throw new Fail("sudo was not authorized, so the tunnel was not opened");
  }

  const jar = new Jar();
  const saved = readSecret(UCF_VPN_SESSION);
  if (saved) jar.importSession(saved);
  step(`${label}: signing in to Microsoft as ${ucf.user}`);
  const cookie = await sessionCookie({
    gateway: options.gateway,
    group: ucf.group,
    user: ucf.user,
    timeoutSeconds: options.timeoutSeconds,
    jar,
    password: () => {
      const password = readSecret(UCF_VPN_ACCOUNT);
      if (!password) throw new Fail("The saved UCF VPN password could not be read from the Keychain. Save it again: lg password set ucf");
      return password;
    },
  });
  const session = jar.exportSession();
  if (session) writeSecret(UCF_VPN_SESSION, session);

  mkdirSync(dirname(pidFile()), { recursive: true });
  const [first, ...argv] = ocproxy ? openconnectArgv(program, options.gateway, ocproxy) : ["sudo", ...openconnectArgv(program, options.gateway)];
  const result = spawnSync(first, argv, { input: `${cookie}\n`, stdio: ["pipe", "inherit", "inherit"] });
  if (result.error || result.status !== 0) throw new Fail(`openconnect could not open the tunnel${result.error ? `: ${result.error.message}` : ` (exit ${result.status})`}`);
  const running = await waitFor(() => (tunnelPid() ? true : undefined), 15000, 500);
  if (!running) throw new Fail("openconnect started but the tunnel is not running. See: log show --last 2m --predicate 'process == \"openconnect\"'");
}

/**
 * Bring the campus VPN up, waiting for the user to finish SSO in the official client.
 * Returns true when a new tunnel was started, which means older SSH connections through it are dead.
 */
export async function up(campus: Campus, options: UpOptions): Promise<boolean> {
  const label = CAMPUS_LABEL[campus];
  if (options.dryRun) {
    for (const line of plan(campus, "up", options.gateway, options.ucf)) console.log(line);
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
  } else if (terminalSignIn(options.ucf)) {
    await terminalUp(options.ucf, options);
    ok(`${label} is connected`);
    return true;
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
  const pid = campus === "ucf" ? tunnelPid() : undefined;
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) capture("scutil", ["--nc", "stop", service.id]);
  } else if (pid) {
    // An interrupt makes openconnect log the session off at the gateway before it exits.
    try {
      process.kill(pid, "SIGINT");
    } catch {
      // In tunnel mode openconnect runs as root.
      step(`${label}: stopping openconnect needs sudo`);
      run("sudo", ["kill", "-INT", String(pid)]);
    }
    for (let wait = 0; wait < 20 && tunnelPid(); wait++) capture("sleep", ["0.5"]);
  } else {
    capture(CISCO_CLI, ["disconnect"], { timeoutMs: 30000 });
  }
  if (status(campus).state === "disconnected") ok(`${label} disconnected`);
  else warn(`${label} is still up. Disconnect it in the client.`);
}
