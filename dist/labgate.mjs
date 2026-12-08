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
var shellJoin = (words2) => words2.map(quote).join(" ");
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
  codeDir: "",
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
  const fields = ["vpn", "host", "user", "codeDir", "python", "prelude"];
  if (!name || !field || !fields.includes(field)) {
    throw new Fail(`Use CLUSTER.FIELD with one of: ${fields.join(", ")}; or ucfVpnHost`);
  }
  if (field === "vpn" && value !== "uf" && value !== "ucf") throw new Fail("vpn must be uf or ucf");
  const target2 = config2.clusters[name] ??= cluster("ucf", "");
  target2[field] = value;
}

// src/ssh.ts
import { chmodSync, mkdirSync as mkdirSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
var KEYCHAIN_SERVICE = "labgate";
var ASKPASS = `#!/bin/sh
# Answers SSH password prompts from the macOS Keychain. Every other prompt (Duo, host keys) goes to the terminal.
case "$1" in
  *[Pp]assword*) exec /usr/bin/security find-generic-password -s ${KEYCHAIN_SERVICE} -a "$LABGATE_ASKPASS_ACCOUNT" -w ;;
esac
printf '%s' "$1" > /dev/tty
IFS= read -r reply < /dev/tty
printf '%s
' "$reply"
`;
function hasSavedPassword(name) {
  return process.platform === "darwin" && capture("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).code === 0;
}
function savePassword(name) {
  if (process.platform !== "darwin") throw new Fail("Saved passwords use the macOS Keychain");
  return run("security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-l", `labgate ${name}`, "-w"]);
}
function clearPassword(name) {
  return capture("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]).code === 0;
}
function useSavedPassword(name) {
  if (!hasSavedPassword(name)) return;
  const directory = process.env.LABGATE_HOME ?? join2(homedir2(), ".labgate");
  const script = join2(directory, "askpass.sh");
  mkdirSync2(directory, { recursive: true });
  writeFileSync2(script, ASKPASS);
  chmodSync(script, 448);
  process.env.SSH_ASKPASS = script;
  process.env.SSH_ASKPASS_REQUIRE = "prefer";
  process.env.LABGATE_ASKPASS_ACCOUNT = name;
}
function target(name, cluster2) {
  useSavedPassword(name);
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
    // A dead link is noticed within a minute instead of hanging.
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    // One try with a saved password, so a stale one cannot lock the account.
    ...process.env.LABGATE_ASKPASS_ACCOUNT ? ["-o", "NumberOfPasswordPrompts=1"] : [],
    // With no terminal and no saved password nobody can answer a prompt, so do not spend login attempts on it.
    ...!process.env.LABGATE_ASKPASS_ACCOUNT && !process.stdin.isTTY ? ["-o", "BatchMode=yes"] : []
  ];
}
function sshArgv(dest, command, tty = false) {
  return ["ssh", ...options(), ...tty ? ["-t"] : [], dest, ...command ? [command] : []];
}
function masterAlive(dest) {
  return capture("ssh", [...options(), "-O", "check", dest]).code === 0;
}
function dropStaleMaster(dest) {
  if (!masterAlive(dest)) return false;
  const [program, ...args] = sshArgv(dest, "true");
  if (capture(program, args, { timeoutMs: 8e3 }).code === 0) return false;
  closeMaster(dest);
  return true;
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

// src/recipes.ts
var words = (text) => text.trim().split(/\s+/);
var ENTRIES = {
  "mariana": { model: "Mariana", workflow: "serving", guide: "serving/mariana/README.md", gpus: 4, cpus: 8, memory_gib: 128, context: 524288, concurrency: 32 },
  "golem-private-tp2": { model: "Golem", workflow: "serving", guide: "serving/golem/README.md", gpus: 2, cpus: 4, memory_gib: 32, context: 3e5, concurrency: 16 },
  "golem-short-tp2": { model: "Golem", workflow: "serving benchmark", guide: "serving/golem/README.md", gpus: 2, context: 32768, concurrency: 16 },
  "golem-short-tp4": { model: "Golem", workflow: "serving benchmark", guide: "serving/golem/README.md", gpus: 4, context: 32768, concurrency: 16 },
  "golem-300k-tp2": {
    model: "Golem",
    workflow: "serving benchmark",
    guide: "serving/golem/README.md",
    gpus: 2,
    context: 3e5,
    concurrency: 16,
    decode_graph: 32,
    prefill_chunk_size: 8192,
    flags: words("--mem-fraction-static 0.82 --max-mamba-cache-size 320 --mamba-full-memory-ratio 0.9")
  },
  "golem-300k-tp4": { inherits: "golem-300k-tp2", gpus: 4, flags: [] },
  "golem-attention-dp2": { inherits: "golem-300k-tp2", prefill_chunk_size: 16384, flags: words("--dp-size 2 --enable-dp-attention --ep-size 2") },
  "capybara-serve-tp1": { model: "Capybara", workflow: "serving candidate", guide: "serving/capybara/README.md", gpus: 1, context: 262144, concurrency: 8 },
  "capybara-sft-tp2": {
    model: "Capybara",
    workflow: "native training",
    guide: "training/capybara/PROFILES.md",
    objective: "sft",
    gpus: 2,
    cpus: 4,
    memory_gib: 28,
    flags: words(`--tp 2 --update full --precision bf16 --optimizer-state bf16 --max-tokens 3072 --recompute none
      --logprob-chunk 512 --steps 25 --warmup 5 --global-batch 64`)
  },
  "capybara-sft-tp2-2k": {
    model: "Capybara",
    workflow: "native training",
    guide: "training/capybara/TWO-B200.md",
    objective: "sft",
    gpus: 2,
    cpus: 4,
    memory_gib: 28,
    flags: words(`--tp 2 --update full --precision bf16 --optimizer-state bf16 --max-tokens 2048 --recompute selective
      --logprob-chunk 256 --steps 25 --warmup 5 --global-batch 64`)
  },
  "capybara-grpo-tp2-smoke": {
    model: "Capybara",
    workflow: "native training",
    guide: "training/capybara/TWO-B200.md",
    objective: "grpo",
    reward_file: "training/capybara/fixtures/synthetic_reward.py",
    gpus: 2,
    cpus: 4,
    memory_gib: 29,
    flags: words(`--tp 2 --rollout-tp 2 --update final-block --precision bf16 --optimizer-state fp32 --resident --check-logprobs
      --max-tokens 4096 --completion-length 512 --recompute none --logprob-chunk 256 --rollout-memory 0.34
      --rollout-concurrency 16 --ssm-dtype bfloat16 --global-batch 16 --generations 4 --steps 5 --warmup 1
      --prefill-chunk 4096 --sync-bucket-mib 2048`)
  },
  "capybara-grpo-tp2-dspark": {
    workflow: "native training",
    guide: "training/capybara/TWO-B200.md",
    inherits: "capybara-grpo-tp2-smoke",
    draft: true,
    flags: words("--speculation dspark --dspark-block 7")
  },
  "capybara-sft-tp4": {
    model: "Capybara",
    workflow: "native training",
    guide: "training/capybara/PROFILES.md",
    objective: "sft",
    gpus: 4,
    cpus: 16,
    memory_gib: 160,
    flags: words(`--tp 4 --update full --precision bf16 --optimizer-state bf16 --max-tokens 4608 --recompute selective
      --logprob-chunk 512 --steps 37 --warmup 5 --global-batch 64 --recovery-interval 20 --export-hf`)
  },
  "capybara-grpo-tp4": {
    model: "Capybara",
    workflow: "native training",
    guide: "training/capybara/PROFILES.md",
    objective: "grpo",
    gpus: 4,
    cpus: 32,
    memory_gib: 250,
    flags: words(`--tp 4 --rollout-tp 4 --update full --precision bf16 --optimizer-state bf16 --resident --max-tokens 7424
      --completion-length 4096 --recompute full --logprob-chunk 512 --rollout-memory 0.28 --rollout-concurrency 32
      --ssm-dtype bfloat16 --global-batch 32 --generations 8 --curriculum-solved-rate 0.75 --steps 10000 --warmup 5
      --recovery-interval 10000 --checkpoint-seconds 2400 --checkpoint-model-only --export-hf`)
  }
};
function resolveProfiles() {
  const resolved = {};
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const base = entry.inherits ? resolved[entry.inherits] : void 0;
    resolved[name] = base ? { ...base, ...entry, flags: [...base.flags ?? [], ...entry.flags ?? []] } : entry;
  }
  return resolved;
}
var PROFILES = resolveProfiles();
var isServing = (profile) => profile.workflow === "serving benchmark" || profile.workflow === "serving candidate";
function clusterPath(options2, name, required = true) {
  const value = options2[name];
  if (value === void 0) {
    if (required) throw new Fail(`--${name} is required`);
    return void 0;
  }
  if (!value.startsWith("/")) throw new Fail(`--${name} must be an absolute path on the cluster, got ${value}`);
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}
function integer(value, fallback, name) {
  if (value === void 0) return fallback;
  if (!/^-?\d+$/.test(value)) throw new Fail(`--${name} takes a whole number`);
  return Number(value);
}
function profileFor(name, accept, kind) {
  const choices = Object.keys(PROFILES).filter((key) => accept(PROFILES[key]));
  if (!name || !choices.includes(name)) throw new Fail(`Choose a ${kind} profile: ${choices.join(", ")}`);
  return PROFILES[name];
}
function servingPlan(name, options2) {
  const profile = profileFor(name, isServing, "serving");
  const golem = profile.model === "Golem";
  const model = clusterPath(options2, "model");
  const image = clusterPath(options2, "image");
  const source = clusterPath(options2, "sglang-source", false);
  const containerTmp = clusterPath(options2, "container-tmp", false);
  if (golem !== Boolean(source)) throw new Fail("The Golem benchmark requires its patched --sglang-source");
  const port = integer(options2.port, 3e4, "port");
  if (port < 1 || port > 65535) throw new Fail("Port must be between 1 and 65535");
  const context = integer(options2["context-length"], profile.context, "context-length");
  if (context < 1) throw new Fail("Context length must be positive");
  const checks = [{ kind: "file", path: image }, { kind: "file", path: `${model}/config.json` }, { kind: "shards", path: model }];
  if (containerTmp) checks.push({ kind: "dir", path: containerTmp });
  if (source) checks.push({ kind: "file", path: `${source}/sglang/launch_server.py` });
  const environment = { APPTAINERENV_HF_HUB_OFFLINE: "1" };
  const bindings = ["--bind", `${model}:${model}:ro`];
  if (source) {
    environment.APPTAINERENV_PYTHONPATH = source;
    bindings.push("--bind", `${source}:${source}:ro`);
  }
  const apptainer = ["apptainer", "exec", "--nv"];
  if (containerTmp) {
    apptainer.push("--no-mount", "tmp");
    bindings.push("--bind", `${containerTmp}:/tmp`);
  } else if (!golem) {
    apptainer.push("--contain");
  }
  if (!golem) environment.APPTAINERENV_PYTHONHOME = "";
  const argv = [
    ...apptainer,
    ...bindings,
    image,
    "python",
    "-m",
    "sglang.launch_server",
    "--model-path",
    model,
    "--served-model-name",
    profile.model.toLowerCase(),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--tp-size",
    String(profile.gpus),
    "--context-length",
    String(context),
    "--max-running-requests",
    String(profile.concurrency)
  ];
  if (golem) {
    argv.push(
      "--moe-runner-backend",
      "flashinfer_trtllm",
      "--disable-shared-experts-fusion",
      "--cuda-graph-max-bs-decode",
      String(profile.decode_graph ?? 16),
      "--dsa-prefill-backend",
      "trtllm",
      "--dsa-decode-backend",
      "trtllm",
      "--kv-cache-dtype",
      "fp8_e4m3"
    );
    if (profile.prefill_chunk_size) argv.push("--chunked-prefill-size", String(profile.prefill_chunk_size));
  } else {
    argv.push(
      "--attention-backend",
      "trtllm_mha",
      "--linear-attn-prefill-backend",
      "flashinfer",
      "--linear-attn-decode-backend",
      "flashinfer",
      "--mamba-ssm-dtype",
      "bfloat16",
      "--chunked-prefill-size",
      "4096",
      "--mem-fraction-static",
      "0.75"
    );
  }
  return { plan: { profile: name, environment, argv: [...argv, ...profile.flags ?? []] }, checks };
}
function trainingPlan(name, options2, root) {
  const profile = profileFor(name, (candidate) => Boolean(candidate.objective), "training");
  const objective = profile.objective;
  const flags = profile.flags ?? [];
  const model = clusterPath(options2, "model");
  const dataset = clusterPath(options2, "dataset");
  const output = clusterPath(options2, "output");
  const image = clusterPath(options2, "image");
  const slime = clusterPath(options2, "slime-source");
  const draft = clusterPath(options2, "draft", false);
  if (options2.reward && objective !== "grpo") throw new Fail("Only GRPO consumes a reward function");
  if (Boolean(draft) !== Boolean(profile.draft)) throw new Fail("Pass a compatible --draft only for the DSpark profile");
  let reward = options2.reward ?? (profile.reward_file ? `${root}/${profile.reward_file}:score` : "experiments.toy_curriculum.solo_env:score");
  const split = reward.lastIndexOf(":");
  const rewardPath = split > 0 ? reward.slice(0, split) : "";
  const rewardFunction = reward.slice(split + 1);
  if (objective === "grpo" && (!rewardPath || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rewardFunction))) {
    throw new Fail("Use --reward module:function or /path.py:function");
  }
  const rewardFile = objective === "grpo" && rewardPath.endsWith(".py") ? rewardPath : void 0;
  if (rewardFile && !rewardFile.startsWith("/") && !rewardFile.startsWith("~/")) throw new Fail("A --reward file must be an absolute path on the cluster");
  const buffer = integer(options2["final-save-buffer"], 0, "final-save-buffer");
  if (buffer < 0 || buffer > 0 && !flags.includes("--recovery-interval")) {
    throw new Fail("A final-save buffer must be nonnegative and requires a checkpointing profile");
  }
  const stage = options2["stage-model"] ?? "auto";
  if (!["auto", "0", "1"].includes(stage)) throw new Fail("--stage-model is auto, 0 or 1");
  const sbatchScript = `${root}/training/capybara/native.sbatch`;
  const checks = [
    { kind: "absent", path: output },
    { kind: "file", path: sbatchScript },
    { kind: "file", path: `${model}/capybara-source.json` },
    { kind: "file", path: `${model}/model.safetensors.index.json` },
    { kind: "file", path: `${dataset}/manifest.json` },
    { kind: "file", path: image },
    { kind: "file", path: `${slime}/train.py` },
    { kind: "shards", path: model },
    { kind: "manifest-mode", path: `${dataset}/manifest.json`, expect: objective }
  ];
  if (rewardFile) checks.push({ kind: "file", path: rewardFile });
  if (draft) checks.push({ kind: "file", path: `${draft}/config.json` }, { kind: "shards", path: draft });
  const environment = {
    CAPYBARA_SLIME_IMAGE: image,
    CAPYBARA_SLIME_SOURCE: slime,
    CAPYBARA_EXPECT_MODE: objective,
    CAPYBARA_STAGE_MODEL: stage,
    CAPYBARA_FINAL_SAVE_BUFFER: String(buffer)
  };
  const argv = ["sbatch", `--chdir=${root}`, `--gres=gpu:b200:${profile.gpus}`, `--cpus-per-task=${profile.cpus}`, `--mem=${profile.memory_gib}G`];
  if (options2.walltime) argv.push(`--time=${options2.walltime}`);
  if (options2.account) argv.push("--account", options2.account);
  if (options2.qos) argv.push("--qos", options2.qos);
  argv.push(sbatchScript, "--model", model, "--dataset", dataset, "--output", output, ...flags);
  if (objective === "grpo") argv.push("--reward", reward);
  if (draft) argv.push("--draft", draft);
  return { plan: { profile: name, environment, argv }, checks };
}
function environmentPlan(mode, name, root) {
  if (!mode || !["swarm", "orchestrator", "subagents"].includes(mode)) throw new Fail("Choose a mode: swarm, orchestrator, subagents");
  if (!name || !/^[a-z][a-z0-9-]{0,25}$/.test(name)) {
    throw new Fail("Use a fresh experiment --name with at most 26 lowercase letters, digits or dashes");
  }
  const base = `${root}/environments/multi-agent`;
  const command = [`${base}/runtime/bin/research-demo`, mode, "--name", name, "--task", `${base}/wsp-task.md`];
  return {
    mode,
    cwd: `${base}/runtime`,
    board_url: `http://127.0.0.1:8765/board?group=${name}`,
    prepare: command,
    run: [...command, "--run"],
    stop: [...command, "--stop"],
    artifact_directory: `shared/artifacts/${name}`,
    scorer: `${base}/score_wsp.py`
  };
}
function planAsShell(plan2) {
  return shellJoin(["env", ...Object.entries(plan2.environment).map(([key, value]) => `${key}=${value}`), ...plan2.argv]);
}
function checkScript(checks) {
  const encoded = Buffer.from(JSON.stringify(checks)).toString("base64");
  return `import base64, json, os, sys
home = os.path.expanduser
def fail(text):
    print(text, file=sys.stderr)
    sys.exit(2)
for check in json.loads(base64.b64decode("${encoded}")):
    kind, path = check["kind"], home(check["path"])
    if kind == "file" and not os.path.isfile(path):
        fail("Missing file: " + path)
    elif kind == "dir" and not os.path.isdir(path):
        fail("Missing directory: " + path)
    elif kind == "absent" and os.path.exists(path):
        fail("Output already exists: " + path)
    elif kind == "manifest-mode":
        with open(path) as stream:
            mode = json.load(stream).get("mode")
        if mode != check["expect"]:
            fail("Profile expects a prepared %s dataset, found %s: %s" % (check["expect"], mode, path))
    elif kind == "shards":
        index = os.path.join(path, "model.safetensors.index.json")
        names = {"model.safetensors"}
        if os.path.isfile(index):
            with open(index) as stream:
                names = set(json.load(stream)["weight_map"].values())
            if not names:
                fail("Empty model weight map: " + index)
        for name in sorted(names):
            shard = os.path.join(path, name)
            if os.path.basename(name) != name or not name.endswith(".safetensors"):
                fail("Unexpected checkpoint shard name: " + name)
            if not os.path.isfile(shard):
                fail("Missing file: " + shard)
            if not os.path.getsize(shard):
                fail("Empty checkpoint shard: " + shard)
print("All %d staged-input checks passed" % ${checks.length})
`;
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
    return false;
  }
  const current = status(campus);
  if (current.state === "missing") throw new Fail(current.note);
  if (current.state === "connected") {
    ok(`${label} is connected`);
    return false;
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
  return true;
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
var VERSION = true ? "0.3.1" : "dev";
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
  let newTunnel = false;
  if (!args.flags.has("no-vpn")) {
    newTunnel = await up(cluster2.vpn, { gateway: config2.ucfVpnHost, timeoutSeconds: timeoutSeconds(args), dryRun });
  }
  if (dryRun) {
    console.log(shellJoin(sshArgv(dest, "hostname")));
    return 0;
  }
  if (newTunnel) closeMaster(dest);
  else if (dropStaleMaster(dest)) warn(`The earlier SSH connection to ${name} had stopped answering, so it was closed`);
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
  if (hpg) hpg.codeDir = await ask("Training code directory on HiPerGator (optional):", hpg.codeDir);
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
var RECIPE_VALUES = [
  "model",
  "image",
  "sglang-source",
  "port",
  "context-length",
  "container-tmp",
  "dataset",
  "output",
  "slime-source",
  "account",
  "qos",
  "walltime",
  "final-save-buffer",
  "reward",
  "draft",
  "stage-model",
  "name"
];
var RECIPE_USAGE = `Usage:
  lg recipe list
  lg recipe show PROFILE
  lg recipe [CLUSTER] plan-serve PROFILE --model DIR --image SIF [--sglang-source DIR] [--port N]
            [--context-length N] [--container-tmp DIR] [--check] [--shell]
  lg recipe [CLUSTER] plan-train PROFILE --model DIR --dataset DIR --output DIR --image SIF --slime-source DIR
            [--account A] [--qos Q] [--walltime T] [--final-save-buffer SEC] [--reward SPEC] [--draft DIR]
            [--stage-model auto|0|1] [--dir CODE_DIR] [--check] [--shell] [--submit]
  lg recipe [CLUSTER] plan-env swarm|orchestrator|subagents --name NAME [--dir CODE_DIR]
Paths are absolute paths on the cluster. CLUSTER defaults to hpg.`;
function recipeOptions(words2) {
  const positional = [];
  const options2 = {};
  const flags = /* @__PURE__ */ new Set();
  for (let index = 0; index < words2.length; index++) {
    const word = words2[index];
    const [name, inline] = word.startsWith("--") ? word.slice(2).split(/=(.*)/s) : [""];
    if (name === "check" || name === "shell") flags.add(name);
    else if (RECIPE_VALUES.includes(name)) {
      const value = inline ?? words2[++index];
      if (value === void 0) throw new Fail(`--${name} needs a value`);
      options2[name] = value;
    } else if (word.startsWith("-")) throw new Fail(`Unknown recipe flag ${word}
${RECIPE_USAGE}`);
    else positional.push(word);
  }
  return { positional, options: options2, flags };
}
function codeRoot(name, cluster2, args) {
  const dir = args.values.dir ?? cluster2.codeDir;
  if (!dir) throw new Fail(`Say where the training code lives on ${name}: lg config set ${name}.codeDir /path/on/cluster, or pass --dir`);
  if (dir.startsWith("/")) return dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  if (args.flags.has("dry-run")) return dir;
  const result = sshCapture(target(name, cluster2), `cd ${remotePath(dir)} && pwd -P`);
  if (result.code !== 0) throw new Fail(`Cannot open ${dir} on ${name}.
${result.err.trim()}`);
  return result.out.trim();
}
async function recipe(args) {
  const settings = loadConfig();
  const words2 = [...args.words.slice(1), ...args.rest];
  const name = words2[0] in settings.clusters ? words2.shift() : "hpg";
  const command = words2.shift();
  const { positional, options: options2, flags } = recipeOptions(words2);
  const dryRun = args.flags.has("dry-run");
  const submit2 = args.flags.has("submit");
  if (command === "list") {
    for (const [profile, value] of Object.entries(PROFILES)) {
      console.log(`${profile.padEnd(26)}${value.model.padEnd(10)}${value.workflow.padEnd(19)}${value.gpus} GPU`);
    }
    return 0;
  }
  if (command === "show") {
    const profile = PROFILES[positional[0]];
    if (!profile) throw new Fail(`Unknown profile. Choose one of: ${Object.keys(PROFILES).join(", ")}`);
    console.log(JSON.stringify(profile, null, 2));
    return 0;
  }
  const cluster2 = getCluster(settings, name);
  if (command === "plan-env") {
    console.log(JSON.stringify(environmentPlan(positional[0], options2.name, codeRoot(name, cluster2, args)), null, 2));
    return 0;
  }
  if (command !== "plan-serve" && command !== "plan-train") throw new Fail(RECIPE_USAGE);
  if (submit2 && command !== "plan-train") {
    throw new Fail("--submit works with plan-train. A plan-serve command runs inside a GPU allocation you already hold.");
  }
  const { plan: plan2, checks } = command === "plan-serve" ? servingPlan(positional[0], options2) : trainingPlan(positional[0], options2, codeRoot(name, cluster2, args));
  const line = planAsShell(plan2);
  if (flags.has("check") || submit2) {
    const dest = target(name, cluster2);
    const checker = `${cluster2.prelude ? `${cluster2.prelude} && ` : ""}${quote(cluster2.python)} -`;
    if (dryRun) console.log(dim(`# ${checks.length} staged-input checks: ${shellJoin(sshArgv(dest, checker))}`));
    else {
      const checked = sshCapture(dest, checker, checkScript(checks));
      if (checked.code !== 0) throw new Fail((checked.err || checked.out).trim() || `The checks could not run on ${name}`);
      ok(checked.out.trim());
    }
  }
  console.log(flags.has("shell") || submit2 ? line : JSON.stringify(plan2, null, 2));
  if (!submit2 || dryRun) return 0;
  if (!await confirm(`Submit this job on ${name}?`, args.flags.has("yes"))) {
    console.log("Not submitted.");
    return 0;
  }
  const result = sshCapture(target(name, cluster2), line);
  process.stdout.write(result.out);
  process.stderr.write(result.err);
  const id = parseJobId(result.out);
  if (id) console.log(dim(`Follow it: lg logs ${name} ${id} -f`));
  return result.code;
}
function password(args) {
  const [, action, name] = args.words;
  if (!["set", "clear", "status"].includes(action)) throw new Fail("Usage: lg password set|clear|status CLUSTER");
  getCluster(loadConfig(), name);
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
    case "password":
      return password(args);
    case "recipe":
      return recipe(args);
    case "update":
    case "upgrade":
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
  const clusterCommands = ["up", "connect", "down", "ssh", "jobs", "submit", "logs", "cancel"];
  if (!clusterCommands.includes(command)) throw new Fail(`Unknown command "${command}". Run lg --help`);
  const cluster2 = getCluster(loadConfig(), second);
  const dest = () => target(second, cluster2);
  if (command !== "up" && command !== "connect" && command !== "down" && !args.flags.has("dry-run") && dropStaleMaster(dest())) {
    throw new Fail(`The SSH connection to ${second} had stopped answering, likely because the VPN dropped. Run: lg up ${second}`);
  }
  switch (command) {
    case "up":
    case "connect":
      return up2(second, cluster2, args);
    case "down":
      return down2(second, cluster2, args);
    case "ssh": {
      const words2 = [...args.words.slice(2), ...args.rest];
      return remote(dest(), words2.length === 1 ? words2[0] : shellJoin(words2), args, !words2.length);
    }
    case "jobs":
      return remote(dest(), "squeue --me", args);
    case "cancel":
      return remote(dest(), `scancel ${jobId(args.words[2])}`, args);
    case "submit":
      return submit(second, cluster2, args);
    default:
      return logs(second, cluster2, args);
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
  parseJobId,
  recipeOptions
};
