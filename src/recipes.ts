// Launch profiles and command plans for the lab's serving and training jobs.
// Plans are rendered on the Mac. Path checks and submission run on the cluster over SSH.
import { Fail, shellJoin } from "./util.ts";

export interface Profile {
  model: string;
  workflow: string;
  guide: string;
  gpus: number;
  cpus?: number;
  memory_gib?: number;
  context?: number;
  concurrency?: number;
  decode_graph?: number;
  prefill_chunk_size?: number;
  objective?: "sft" | "grpo";
  reward_file?: string;
  draft?: boolean;
  flags?: string[];
}

type Entry = Partial<Profile> & { inherits?: string };

const words = (text: string) => text.trim().split(/\s+/);

const ENTRIES: Record<string, Entry> = {
  "mariana": { model: "Mariana", workflow: "serving", guide: "serving/mariana/README.md", gpus: 4, cpus: 8, memory_gib: 128, context: 524288, concurrency: 32 },
  "golem-private-tp2": { model: "Golem", workflow: "serving", guide: "serving/golem/README.md", gpus: 2, cpus: 4, memory_gib: 32, context: 300000, concurrency: 16 },
  "golem-short-tp2": { model: "Golem", workflow: "serving benchmark", guide: "serving/golem/README.md", gpus: 2, context: 32768, concurrency: 16 },
  "golem-short-tp4": { model: "Golem", workflow: "serving benchmark", guide: "serving/golem/README.md", gpus: 4, context: 32768, concurrency: 16 },
  "golem-300k-tp2": {
    model: "Golem", workflow: "serving benchmark", guide: "serving/golem/README.md", gpus: 2, context: 300000, concurrency: 16,
    decode_graph: 32, prefill_chunk_size: 8192,
    flags: words("--mem-fraction-static 0.82 --max-mamba-cache-size 320 --mamba-full-memory-ratio 0.9"),
  },
  "golem-300k-tp4": { inherits: "golem-300k-tp2", gpus: 4, flags: [] },
  "golem-attention-dp2": { inherits: "golem-300k-tp2", prefill_chunk_size: 16384, flags: words("--dp-size 2 --enable-dp-attention --ep-size 2") },
  "capybara-serve-tp1": { model: "Capybara", workflow: "serving candidate", guide: "serving/capybara/README.md", gpus: 1, context: 262144, concurrency: 8 },
  "capybara-sft-tp2": {
    model: "Capybara", workflow: "native training", guide: "training/capybara/PROFILES.md", objective: "sft", gpus: 2, cpus: 4, memory_gib: 28,
    flags: words(`--tp 2 --update full --precision bf16 --optimizer-state bf16 --max-tokens 3072 --recompute none
      --logprob-chunk 512 --steps 25 --warmup 5 --global-batch 64`),
  },
  "capybara-sft-tp2-2k": {
    model: "Capybara", workflow: "native training", guide: "training/capybara/TWO-B200.md", objective: "sft", gpus: 2, cpus: 4, memory_gib: 28,
    flags: words(`--tp 2 --update full --precision bf16 --optimizer-state bf16 --max-tokens 2048 --recompute selective
      --logprob-chunk 256 --steps 25 --warmup 5 --global-batch 64`),
  },
  "capybara-grpo-tp2-smoke": {
    model: "Capybara", workflow: "native training", guide: "training/capybara/TWO-B200.md", objective: "grpo",
    reward_file: "training/capybara/fixtures/synthetic_reward.py", gpus: 2, cpus: 4, memory_gib: 29,
    flags: words(`--tp 2 --rollout-tp 2 --update final-block --precision bf16 --optimizer-state fp32 --resident --check-logprobs
      --max-tokens 4096 --completion-length 512 --recompute none --logprob-chunk 256 --rollout-memory 0.34
      --rollout-concurrency 16 --ssm-dtype bfloat16 --global-batch 16 --generations 4 --steps 5 --warmup 1
      --prefill-chunk 4096 --sync-bucket-mib 2048`),
  },
  "capybara-grpo-tp2-dspark": {
    workflow: "native training", guide: "training/capybara/TWO-B200.md", inherits: "capybara-grpo-tp2-smoke", draft: true,
    flags: words("--speculation dspark --dspark-block 7"),
  },
  "capybara-sft-tp4": {
    model: "Capybara", workflow: "native training", guide: "training/capybara/PROFILES.md", objective: "sft", gpus: 4, cpus: 16, memory_gib: 160,
    flags: words(`--tp 4 --update full --precision bf16 --optimizer-state bf16 --max-tokens 4608 --recompute selective
      --logprob-chunk 512 --steps 37 --warmup 5 --global-batch 64 --recovery-interval 20 --export-hf`),
  },
  "capybara-grpo-tp4": {
    model: "Capybara", workflow: "native training", guide: "training/capybara/PROFILES.md", objective: "grpo", gpus: 4, cpus: 32, memory_gib: 250,
    flags: words(`--tp 4 --rollout-tp 4 --update full --precision bf16 --optimizer-state bf16 --resident --max-tokens 7424
      --completion-length 4096 --recompute full --logprob-chunk 512 --rollout-memory 0.28 --rollout-concurrency 32
      --ssm-dtype bfloat16 --global-batch 32 --generations 8 --curriculum-solved-rate 0.75 --steps 10000 --warmup 5
      --recovery-interval 10000 --checkpoint-seconds 2400 --checkpoint-model-only --export-hf`),
  },
};

function resolveProfiles(): Record<string, Profile> {
  const resolved: Record<string, Entry> = {};
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const base = entry.inherits ? resolved[entry.inherits] : undefined;
    resolved[name] = base ? { ...base, ...entry, flags: [...(base.flags ?? []), ...(entry.flags ?? [])] } : entry;
  }
  return resolved as Record<string, Profile>;
}

export const PROFILES = resolveProfiles();
const isServing = (profile: Profile) => profile.workflow === "serving benchmark" || profile.workflow === "serving candidate";

/** Something that must hold on the cluster before a plan is launched. */
export type Check =
  | { kind: "file" | "dir" | "absent" | "shards"; path: string }
  | { kind: "manifest-mode"; path: string; expect: string };

export interface Plan {
  profile: string;
  environment: Record<string, string>;
  argv: string[];
}

export type Options = Record<string, string | undefined>;

function clusterPath(options: Options, name: string, required = true): string | undefined {
  const value = options[name];
  if (value === undefined) {
    if (required) throw new Fail(`--${name} is required`);
    return undefined;
  }
  if (!value.startsWith("/")) throw new Fail(`--${name} must be an absolute path on the cluster, got ${value}`);
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function integer(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!/^-?\d+$/.test(value)) throw new Fail(`--${name} takes a whole number`);
  return Number(value);
}

function profileFor(name: string | undefined, accept: (profile: Profile) => boolean, kind: string): Profile {
  const choices = Object.keys(PROFILES).filter((key) => accept(PROFILES[key]));
  if (!name || !choices.includes(name)) throw new Fail(`Choose a ${kind} profile: ${choices.join(", ")}`);
  return PROFILES[name];
}

/** A loopback SGLang launch for an isolated GPU allocation. */
export function servingPlan(name: string | undefined, options: Options): { plan: Plan; checks: Check[] } {
  const profile = profileFor(name, isServing, "serving");
  const golem = profile.model === "Golem";
  const model = clusterPath(options, "model")!;
  const image = clusterPath(options, "image")!;
  const source = clusterPath(options, "sglang-source", false);
  const containerTmp = clusterPath(options, "container-tmp", false);
  if (golem !== Boolean(source)) throw new Fail("The Golem benchmark requires its patched --sglang-source");
  const port = integer(options.port, 30000, "port");
  if (port < 1 || port > 65535) throw new Fail("Port must be between 1 and 65535");
  const context = integer(options["context-length"], profile.context!, "context-length");
  if (context < 1) throw new Fail("Context length must be positive");

  const checks: Check[] = [{ kind: "file", path: image }, { kind: "file", path: `${model}/config.json` }, { kind: "shards", path: model }];
  if (containerTmp) checks.push({ kind: "dir", path: containerTmp });
  if (source) checks.push({ kind: "file", path: `${source}/sglang/launch_server.py` });

  const environment: Record<string, string> = { APPTAINERENV_HF_HUB_OFFLINE: "1" };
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
    ...apptainer, ...bindings, image, "python", "-m", "sglang.launch_server", "--model-path", model,
    "--served-model-name", profile.model.toLowerCase(), "--host", "127.0.0.1", "--port", String(port),
    "--tp-size", String(profile.gpus), "--context-length", String(context),
    "--max-running-requests", String(profile.concurrency),
  ];
  if (golem) {
    argv.push(
      "--moe-runner-backend", "flashinfer_trtllm", "--disable-shared-experts-fusion",
      "--cuda-graph-max-bs-decode", String(profile.decode_graph ?? 16),
      "--dsa-prefill-backend", "trtllm", "--dsa-decode-backend", "trtllm", "--kv-cache-dtype", "fp8_e4m3",
    );
    if (profile.prefill_chunk_size) argv.push("--chunked-prefill-size", String(profile.prefill_chunk_size));
  } else {
    argv.push(
      "--attention-backend", "trtllm_mha", "--linear-attn-prefill-backend", "flashinfer",
      "--linear-attn-decode-backend", "flashinfer", "--mamba-ssm-dtype", "bfloat16",
      "--chunked-prefill-size", "4096", "--mem-fraction-static", "0.75",
    );
  }
  return { plan: { profile: name!, environment, argv: [...argv, ...(profile.flags ?? [])] }, checks };
}

/**
 * An sbatch command for native Capybara training.
 * `root` is the directory on the cluster that holds the training code (`training/capybara/native.sbatch`).
 */
export function trainingPlan(name: string | undefined, options: Options, root: string): { plan: Plan; checks: Check[] } {
  const profile = profileFor(name, (candidate) => Boolean(candidate.objective), "training");
  const objective = profile.objective!;
  const flags = profile.flags ?? [];
  const model = clusterPath(options, "model")!;
  const dataset = clusterPath(options, "dataset")!;
  const output = clusterPath(options, "output")!;
  const image = clusterPath(options, "image")!;
  const slime = clusterPath(options, "slime-source")!;
  const draft = clusterPath(options, "draft", false);
  if (options.reward && objective !== "grpo") throw new Fail("Only GRPO consumes a reward function");
  if (Boolean(draft) !== Boolean(profile.draft)) throw new Fail("Pass a compatible --draft only for the DSpark profile");

  let reward = options.reward ?? (profile.reward_file ? `${root}/${profile.reward_file}:score` : "experiments.toy_curriculum.solo_env:score");
  const split = reward.lastIndexOf(":");
  const rewardPath = split > 0 ? reward.slice(0, split) : "";
  const rewardFunction = reward.slice(split + 1);
  if (objective === "grpo" && (!rewardPath || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rewardFunction))) {
    throw new Fail("Use --reward module:function or /path.py:function");
  }
  const rewardFile = objective === "grpo" && rewardPath.endsWith(".py") ? rewardPath : undefined;
  if (rewardFile && !rewardFile.startsWith("/") && !rewardFile.startsWith("~/")) throw new Fail("A --reward file must be an absolute path on the cluster");

  const buffer = integer(options["final-save-buffer"], 0, "final-save-buffer");
  if (buffer < 0 || (buffer > 0 && !flags.includes("--recovery-interval"))) {
    throw new Fail("A final-save buffer must be nonnegative and requires a checkpointing profile");
  }
  const stage = options["stage-model"] ?? "auto";
  if (!["auto", "0", "1"].includes(stage)) throw new Fail("--stage-model is auto, 0 or 1");

  const sbatchScript = `${root}/training/capybara/native.sbatch`;
  const checks: Check[] = [
    { kind: "absent", path: output },
    { kind: "file", path: sbatchScript },
    { kind: "file", path: `${model}/capybara-source.json` },
    { kind: "file", path: `${model}/model.safetensors.index.json` },
    { kind: "file", path: `${dataset}/manifest.json` },
    { kind: "file", path: image },
    { kind: "file", path: `${slime}/train.py` },
    { kind: "shards", path: model },
    { kind: "manifest-mode", path: `${dataset}/manifest.json`, expect: objective },
  ];
  if (rewardFile) checks.push({ kind: "file", path: rewardFile });
  if (draft) checks.push({ kind: "file", path: `${draft}/config.json` }, { kind: "shards", path: draft });

  const environment = {
    CAPYBARA_SLIME_IMAGE: image,
    CAPYBARA_SLIME_SOURCE: slime,
    CAPYBARA_EXPECT_MODE: objective,
    CAPYBARA_STAGE_MODEL: stage,
    CAPYBARA_FINAL_SAVE_BUFFER: String(buffer),
  };
  const argv = ["sbatch", `--chdir=${root}`, `--gres=gpu:b200:${profile.gpus}`, `--cpus-per-task=${profile.cpus}`, `--mem=${profile.memory_gib}G`];
  if (options.walltime) argv.push(`--time=${options.walltime}`);
  if (options.account) argv.push("--account", options.account);
  if (options.qos) argv.push("--qos", options.qos);
  argv.push(sbatchScript, "--model", model, "--dataset", dataset, "--output", output, ...flags);
  if (objective === "grpo") argv.push("--reward", reward);
  if (draft) argv.push("--draft", draft);
  return { plan: { profile: name!, environment, argv }, checks };
}

/** A multi-agent WSP run through the MultiAgentResearch runtime under `root`. */
export function environmentPlan(mode: string | undefined, name: string | undefined, root: string) {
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
    scorer: `${base}/score_wsp.py`,
  };
}

export function planAsShell(plan: Plan): string {
  return shellJoin(["env", ...Object.entries(plan.environment).map(([key, value]) => `${key}=${value}`), ...plan.argv]);
}

/** A Python program that verifies `checks` on the cluster. It prints the first problem and exits 2. */
export function checkScript(checks: Check[]): string {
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
