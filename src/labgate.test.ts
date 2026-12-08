import assert from "node:assert/strict";
import { test } from "node:test";

process.env.LABGATE_NO_MAIN = "1";
const { parseArgs, parseJobId } = await import("./cli.ts");
const { DEFAULTS, setKey } = await import("./config.ts");
const { sshArgv } = await import("./ssh.ts");
const { quote, remotePath, shellJoin } = await import("./util.ts");
const { parseCiscoState, parseScutilList, parseSessionExpiry } = await import("./vpn.ts");

test("shell quoting survives spaces and single quotes", () => {
  assert.equal(quote("plain/path-1.txt"), "plain/path-1.txt");
  assert.equal(quote("it's here"), `'it'\\''s here'`);
  assert.equal(shellJoin(["sbatch", "--job-name", "my job"]), "sbatch --job-name 'my job'");
});

test("remote paths keep a leading tilde for the remote shell", () => {
  assert.equal(remotePath("~/Model Recipes"), `"$HOME"/'Model Recipes'`);
  assert.equal(remotePath("/blue/lab/run"), "/blue/lab/run");
});

test("eduVPN service is read from scutil", () => {
  const list = `Available network connection services in the current set (*=enabled):
* (Disconnected)   6AC8D39F-0000-4A69-9AC1-50467AB4F81B VPN (org.eduvpn.app) "eduVPN" [VPN:org.eduvpn.app]
* (Connected)      11111111-0000-4A69-9AC1-50467AB4F81B VPN (com.other.app) "Other" [VPN:com.other.app]`;
  assert.deepEqual(parseScutilList(list), { id: "6AC8D39F-0000-4A69-9AC1-50467AB4F81B", state: "disconnected" });
  assert.equal(parseScutilList("no services"), undefined);
  assert.equal(parseSessionExpiry("  sessionExpiresAt : 1781715421\n")?.getTime(), 1781715421000);
});

test("the last Cisco state line wins", () => {
  const out = "  >> state: Unknown\n  >> state: Disconnected\n  >> state: Connected\n  >> notice: Connected to UCF.";
  assert.equal(parseCiscoState(out), "connected");
  assert.equal(parseCiscoState("  >> state: Reconnecting"), "connecting");
  assert.equal(parseCiscoState("garbage"), undefined);
});

test("labgate flags are split from sbatch and recipe arguments", () => {
  const submit = parseArgs(["submit", "hpg", "job.sbatch", "--chdir", "/blue/x", "--dry-run", "--", "--time=1:00:00", "--qos", "lab"]);
  assert.deepEqual(submit.words, ["submit", "hpg", "job.sbatch"]);
  assert.deepEqual(submit.rest, ["--time=1:00:00", "--qos", "lab"]);
  assert.equal(submit.values.chdir, "/blue/x");
  assert.ok(submit.flags.has("dry-run"));

  const recipe = parseArgs(["recipe", "hpg", "--submit", "plan-train", "capybara-sft-tp2", "--model", "/m", "--check"]);
  assert.deepEqual(recipe.words, ["recipe", "hpg", "plan-train", "capybara-sft-tp2", "--model", "/m", "--check"]);
  assert.ok(recipe.flags.has("submit"));

  assert.deepEqual(parseArgs(["ssh", "hpg", "tail", "-f", "log"]).words, ["ssh", "hpg", "tail", "-f", "log"]);
  assert.throws(() => parseArgs(["jobs", "hpg", "--bogus"]), /Unknown flag/);
});

test("job ids come from sbatch output", () => {
  assert.equal(parseJobId("Submitted batch job 4812345\n"), "4812345");
  assert.equal(parseJobId("sbatch: error: invalid account"), undefined);
});

test("config keys are validated", () => {
  const config = structuredClone(DEFAULTS);
  setKey(config, "hpg.user", "jdoe.ucf");
  assert.equal(config.clusters.hpg.user, "jdoe.ucf");
  assert.throws(() => setKey(config, "hpg.password", "x"), /CLUSTER\.FIELD/);
  assert.throws(() => setKey(config, "hpg.vpn", "mit"), /uf or ucf/);
});

test("ssh reuses one control connection", () => {
  const argv = sshArgv("jdoe@hpg.rc.ufl.edu", "squeue --me");
  assert.equal(argv[0], "ssh");
  assert.ok(argv.includes("ControlMaster=auto"));
  assert.deepEqual(argv.slice(-2), ["jdoe@hpg.rc.ufl.edu", "squeue --me"]);
});
