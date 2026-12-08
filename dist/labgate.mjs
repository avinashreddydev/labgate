#!/usr/bin/env node

// src/cli.ts
import { existsSync as existsSync3, readFileSync as readFileSync2 } from "node:fs";

// src/config.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// src/util.ts
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline/promises";
var useColor = process.stdout.isTTY && !process.env.NO_COLOR;
var paint = (code) => (text) => useColor ? `\x1B[${code}m${text}\x1B[0m` : text;
var bold = paint(1);
var dim = paint(2);
var red = paint(31);
var green = paint(32);
var yellow = paint(33);
var cyan = paint(36);
var ok = (text) => console.log(`${green("\u2713")} ${text}`);
var warn = (text) => console.log(`${yellow("!")} ${text}`);
var bad = (text) => console.log(`${red("\u2717")} ${text}`);
var step = (text) => console.log(`${cyan("\u203A")} ${text}`);
var Fail = class extends Error {
};
function quote(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}
var shellJoin = (words) => words.map(quote).join(" ");
function remotePath(path) {
  if (path === "~") return '"$HOME"';
  return path.startsWith("~/") ? `"$HOME"/${quote(path.slice(2))}` : quote(path);
}
function capture(program, args, options2 = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    input: options2.input,
    timeout: options2.timeoutMs,
    stdio: [options2.input === void 0 ? "ignore" : "pipe", "pipe", "pipe"]
  });
  if (result.error) return { code: 127, out: "", err: result.error.message };
  return { code: result.status ?? 1, out: result.stdout, err: result.stderr };
}
function run(program, args) {
  const result = spawnSync(program, args, { stdio: "inherit" });
  if (result.error) throw new Fail(`${program}: ${result.error.message}`);
  return result.status ?? 1;
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(probe, timeoutMs, everyMs = 2e3) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    const value = await probe();
    if (value !== void 0) return value;
    if (Date.now() + everyMs > deadline) return void 0;
    await sleep(everyMs);
  }
}
function tcpReachable(host, port, timeoutMs = 4e3) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
async function ask(question, fallback = "") {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await reader.question(fallback ? `${question} ${dim(`[${fallback}]`)} ` : `${question} `)).trim();
    return answer || fallback;
  } finally {
    reader.close();
  }
}
async function confirm(question, assumeYes) {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) throw new Fail(`${question} Needs a terminal to confirm, or pass --yes.`);
  return /^y(es)?$/i.test(await ask(`${question} [y/N]`));
}

// src/config.ts
var cluster = (vpn, host) => ({
  vpn,
  host,
  user: "",
  recipesDir: "~/ModelRecipes",
  python: "python3",
  prelude: ""
});
var DEFAULTS = {
  clusters: {
    hpg: cluster("uf", "hpg.rc.ufl.edu"),
    newton: cluster("ucf", "newton.ist.ucf.edu"),
    eustis: cluster("ucf", "eustis.eecs.ucf.edu")
  },
  ucfVpnHost: "secure.vpn.ucf.edu"
};
var configPath = () => process.env.LABGATE_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "labgate", "config.json");
function loadConfig() {
  const path = configPath();
  if (!existsSync(path)) return structuredClone(DEFAULTS);
  let saved;
  try {
    saved = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Fail(`Cannot read ${path}: ${error.message}`);
  }
  const config2 = structuredClone(DEFAULTS);
  config2.ucfVpnHost = saved.ucfVpnHost ?? config2.ucfVpnHost;
  for (const [name, value] of Object.entries(saved.clusters ?? {})) {
    config2.clusters[name] = { ...config2.clusters[name] ?? cluster("ucf", ""), ...value };
  }
  return config2;
}
function saveConfig(config2) {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config2, null, 2)}
`, { mode: 384 });
}
function getCluster(config2, name) {
  const names = Object.keys(config2.clusters).join(", ");
  if (!name) throw new Fail(`Name a cluster: ${names}`);
  const found = config2.clusters[name];
  if (!found) throw new Fail(`Unknown cluster "${name}". Known: ${names}`);
  return found;
}
function setKey(config2, key, value) {
  if (key === "ucfVpnHost") {
    config2.ucfVpnHost = value;
    return;
  }
  const [name, field] = key.split(".");
  const fields = ["vpn", "host", "user", "recipesDir", "python", "prelude"];
  if (!name || !field || !fields.includes(field)) {
    throw new Fail(`Use CLUSTER.FIELD with one of: ${fields.join(", ")}; or ucfVpnHost`);
  }
  if (field === "vpn" && value !== "uf" && value !== "ucf") throw new Fail("vpn must be uf or ucf");
  const target2 = config2.clusters[name] ??= cluster("ucf", "");
  target2[field] = value;
}

// src/ssh.ts
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
function target(name, cluster2) {
  if (cluster2.user) return `${cluster2.user}@${cluster2.host}`;
  const resolved = capture("ssh", ["-G", name]).out;
  const hostname = /^hostname (.+)$/m.exec(resolved)?.[1];
  if (hostname && hostname !== name) return name;
  throw new Fail(`No login name for ${name}. Run: lg config set ${name}.user YOUR_USERNAME`);
}
function options() {
  return [
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPath=${join2(homedir2(), ".ssh", "labgate-%C")}`,
    "-o",
    "ControlPersist=8h",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=10"
  ];
}
function sshArgv(dest, command, tty = false) {
  return ["ssh", ...options(), ...tty ? ["-t"] : [], dest, ...command ? [command] : []];
}
function masterAlive(dest) {
  return capture("ssh", [...options(), "-O", "check", dest]).code === 0;
}
function closeMaster(dest) {
  capture("ssh", [...options(), "-O", "exit", dest]);
}
function sshRun(dest, command, tty = !command) {
  const [program, ...args] = sshArgv(dest, command, tty);
  return run(program, args);
}
function sshCapture(dest, command, input) {
  const [program, ...args] = sshArgv(dest, command);
  return capture(program, args, { input });
}

// src/vpn.ts
import { existsSync as existsSync2 } from "node:fs";
var EDUVPN_APP = "/Applications/eduVPN.app";
var CISCO_APP = "/Applications/Cisco/Cisco Secure Client.app";
var CISCO_CLI = "/opt/cisco/secureclient/bin/vpn";
var CAMPUS_LABEL = {
  uf: "UF eduVPN",
  ucf: "UCF Cisco Secure Client"
};
function normalize(raw) {
  const value = raw.toLowerCase();
  if (value === "connected") return "connected";
  if (value === "connecting" || value === "reconnecting") return "connecting";
  return "disconnected";
}
function parseScutilList(out) {
  const match = /^\*?\s*\((\w+)\)\s+([0-9A-Fa-f-]{36})\s+VPN \(org\.eduvpn\.app[^)]*\)/m.exec(out);
  return match ? { id: match[2], state: normalize(match[1]) } : void 0;
}
function parseSessionExpiry(out) {
  const match = /sessionExpiresAt\s*:\s*(\d+)/.exec(out);
  return match ? new Date(Number(match[1]) * 1e3) : void 0;
}
function parseCiscoState(out) {
  const states = [...out.matchAll(/>>\s*state:\s*(\w+)/g)].map((match) => match[1]);
  return states.length ? normalize(states[states.length - 1]) : void 0;
}
function eduvpnService() {
  return parseScutilList(capture("scutil", ["--nc", "list"]).out);
}
function eduvpnExpiry(id) {
  return parseSessionExpiry(capture("scutil", ["--nc", "show", id]).out);
}
function status(campus) {
  if (process.platform !== "darwin") return { state: "missing", note: "VPN control needs macOS" };
  if (campus === "uf") {
    if (!existsSync2(EDUVPN_APP)) return { state: "missing", note: "eduVPN is not installed. Get it from https://www.eduvpn.org/client-apps/" };
    const service = eduvpnService();
    if (!service) return { state: "disconnected", note: "eduVPN has no server yet. Add the University of Florida HiPerGator server in the app." };
    const expiry = eduvpnExpiry(service.id);
    if (!expiry) return { state: service.state };
    const when = expiry.toLocaleDateString(void 0, { year: "numeric", month: "short", day: "numeric" });
    return { state: service.state, note: expiry < /* @__PURE__ */ new Date() ? `authorization ended ${when}, so the app will ask for browser sign-in` : `authorized until ${when}` };
  }
  if (!existsSync2(CISCO_CLI)) return { state: "missing", note: "Cisco Secure Client is not installed. Get it from https://secure.vpn.ucf.edu/" };
  const result = capture(CISCO_CLI, ["state"], { timeoutMs: 15e3 });
  const state = parseCiscoState(result.out);
  return state ? { state } : { state: "disconnected", note: "the Cisco agent did not report a state" };
}
function plan(campus, action, gateway) {
  if (campus === "uf") {
    return action === "up" ? ["scutil --nc start <eduVPN service>", shellJoin(["open", "-a", EDUVPN_APP]), "scutil --nc status <eduVPN service>   # until Connected"] : ["scutil --nc stop <eduVPN service>"];
  }
  return action === "up" ? [shellJoin(["open", "-a", CISCO_APP]), `${CISCO_CLI} state   # until Connected to ${gateway}`] : [`${CISCO_CLI} disconnect`];
}
async function up(campus, options2) {
  const label = CAMPUS_LABEL[campus];
  if (options2.dryRun) {
    for (const line of plan(campus, "up", options2.gateway)) console.log(line);
    return;
  }
  const current = status(campus);
  if (current.state === "missing") throw new Fail(current.note);
  if (current.state === "connected") {
    ok(`${label} is connected`);
    return;
  }
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) {
      capture("scutil", ["--nc", "start", service.id]);
      const started = await waitFor(() => status("uf").state !== "disconnected" ? true : void 0, 4e3, 1e3);
      if (!started) capture("open", ["-a", EDUVPN_APP]);
    } else {
      capture("open", ["-a", EDUVPN_APP]);
    }
    step(`${label}: turn the connection on in the eduVPN window${current.note ? ` (${current.note})` : ""}`);
    console.log(dim("  Federated users pick their home institution on the sign-in page, then approve the session."));
  } else {
    capture("open", ["-a", existsSync2(CISCO_APP) ? CISCO_APP : "Cisco Secure Client"]);
    step(`${label}: press Connect for ${options2.gateway} and finish UCF sign-in and MFA`);
  }
  step(`Waiting up to ${options2.timeoutSeconds}s for the tunnel\u2026`);
  const connected = await waitFor(() => status(campus).state === "connected" ? true : void 0, options2.timeoutSeconds * 1e3);
  if (!connected) throw new Fail(`${label} did not connect within ${options2.timeoutSeconds}s. Finish sign-in in the client and run the command again.`);
  ok(`${label} is connected`);
}
function down(campus, options2) {
  const label = CAMPUS_LABEL[campus];
  if (options2.dryRun) {
    for (const line of plan(campus, "down", options2.gateway)) console.log(line);
    return;
  }
  const current = status(campus);
  if (current.state === "missing") throw new Fail(current.note);
  if (current.state === "disconnected") {
    ok(`${label} is already disconnected`);
    return;
  }
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) capture("scutil", ["--nc", "stop", service.id]);
  } else {
    capture(CISCO_CLI, ["disconnect"], { timeoutMs: 3e4 });
  }
  if (status(campus).state === "disconnected") ok(`${label} disconnected`);
  else warn(`${label} is still up. Disconnect it in the client.`);
}

// src/cli.ts
var VERSION = true ? "0.1.0" : "dev";
var INSTALL_URL = process.env.LABGATE_INSTALL_URL ?? "https://raw.githubusercontent.com/avinashreddydev/labgate/main/install.sh";
var HELP = `${bold("lg")} ${VERSION} (labgate): campus VPN, SSH, and Slurm jobs from a Mac

${bold("First run")}
  lg setup                              Save your cluster login names
  lg doctor [--net]                     Check VPN clients, SSH, and config (offline unless --net)

${bold("Connect")}
  lg up CLUSTER                         VPN up, then open a shared SSH connection
  lg down CLUSTER                       Close the SSH connection and disconnect the VPN
  lg status                             VPN and SSH state for every cluster
  lg vpn uf|ucf up|down|status          Drive one campus VPN client
  lg ssh CLUSTER [COMMAND...]           Login shell, or run one command

${bold("Jobs")}
  lg jobs CLUSTER                       squeue --me
  lg submit CLUSTER SCRIPT [--chdir DIR] [--remote] [-- SBATCH_ARGS...]
  lg logs CLUSTER JOBID [-f]            Print or follow the job's output file
  lg cancel CLUSTER JOBID
  lg recipe CLUSTER [--dir DIR] [--submit] ARGS...
                                        Run ModelRecipes recipe.py on the cluster.
                                        With plan-train, --submit runs the planned sbatch.

${bold("Other")}
  lg config [set KEY VALUE]             Show or change settings, such as hpg.user
  lg update                             Install the latest release

${bold("Flags")}
  --dry-run       Print the commands without running them
  --yes           Skip confirmation prompts
  --no-vpn        Skip the VPN step in up
  --timeout SEC   How long to wait for VPN sign-in (default 300)

Clusters: hpg (UF eduVPN), newton and eustis (UCF Cisco Secure Client).`;
var BOOLEAN_FLAGS = ["dry-run", "yes", "no-vpn", "net", "follow", "remote", "submit", "help", "version"];
var VALUE_FLAGS = ["timeout", "chdir", "dir"];
var PASSTHROUGH = ["ssh", "recipe"];
function parseArgs(argv) {
  const args = { words: [], rest: [], flags: /* @__PURE__ */ new Set(), values: {} };
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    if (word === "--") {
      args.rest = argv.slice(index + 1);
      break;
    }
    const name = word === "-f" ? "follow" : word === "-h" ? "help" : word.startsWith("--") ? word.slice(2) : "";
    const passthrough = PASSTHROUGH.includes(args.words[0]) && args.words.length >= 2;
    if (BOOLEAN_FLAGS.includes(name) && !(passthrough && (name === "help" || name === "version" || name === "follow"))) {
      args.flags.add(name);
    } else if (VALUE_FLAGS.includes(name)) {
      const value = argv[++index];
      if (value === void 0) throw new Fail(`--${name} needs a value`);
      args.values[name] = value;
    } else if (word.startsWith("-") && !passthrough) {
      throw new Fail(`Unknown flag ${word}. Put flags for sbatch after --`);
    } else {
      args.words.push(word);
    }
  }
  return args;
}
function parseJobId(out) {
  return /Submitted batch job (\d+)/.exec(out)?.[1];
}
function jobId(value) {
  if (!value || !/^\d+(_\d+)?$/.test(value)) throw new Fail("Give a numeric Slurm job id");
  return value;
}
function timeoutSeconds(args) {
  const seconds = Number(args.values.timeout ?? 300);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Fail("--timeout takes a positive number of seconds");
  return seconds;
}
function remote(dest, command, args, tty = false) {
  if (args.flags.has("dry-run")) {
    console.log(shellJoin(sshArgv(dest, command, tty)));
    return 0;
  }
  return sshRun(dest, command, tty);
}
async function up2(name, cluster2, args) {
  const config2 = loadConfig();
  const dest = target(name, cluster2);
  const dryRun = args.flags.has("dry-run");
  if (!args.flags.has("no-vpn")) {
    await up(cluster2.vpn, { gateway: config2.ucfVpnHost, timeoutSeconds: timeoutSeconds(args), dryRun });
  }
  if (dryRun) {
    console.log(shellJoin(sshArgv(dest, "hostname")));
    return 0;
  }
  if (!masterAlive(dest)) {
    const reachable = await waitFor(async () => await tcpReachable(cluster2.host, 22) ? true : void 0, 2e4);
    if (!reachable) throw new Fail(`${cluster2.host}:22 is not reachable. Check the VPN route, then run lg up ${name} again.`);
    step(`Opening SSH to ${dest}. Answer any password or Duo prompt once.`);
  }
  const result = sshCapture(dest, "hostname");
  if (result.code !== 0) throw new Fail(`SSH to ${dest} failed.
${result.err.trim()}`);
  ok(`${name} is ready on ${result.out.trim()}. Try: lg jobs ${name}`);
  return 0;
}
function down2(name, cluster2, args) {
  const config2 = loadConfig();
  const dryRun = args.flags.has("dry-run");
  const dest = target(name, cluster2);
  if (dryRun) console.log(`ssh -O exit ${dest}`);
  else closeMaster(dest);
  const shared = Object.entries(config2.clusters).filter(([other, value]) => other !== name && value.vpn === cluster2.vpn);
  const inUse = dryRun ? [] : shared.filter(([other, value]) => {
    try {
      return masterAlive(target(other, value));
    } catch {
      return false;
    }
  });
  if (inUse.length) {
    warn(`Leaving ${CAMPUS_LABEL[cluster2.vpn]} up because ${inUse.map(([other]) => other).join(", ")} still has an SSH connection`);
    return 0;
  }
  down(cluster2.vpn, { gateway: config2.ucfVpnHost, dryRun });
  return 0;
}
function describe(state) {
  return `${state.state}${state.note ? dim(` (${state.note})`) : ""}`;
}
function showStatus() {
  const config2 = loadConfig();
  for (const campus of ["uf", "ucf"]) {
    const state = status(campus);
    (state.state === "connected" ? ok : state.state === "missing" ? bad : warn)(`${CAMPUS_LABEL[campus]}: ${describe(state)}`);
  }
  for (const [name, cluster2] of Object.entries(config2.clusters)) {
    try {
      const dest = target(name, cluster2);
      (masterAlive(dest) ? ok : warn)(`${name}: ${dest}, SSH ${masterAlive(dest) ? "connected" : "not connected"}`);
    } catch (error) {
      warn(`${name}: ${error.message}`);
    }
  }
  return 0;
}
async function doctor(args) {
  const config2 = loadConfig();
  let problems = 0;
  const check = (pass, text) => {
    (pass ? ok : bad)(text);
    if (!pass) problems++;
  };
  check(process.platform === "darwin", `macOS ${process.platform === "darwin" ? "detected" : "is required for VPN control; SSH and job commands still work"}`);
  check(Number(process.versions.node.split(".")[0]) >= 20, `Node ${process.versions.node}`);
  check(capture("ssh", ["-V"]).code === 0, "OpenSSH client");
  for (const campus of ["uf", "ucf"]) {
    const state = status(campus);
    check(state.state !== "missing", `${CAMPUS_LABEL[campus]}: ${describe(state)}`);
  }
  console.log(dim(`Config: ${configPath()}${existsSync3(configPath()) ? "" : " (not created yet, using defaults)"}`));
  for (const [name, cluster2] of Object.entries(config2.clusters)) {
    let dest;
    try {
      dest = target(name, cluster2);
    } catch (error) {
      warn(`${name}: ${error.message}`);
      continue;
    }
    let line = `${name}: ${dest} via ${CAMPUS_LABEL[cluster2.vpn]}`;
    if (masterAlive(dest)) line += ", SSH connected";
    if (args.flags.has("net")) {
      const reachable = await tcpReachable(cluster2.host, 22);
      line += reachable ? ", port 22 reachable" : ", port 22 not reachable from the current network";
    }
    check(true, line);
  }
  if (!args.flags.has("net")) console.log(dim("Offline checks only. Add --net to test whether each login node answers on port 22."));
  return problems ? 1 : 0;
}
async function setup() {
  if (!process.stdin.isTTY) throw new Fail("setup is interactive. Use: lg config set hpg.user YOUR_USERNAME");
  const config2 = loadConfig();
  console.log("Enter your login name on each cluster. Leave it empty to skip a cluster or to use your own ~/.ssh/config alias.\n");
  for (const [name, cluster2] of Object.entries(config2.clusters)) {
    cluster2.user = await ask(`${bold(name)} (${cluster2.host}) username:`, cluster2.user);
  }
  const hpg = config2.clusters.hpg;
  if (hpg) hpg.recipesDir = await ask("ModelRecipes checkout on HiPerGator:", hpg.recipesDir);
  saveConfig(config2);
  ok(`Saved ${configPath()}`);
  console.log(`Next: ${bold("lg doctor")} then ${bold("lg up hpg")}`);
  return 0;
}
function submit(name, cluster2, args) {
  const script = args.words[2];
  if (!script) throw new Fail("Usage: lg submit CLUSTER SCRIPT [--chdir DIR] [--remote] [-- SBATCH_ARGS...]");
  const dest = target(name, cluster2);
  const chdir = args.values.chdir ? `cd ${remotePath(args.values.chdir)} && ` : "";
  const isRemote = args.flags.has("remote");
  const command = `${chdir}${shellJoin(["sbatch", ...args.rest])}${isRemote ? ` ${remotePath(script)}` : ""}`;
  let input;
  if (!isRemote) {
    if (!existsSync3(script)) throw new Fail(`No local file ${script}. Add --remote for a path on the cluster.`);
    input = readFileSync2(script, "utf8");
    if (!input.startsWith("#!")) throw new Fail(`${script} must start with a #! line for sbatch`);
  }
  if (args.flags.has("dry-run")) {
    console.log(`${shellJoin(sshArgv(dest, command))}${isRemote ? "" : ` < ${quote(script)}`}`);
    return 0;
  }
  const result = sshCapture(dest, command, input ?? "");
  process.stdout.write(result.out);
  process.stderr.write(result.err);
  const id = parseJobId(result.out);
  if (id) console.log(dim(`Follow it: lg logs ${name} ${id} -f`));
  return result.code;
}
function logs(name, cluster2, args) {
  const id = jobId(args.words[2]);
  const follow = args.flags.has("follow") ? "-f " : "";
  const command = `f=$(scontrol show job ${id} 2>/dev/null | sed -n 's/^ *StdOut=//p'); [ -n "$f" ] || { echo "Slurm no longer lists job ${id}. Read its output file with: lg ssh ${name} tail FILE" >&2; exit 1; }; echo "==> $f"; tail -n 100 ${follow}"$f"`;
  return remote(target(name, cluster2), command, args);
}
async function recipe(name, cluster2, args) {
  const recipeArgs = [...args.words.slice(2), ...args.rest];
  if (!recipeArgs.length) throw new Fail("Usage: lg recipe CLUSTER [--dir DIR] [--submit] list|show|plan-train|plan-serve ...");
  const dest = target(name, cluster2);
  const prefix = `${cluster2.prelude ? `${cluster2.prelude} && ` : ""}cd ${remotePath(args.values.dir ?? cluster2.recipesDir)} && `;
  const python = shellJoin([cluster2.python, "recipe.py"]);
  if (!args.flags.has("submit")) return remote(dest, `${prefix}${python} ${shellJoin(recipeArgs)}`, args);
  if (recipeArgs[0] !== "plan-train") throw new Fail("--submit works with plan-train, which renders an sbatch command");
  const planArgs = recipeArgs.filter((word) => word !== "--shell");
  if (!planArgs.includes("--check")) planArgs.push("--check");
  const planCommand = `${prefix}${python} ${shellJoin([...planArgs, "--shell"])}`;
  if (args.flags.has("dry-run")) {
    console.log(shellJoin(sshArgv(dest, planCommand)));
    console.log(dim("# then, after you confirm, the sbatch line that prints"));
    return 0;
  }
  const planned = sshCapture(dest, planCommand);
  const line = planned.out.trim();
  if (planned.code !== 0 || !/^env .*\bsbatch\b/.test(line) || line.includes("\n")) {
    throw new Fail(`recipe.py did not return an sbatch command.
${(planned.err || planned.out).trim()}`);
  }
  console.log(`${bold("Planned on")} ${name}:
${line}
`);
  if (!await confirm(`Submit this job on ${name}?`, args.flags.has("yes"))) {
    console.log("Not submitted.");
    return 0;
  }
  const result = sshCapture(dest, `${prefix}${line}`);
  process.stdout.write(result.out);
  process.stderr.write(result.err);
  const id = parseJobId(result.out);
  if (id) console.log(dim(`Follow it: lg logs ${name} ${id} -f`));
  return result.code;
}
function config(args) {
  const settings = loadConfig();
  if (args.words[1] === "set") {
    const [key, ...value] = args.words.slice(2);
    if (!key || !value.length) throw new Fail("Usage: lg config set KEY VALUE, for example hpg.user jdoe.ucf");
    setKey(settings, key, value.join(" "));
    saveConfig(settings);
    ok(`${key} = ${value.join(" ")}`);
    return 0;
  }
  console.log(dim(configPath()));
  console.log(JSON.stringify(settings, null, 2));
  return 0;
}
async function main(argv) {
  const args = parseArgs(argv);
  const [command, second] = args.words;
  if (args.flags.has("version") || command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (!command || args.flags.has("help") || command === "help") {
    console.log(HELP);
    return 0;
  }
  switch (command) {
    case "setup":
      return setup();
    case "doctor":
      return doctor(args);
    case "status":
      return showStatus();
    case "config":
      return config(args);
    case "update":
      if (args.flags.has("dry-run")) {
        console.log(`curl -fsSL ${INSTALL_URL} | bash`);
        return 0;
      }
      return run("bash", ["-c", `set -o pipefail; curl -fsSL ${quote(INSTALL_URL)} | bash`]);
    case "vpn": {
      const action = args.words[2];
      if (second !== "uf" && second !== "ucf" || !["up", "down", "status"].includes(action)) {
        throw new Fail("Usage: lg vpn uf|ucf up|down|status");
      }
      const gateway = loadConfig().ucfVpnHost;
      const dryRun = args.flags.has("dry-run");
      if (action === "up") await up(second, { gateway, timeoutSeconds: timeoutSeconds(args), dryRun });
      else if (action === "down") down(second, { gateway, dryRun });
      else {
        const state = status(second);
        console.log(`${CAMPUS_LABEL[second]}: ${describe(state)}`);
        return state.state === "connected" ? 0 : 1;
      }
      return 0;
    }
  }
  const clusterCommands = ["up", "connect", "down", "ssh", "jobs", "submit", "logs", "cancel", "recipe"];
  if (!clusterCommands.includes(command)) throw new Fail(`Unknown command "${command}". Run lg --help`);
  const cluster2 = getCluster(loadConfig(), second);
  const dest = () => target(second, cluster2);
  switch (command) {
    case "up":
    case "connect":
      return up2(second, cluster2, args);
    case "down":
      return down2(second, cluster2, args);
    case "ssh": {
      const words = [...args.words.slice(2), ...args.rest];
      return remote(dest(), words.length === 1 ? words[0] : shellJoin(words), args, !words.length);
    }
    case "jobs":
      return remote(dest(), "squeue --me", args);
    case "cancel":
      return remote(dest(), `scancel ${jobId(args.words[2])}`, args);
    case "submit":
      return submit(second, cluster2, args);
    case "logs":
      return logs(second, cluster2, args);
    default:
      return recipe(second, cluster2, args);
  }
}
if (process.argv[1] && !process.argv[1].endsWith(".test.ts") && !process.env.LABGATE_NO_MAIN) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof Fail) bad(error.message);
      else console.error(error);
      process.exit(1);
    }
  );
}
export {
  main,
  parseArgs,
  parseJobId
};
