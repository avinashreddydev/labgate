import { existsSync, readFileSync } from "node:fs";
import { type Campus, type Cluster, type Config, configPath, getCluster, loadConfig, saveConfig, setKey } from "./config.ts";
import { clearPassword, hasSavedPassword, savePassword, UCF_VPN_ACCOUNT, UCF_VPN_SESSION } from "./keychain.ts";
import { closeMaster, dropStaleMaster, masterAlive, sshArgv, sshCapture, sshRun, target } from "./ssh.ts";
import {
  ask, bad, bold, capture, confirm, dim, Fail, ok, quote, remotePath, run, shellJoin, step, tcpReachable, waitFor, warn,
} from "./util.ts";
import * as recipes from "./recipes.ts";
import { probe as ssoProbe } from "./sso.ts";
import * as vpn from "./vpn.ts";

declare const LABGATE_VERSION: string;
const VERSION = typeof LABGATE_VERSION === "string" ? LABGATE_VERSION : "dev";
const INSTALL_URL = process.env.LABGATE_INSTALL_URL ?? "https://raw.githubusercontent.com/avinashreddydev/labgate/main/install.sh";

const HELP = `${bold("lg")} ${VERSION} (labgate): campus VPN, SSH, and Slurm jobs from a Mac

${bold("First run")}
  lg setup                              Save your cluster login names
  lg doctor [--net]                     Check VPN clients, SSH, and config (offline unless --net)

${bold("Connect")}
  lg up CLUSTER                         VPN up, then open a shared SSH connection
  lg down CLUSTER                       Close the SSH connection and disconnect the VPN
  lg status                             VPN and SSH state for every cluster
  lg vpn uf|ucf up|down|status          Drive one campus VPN
  lg password set ucf                   Sign in to the UCF VPN from the terminal, with no sign-in window
  lg ssh CLUSTER [COMMAND...]           Login shell, or run one command

${bold("Jobs")}
  lg jobs CLUSTER                       squeue --me
  lg submit CLUSTER SCRIPT [--chdir DIR] [--remote] [-- SBATCH_ARGS...]
  lg logs CLUSTER JOBID [-f]            Print or follow the job's output file
  lg cancel CLUSTER JOBID
  lg recipe list | show PROFILE         Serving and training launch profiles
  lg recipe plan-serve|plan-train PROFILE ... [--check] [--submit]
                                        Render the launch command. --check verifies staged
                                        inputs on the cluster. --submit runs the sbatch.

${bold("Other")}
  lg config [set KEY VALUE]             Show or change settings, such as hpg.user
  lg password set|clear|status CLUSTER  Keep a cluster SSH password in the macOS Keychain
  lg update                             Install the latest version (also: lg upgrade)

${bold("Flags")}
  --dry-run       Print the commands without running them
  --yes           Skip confirmation prompts
  --no-vpn        Skip the VPN step in up
  --timeout SEC   How long to wait for VPN sign-in (default 300)
  --client        Use the Cisco Secure Client window for UCF even when a VPN password is saved

Clusters: hpg (UF eduVPN), newton and eustis (UCF VPN).`;

export interface Args {
  words: string[];
  /** Everything after a bare `--`. */
  rest: string[];
  flags: Set<string>;
  values: Record<string, string>;
}

const BOOLEAN_FLAGS = ["dry-run", "yes", "no-vpn", "client", "net", "follow", "remote", "submit", "help", "version"];
const VALUE_FLAGS = ["timeout", "chdir", "dir"];
/** Commands whose arguments belong to another program, so only flags before them are ours. */
const PASSTHROUGH = ["ssh", "recipe"];

export function parseArgs(argv: string[]): Args {
  const args: Args = { words: [], rest: [], flags: new Set(), values: {} };
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    if (word === "--") {
      args.rest = argv.slice(index + 1);
      break;
    }
    const name = word === "-f" ? "follow" : word === "-h" ? "help" : word.startsWith("--") ? word.slice(2) : "";
    // After `ssh CLUSTER` or `recipe COMMAND`, unknown flags belong to that command.
    const passthrough = PASSTHROUGH.includes(args.words[0]) && args.words.length >= 2;
    if (BOOLEAN_FLAGS.includes(name) && !(passthrough && (name === "help" || name === "version" || name === "follow"))) {
      args.flags.add(name);
    } else if (VALUE_FLAGS.includes(name)) {
      const value = argv[++index];
      if (value === undefined) throw new Fail(`--${name} needs a value`);
      args.values[name] = value;
    } else if (word.startsWith("-") && !passthrough) {
      throw new Fail(`Unknown flag ${word}. Put flags for sbatch after --`);
    } else {
      args.words.push(word);
    }
  }
  return args;
}

export function parseJobId(out: string): string | undefined {
  return /Submitted batch job (\d+)/.exec(out)?.[1];
}

function jobId(value: string | undefined): string {
  if (!value || !/^\d+(_\d+)?$/.test(value)) throw new Fail("Give a numeric Slurm job id");
  return value;
}

function timeoutSeconds(args: Args): number {
  const seconds = Number(args.values.timeout ?? 300);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Fail("--timeout takes a positive number of seconds");
  return seconds;
}

/** Print a remote command for --dry-run, or run it attached to the terminal. */
function remote(dest: string, command: string, args: Args, tty = false): number {
  if (args.flags.has("dry-run")) {
    console.log(shellJoin(sshArgv(dest, command, tty)));
    return 0;
  }
  return sshRun(dest, command, tty);
}

function ucfSignIn(config: Config, args: Args): vpn.UcfSignIn {
  return { user: config.ucfVpnUser, group: config.ucfVpnGroup, mode: config.ucfVpnMode, useClient: args.flags.has("client") };
}

/** Whether the login node answers on port 22, through the campus proxy when the VPN runs as one. */
async function loginNodeReachable(cluster: Cluster): Promise<boolean> {
  return vpn.sshProxyCommand(cluster.vpn) ? vpn.proxyReachable(cluster.host, 22) : tcpReachable(cluster.host, 22);
}

async function up(name: string, cluster: Cluster, args: Args): Promise<number> {
  const config = loadConfig();
  let dest = target(name, cluster);
  const dryRun = args.flags.has("dry-run");
  let newTunnel = false;
  if (!args.flags.has("no-vpn")) {
    newTunnel = await vpn.up(cluster.vpn, { gateway: config.ucfVpnHost, timeoutSeconds: timeoutSeconds(args), dryRun, ucf: ucfSignIn(config, args) });
  }
  if (dryRun) {
    console.log(shellJoin(sshArgv(dest, "hostname")));
    return 0;
  }
  // Resolve again: a VPN that came up as a proxy changes how SSH reaches the cluster.
  dest = target(name, cluster);
  // A shared connection from before the tunnel came up is dead. Reusing it would hang.
  if (newTunnel) closeMaster(dest);
  else if (dropStaleMaster(dest)) warn(`The earlier SSH connection to ${name} had stopped answering, so it was closed`);
  if (!masterAlive(dest)) {
    const reachable = await waitFor(async () => ((await loginNodeReachable(cluster)) ? true : undefined), 20000);
    if (!reachable) throw new Fail(`${cluster.host}:22 is not reachable. Check the VPN route, then run lg up ${name} again.`);
    step(`Opening SSH to ${dest}. Answer any password or Duo prompt once.`);
  }
  const result = sshCapture(dest, "hostname");
  if (result.code !== 0) throw new Fail(`SSH to ${dest} failed.\n${result.err.trim()}`);
  ok(`${name} is ready on ${result.out.trim()}. Try: lg jobs ${name}`);
  return 0;
}

function down(name: string, cluster: Cluster, args: Args): number {
  const config = loadConfig();
  const dryRun = args.flags.has("dry-run");
  const dest = target(name, cluster);
  if (dryRun) console.log(`ssh -O exit ${dest}`);
  else closeMaster(dest);
  const shared = Object.entries(config.clusters).filter(([other, value]) => other !== name && value.vpn === cluster.vpn);
  const inUse = dryRun ? [] : shared.filter(([other, value]) => {
    try {
      return masterAlive(target(other, value));
    } catch {
      return false;
    }
  });
  if (inUse.length) {
    warn(`Leaving ${vpn.CAMPUS_LABEL[cluster.vpn]} up because ${inUse.map(([other]) => other).join(", ")} still has an SSH connection`);
    return 0;
  }
  vpn.down(cluster.vpn, { gateway: config.ucfVpnHost, dryRun });
  return 0;
}

function describe(state: vpn.VpnStatus): string {
  return `${state.state}${state.note ? dim(` (${state.note})`) : ""}`;
}

function showStatus(): number {
  const config = loadConfig();
  for (const campus of ["uf", "ucf"] as Campus[]) {
    const state = vpn.status(campus);
    (state.state === "connected" ? ok : state.state === "missing" ? bad : warn)(`${vpn.CAMPUS_LABEL[campus]}: ${describe(state)}`);
  }
  for (const [name, cluster] of Object.entries(config.clusters)) {
    try {
      const dest = target(name, cluster);
      (masterAlive(dest) ? ok : warn)(`${name}: ${dest}, SSH ${masterAlive(dest) ? "connected" : "not connected"}`);
    } catch (error) {
      warn(`${name}: ${(error as Error).message}`);
    }
  }
  return 0;
}

async function doctor(args: Args): Promise<number> {
  const config = loadConfig();
  let problems = 0;
  const check = (pass: boolean, text: string) => {
    (pass ? ok : bad)(text);
    if (!pass) problems++;
  };
  check(process.platform === "darwin", `macOS ${process.platform === "darwin" ? "detected" : "is required for VPN control; SSH and job commands still work"}`);
  check(Number(process.versions.node.split(".")[0]) >= 20, `Node ${process.versions.node}`);
  check(capture("ssh", ["-V"]).code === 0, "OpenSSH client");
  for (const campus of ["uf", "ucf"] as Campus[]) {
    const state = vpn.status(campus);
    check(state.state !== "missing", `${vpn.CAMPUS_LABEL[campus]}: ${describe(state)}`);
  }
  if (hasSavedPassword(UCF_VPN_ACCOUNT)) {
    check(!!vpn.openconnectPath(), `UCF terminal sign-in: openconnect ${vpn.openconnectPath() ?? "is missing. Install it with: brew install openconnect"}`);
    if (config.ucfVpnMode === "proxy") check(!!vpn.ocproxyPath(), `UCF proxy mode: ocproxy ${vpn.ocproxyPath() ?? "is missing. Install it with: brew install ocproxy"}`);
    check(!!config.ucfVpnUser, `UCF terminal sign-in: ${config.ucfVpnUser ? `signs in as ${config.ucfVpnUser}` : "no sign-in name. Run: lg config set ucfVpnUser NID@ucf.edu"}`);
    if (args.flags.has("net")) {
      try {
        check(true, `UCF terminal sign-in: gateway and Microsoft sign-in page answer as expected (${await ssoProbe(config.ucfVpnHost, config.ucfVpnGroup)})`);
      } catch (error) {
        check(false, `UCF terminal sign-in: ${(error as Error).message}`);
      }
    }
  } else {
    console.log(dim("UCF sign-in uses the Cisco window. For terminal sign-in: lg config set ucfVpnUser NID@ucf.edu, then lg password set ucf"));
  }
  console.log(dim(`Config: ${configPath()}${existsSync(configPath()) ? "" : " (not created yet, using defaults)"}`));
  for (const [name, cluster] of Object.entries(config.clusters)) {
    let dest: string;
    try {
      dest = target(name, cluster);
    } catch (error) {
      warn(`${name}: ${(error as Error).message}`);
      continue;
    }
    let line = `${name}: ${dest} via ${vpn.CAMPUS_LABEL[cluster.vpn]}`;
    if (masterAlive(dest)) line += ", SSH connected";
    if (args.flags.has("net")) {
      const reachable = await loginNodeReachable(cluster);
      line += reachable ? ", port 22 reachable" : ", port 22 not reachable from the current network";
    }
    check(true, line);
  }
  if (!args.flags.has("net")) console.log(dim("Offline checks only. Add --net to test whether each login node answers on port 22."));
  return problems ? 1 : 0;
}

async function setup(): Promise<number> {
  if (!process.stdin.isTTY) throw new Fail("setup is interactive. Use: lg config set hpg.user YOUR_USERNAME");
  const config = loadConfig();
  console.log("Enter your login name on each cluster. Leave it empty to skip a cluster or to use your own ~/.ssh/config alias.\n");
  for (const [name, cluster] of Object.entries(config.clusters)) {
    cluster.user = await ask(`${bold(name)} (${cluster.host}) username:`, cluster.user);
  }
  const hpg = config.clusters.hpg;
  if (hpg) hpg.codeDir = await ask("Training code directory on HiPerGator (optional):", hpg.codeDir);
  saveConfig(config);
  ok(`Saved ${configPath()}`);
  console.log(`Next: ${bold("lg doctor")} then ${bold("lg up hpg")}`);
  return 0;
}

function submit(name: string, cluster: Cluster, args: Args): number {
  const script = args.words[2];
  if (!script) throw new Fail("Usage: lg submit CLUSTER SCRIPT [--chdir DIR] [--remote] [-- SBATCH_ARGS...]");
  const dest = target(name, cluster);
  const chdir = args.values.chdir ? `cd ${remotePath(args.values.chdir)} && ` : "";
  const isRemote = args.flags.has("remote");
  // A local script is piped to sbatch, so nothing is copied to the cluster first.
  const command = `${chdir}${shellJoin(["sbatch", ...args.rest])}${isRemote ? ` ${remotePath(script)}` : ""}`;
  let input: string | undefined;
  if (!isRemote) {
    if (!existsSync(script)) throw new Fail(`No local file ${script}. Add --remote for a path on the cluster.`);
    input = readFileSync(script, "utf8");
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

function logs(name: string, cluster: Cluster, args: Args): number {
  const id = jobId(args.words[2]);
  const follow = args.flags.has("follow") ? "-f " : "";
  const command =
    `f=$(scontrol show job ${id} 2>/dev/null | sed -n 's/^ *StdOut=//p'); ` +
    `[ -n "$f" ] || { echo "Slurm no longer lists job ${id}. Read its output file with: lg ssh ${name} tail FILE" >&2; exit 1; }; ` +
    `echo "==> $f"; tail -n 100 ${follow}"$f"`;
  return remote(target(name, cluster), command, args);
}

const RECIPE_VALUES = [
  "model", "image", "sglang-source", "port", "context-length", "container-tmp", "dataset", "output", "slime-source",
  "account", "qos", "walltime", "final-save-buffer", "reward", "draft", "stage-model", "name",
];
const RECIPE_USAGE = `Usage:
  lg recipe list
  lg recipe show PROFILE
  lg recipe [CLUSTER] plan-serve PROFILE --model DIR --image SIF [--sglang-source DIR] [--port N]
            [--context-length N] [--container-tmp DIR] [--check] [--shell]
  lg recipe [CLUSTER] plan-train PROFILE --model DIR --dataset DIR --output DIR --image SIF --slime-source DIR
            [--account A] [--qos Q] [--walltime T] [--final-save-buffer SEC] [--reward SPEC] [--draft DIR]
            [--stage-model auto|0|1] [--dir CODE_DIR] [--check] [--shell] [--submit]
  lg recipe [CLUSTER] plan-env swarm|orchestrator|subagents --name NAME [--dir CODE_DIR]
Paths are absolute paths on the cluster. CLUSTER defaults to hpg.`;

export function recipeOptions(words: string[]) {
  const positional: string[] = [];
  const options: recipes.Options = {};
  const flags = new Set<string>();
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const [name, inline] = word.startsWith("--") ? word.slice(2).split(/=(.*)/s) : [""];
    if (name === "check" || name === "shell") flags.add(name);
    else if (RECIPE_VALUES.includes(name)) {
      const value = inline ?? words[++index];
      if (value === undefined) throw new Fail(`--${name} needs a value`);
      options[name] = value;
    } else if (word.startsWith("-")) throw new Fail(`Unknown recipe flag ${word}\n${RECIPE_USAGE}`);
    else positional.push(word);
  }
  return { positional, options, flags };
}

/** Where the training code lives on the cluster, as an absolute path. */
function codeRoot(name: string, cluster: Cluster, args: Args): string {
  const dir = args.values.dir ?? cluster.codeDir;
  if (!dir) throw new Fail(`Say where the training code lives on ${name}: lg config set ${name}.codeDir /path/on/cluster, or pass --dir`);
  if (dir.startsWith("/")) return dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  if (args.flags.has("dry-run")) return dir;
  const result = sshCapture(target(name, cluster), `cd ${remotePath(dir)} && pwd -P`);
  if (result.code !== 0) throw new Fail(`Cannot open ${dir} on ${name}.\n${result.err.trim()}`);
  return result.out.trim();
}

async function recipe(args: Args): Promise<number> {
  const settings = loadConfig();
  const words = [...args.words.slice(1), ...args.rest];
  const name = words[0] in settings.clusters ? words.shift()! : "hpg";
  const command = words.shift();
  const { positional, options, flags } = recipeOptions(words);
  const dryRun = args.flags.has("dry-run");
  const submit = args.flags.has("submit");

  if (command === "list") {
    for (const [profile, value] of Object.entries(recipes.PROFILES)) {
      console.log(`${profile.padEnd(26)}${value.model.padEnd(10)}${value.workflow.padEnd(19)}${value.gpus} GPU`);
    }
    return 0;
  }
  if (command === "show") {
    const profile = recipes.PROFILES[positional[0]];
    if (!profile) throw new Fail(`Unknown profile. Choose one of: ${Object.keys(recipes.PROFILES).join(", ")}`);
    console.log(JSON.stringify(profile, null, 2));
    return 0;
  }
  const cluster = getCluster(settings, name);
  if (command === "plan-env") {
    console.log(JSON.stringify(recipes.environmentPlan(positional[0], options.name, codeRoot(name, cluster, args)), null, 2));
    return 0;
  }
  if (command !== "plan-serve" && command !== "plan-train") throw new Fail(RECIPE_USAGE);
  if (submit && command !== "plan-train") {
    throw new Fail("--submit works with plan-train. A plan-serve command runs inside a GPU allocation you already hold.");
  }
  const { plan, checks } = command === "plan-serve"
    ? recipes.servingPlan(positional[0], options)
    : recipes.trainingPlan(positional[0], options, codeRoot(name, cluster, args));
  const line = recipes.planAsShell(plan);

  if (flags.has("check") || submit) {
    const dest = target(name, cluster);
    const checker = `${cluster.prelude ? `${cluster.prelude} && ` : ""}${quote(cluster.python)} -`;
    if (dryRun) console.log(dim(`# ${checks.length} staged-input checks: ${shellJoin(sshArgv(dest, checker))}`));
    else {
      const checked = sshCapture(dest, checker, recipes.checkScript(checks));
      if (checked.code !== 0) throw new Fail((checked.err || checked.out).trim() || `The checks could not run on ${name}`);
      ok(checked.out.trim());
    }
  }
  console.log(flags.has("shell") || submit ? line : JSON.stringify(plan, null, 2));
  if (!submit || dryRun) return 0;

  if (!(await confirm(`Submit this job on ${name}?`, args.flags.has("yes")))) {
    console.log("Not submitted.");
    return 0;
  }
  const result = sshCapture(target(name, cluster), line);
  process.stdout.write(result.out);
  process.stderr.write(result.err);
  const id = parseJobId(result.out);
  if (id) console.log(dim(`Follow it: lg logs ${name} ${id} -f`));
  return result.code;
}

/** The UCF VPN sign-in password. Saving it switches `lg vpn ucf up` to terminal sign-in. */
function vpnPassword(action: string, settings: Config): number {
  if (action === "set") {
    console.log("Type your UCF (Microsoft) sign-in password. It is stored in your macOS login Keychain, not in labgate's files.");
    if (savePassword(UCF_VPN_ACCOUNT) !== 0) throw new Fail("The password was not saved");
    clearPassword(UCF_VPN_SESSION);
    ok("Saved. lg vpn ucf up now signs in from the terminal and opens the tunnel with openconnect.");
    if (!settings.ucfVpnUser) warn("Set your sign-in name too: lg config set ucfVpnUser NID@ucf.edu");
    if (!vpn.openconnectPath()) warn("openconnect is not installed. Run: brew install openconnect");
  } else if (action === "clear") {
    const removed = clearPassword(UCF_VPN_ACCOUNT);
    clearPassword(UCF_VPN_SESSION);
    if (removed) ok("Removed the saved UCF VPN password and Microsoft session. UCF sign-in is back in the Cisco window.");
    else warn("There was no saved UCF VPN password");
  } else {
    console.log(`ucf: ${hasSavedPassword(UCF_VPN_ACCOUNT) ? "VPN password saved in the Keychain, terminal sign-in is on" : "no saved VPN password, sign-in uses the Cisco window"}`);
  }
  return 0;
}

function password(args: Args): number {
  const [, action, name] = args.words;
  if (!["set", "clear", "status"].includes(action)) throw new Fail("Usage: lg password set|clear|status CLUSTER, or ucf for the UCF VPN sign-in");
  const settings = loadConfig();
  if (name === "ucf" && !settings.clusters.ucf) return vpnPassword(action, settings);
  getCluster(settings, name);
  if (action === "set") {
    console.log(`Type the SSH password for ${name}. It is stored in your macOS login Keychain, not in labgate's files.`);
    if (savePassword(name) !== 0) throw new Fail("The password was not saved");
    ok(`Saved. lg will answer ${name}'s password prompt for you. Remove it with: lg password clear ${name}`);
  } else if (action === "clear") {
    if (clearPassword(name)) ok(`Removed the saved password for ${name}`);
    else warn(`There was no saved password for ${name}`);
  } else {
    console.log(`${name}: ${hasSavedPassword(name) ? "password saved in the Keychain" : "no saved password"}`);
  }
  return 0;
}

function config(args: Args): number {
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

export async function main(argv: string[]): Promise<number> {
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
    case "setup": return setup();
    case "doctor": return doctor(args);
    case "status": return showStatus();
    case "config": return config(args);
    case "password": return password(args);
    case "recipe": return recipe(args);
    case "update":
    case "upgrade":
      if (args.flags.has("dry-run")) {
        console.log(`curl -fsSL ${INSTALL_URL} | bash`);
        return 0;
      }
      return run("bash", ["-c", `set -o pipefail; curl -fsSL ${quote(INSTALL_URL)} | bash`]);
    case "vpn": {
      const action = args.words[2];
      if ((second !== "uf" && second !== "ucf") || !["up", "down", "status"].includes(action)) {
        throw new Fail("Usage: lg vpn uf|ucf up|down|status");
      }
      const settings = loadConfig();
      const gateway = settings.ucfVpnHost;
      const dryRun = args.flags.has("dry-run");
      if (action === "up") await vpn.up(second, { gateway, timeoutSeconds: timeoutSeconds(args), dryRun, ucf: ucfSignIn(settings, args) });
      else if (action === "down") vpn.down(second, { gateway, dryRun });
      else {
        const state = vpn.status(second);
        console.log(`${vpn.CAMPUS_LABEL[second]}: ${describe(state)}`);
        return state.state === "connected" ? 0 : 1;
      }
      return 0;
    }
  }
  const clusterCommands = ["up", "connect", "down", "ssh", "jobs", "submit", "logs", "cancel"];
  if (!clusterCommands.includes(command)) throw new Fail(`Unknown command "${command}". Run lg --help`);
  const cluster = getCluster(loadConfig(), second);
  const dest = () => target(second, cluster);
  if (command !== "up" && command !== "connect" && command !== "down" && !args.flags.has("dry-run") && dropStaleMaster(dest())) {
    throw new Fail(`The SSH connection to ${second} had stopped answering, likely because the VPN dropped. Run: lg up ${second}`);
  }
  switch (command) {
    case "up":
    case "connect": return up(second, cluster, args);
    case "down": return down(second, cluster, args);
    case "ssh": {
      const words = [...args.words.slice(2), ...args.rest];
      return remote(dest(), words.length === 1 ? words[0] : shellJoin(words), args, !words.length);
    }
    case "jobs": return remote(dest(), "squeue --me", args);
    case "cancel": return remote(dest(), `scancel ${jobId(args.words[2])}`, args);
    case "submit": return submit(second, cluster, args);
    default: return logs(second, cluster, args);
  }
}

if (process.argv[1] && !process.argv[1].endsWith(".test.ts") && !process.env.LABGATE_NO_MAIN) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof Fail) bad(error.message);
      else console.error(error);
      process.exit(1);
    },
  );
}
