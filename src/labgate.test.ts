import assert from "node:assert/strict";
import { test } from "node:test";

process.env.LABGATE_NO_MAIN = "1";
const { parseArgs, parseJobId, recipeOptions } = await import("./cli.ts");
const recipes = await import("./recipes.ts");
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

const TRAIN = { model: "/blue/m", dataset: "/blue/d", output: "/blue/o", image: "/blue/i.sif", "slime-source": "/blue/s" };

test("profiles inherit settings and append flags", () => {
  const tp4 = recipes.PROFILES["golem-300k-tp4"];
  assert.equal(tp4.gpus, 4);
  assert.equal(tp4.prefill_chunk_size, 8192);
  assert.deepEqual(tp4.flags, recipes.PROFILES["golem-300k-tp2"].flags);
  const dspark = recipes.PROFILES["capybara-grpo-tp2-dspark"];
  assert.equal(dspark.objective, "grpo");
  assert.deepEqual(dspark.flags?.slice(-4), ["--speculation", "dspark", "--dspark-block", "7"]);
});

test("a training plan renders one sbatch line", () => {
  const { plan, checks } = recipes.trainingPlan("capybara-sft-tp2", { ...TRAIN, account: "lab", walltime: "4:00:00" }, "/code");
  assert.deepEqual(plan.argv.slice(0, 9), [
    "sbatch", "--chdir=/code", "--gres=gpu:b200:2", "--cpus-per-task=4", "--mem=28G", "--time=4:00:00", "--account", "lab",
    "/code/training/capybara/native.sbatch",
  ]);
  assert.equal(plan.environment.CAPYBARA_EXPECT_MODE, "sft");
  assert.ok(!plan.argv.includes("--reward"));
  assert.ok(recipes.planAsShell(plan).startsWith("env CAPYBARA_SLIME_IMAGE=/blue/i.sif "));
  assert.deepEqual(checks[0], { kind: "absent", path: "/blue/o" });
  assert.ok(checks.some((check) => check.kind === "manifest-mode" && check.expect === "sft"));
});

test("GRPO plans carry a reward and reject bad options", () => {
  const { plan } = recipes.trainingPlan("capybara-grpo-tp2-smoke", TRAIN, "/code");
  assert.equal(plan.argv.at(-1), "/code/training/capybara/fixtures/synthetic_reward.py:score");
  assert.throws(() => recipes.trainingPlan("capybara-sft-tp2", { ...TRAIN, reward: "a:b" }, "/code"), /Only GRPO/);
  assert.throws(() => recipes.trainingPlan("capybara-sft-tp2", { ...TRAIN, "final-save-buffer": "5" }, "/code"), /final-save buffer/);
  assert.throws(() => recipes.trainingPlan("capybara-sft-tp2", { ...TRAIN, model: "relative" }, "/code"), /absolute path/);
  assert.throws(() => recipes.trainingPlan("capybara-grpo-tp2-dspark", TRAIN, "/code"), /--draft/);
});

test("serving plans stay on loopback and differ by model", () => {
  const golem = recipes.servingPlan("golem-attention-dp2", { model: "/m", image: "/i.sif", "sglang-source": "/sg" }).plan;
  assert.equal(golem.environment.APPTAINERENV_PYTHONPATH, "/sg");
  assert.equal(golem.argv[golem.argv.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(golem.argv[golem.argv.indexOf("--chunked-prefill-size") + 1], "16384");
  const capybara = recipes.servingPlan("capybara-serve-tp1", { model: "/m", image: "/i.sif", "context-length": "1000" }).plan;
  assert.ok(capybara.argv.includes("--contain"));
  assert.equal(capybara.argv[capybara.argv.indexOf("--context-length") + 1], "1000");
  assert.throws(() => recipes.servingPlan("capybara-serve-tp1", { model: "/m", image: "/i.sif", "sglang-source": "/sg" }), /Golem/);
  assert.throws(() => recipes.servingPlan("mariana", { model: "/m", image: "/i.sif" }), /Choose a serving profile/);
});

test("recipe options accept both --flag value and --flag=value", () => {
  const parsed = recipeOptions(["capybara-sft-tp2", "--model", "/m", "--walltime=4:00:00", "--check"]);
  assert.deepEqual(parsed.positional, ["capybara-sft-tp2"]);
  assert.deepEqual(parsed.options, { model: "/m", walltime: "4:00:00" });
  assert.ok(parsed.flags.has("check"));
  assert.throws(() => recipeOptions(["--bogus"]), /Unknown recipe flag/);
});

const sso = await import("./sso.ts");

test("gateway sign-in request is read and answered", () => {
  const xml = `<config-auth client="vpn" type="auth-request"><opaque is-for="sg"><tunnel-group>UCF_Students_ADFS</tunnel-group><config-hash>1</config-hash></opaque>
<auth id="main"><sso-v2-login>https://vpn.example.edu/+CSCOE+/saml/sp/login?ctx=1&#x26;acsamlcap=v2</sso-v2-login>
<sso-v2-token-cookie-name>acSamlv2Token</sso-v2-token-cookie-name></auth></config-auth>`;
  const request = sso.parseAuthRequest(xml);
  assert.equal(request.loginUrl, "https://vpn.example.edu/+CSCOE+/saml/sp/login?ctx=1&acsamlcap=v2");
  assert.equal(request.tokenCookie, "acSamlv2Token");
  const reply = sso.authReply(request.opaque, "tok<en");
  assert.match(reply, /type="auth-reply"/);
  assert.ok(reply.includes(request.opaque));
  assert.ok(reply.includes("<sso-token>tok&#60;en</sso-token>"));
  assert.match(sso.initRequest("vpn.example.edu", "UCF Students"), /<group-select>UCF Students<\/group-select>/);
  assert.doesNotMatch(sso.initRequest("vpn.example.edu", ""), /group-select/);
  assert.equal(sso.parseSessionToken("<config-auth type=\"complete\"><session-token>ABC@123</session-token></config-auth>"), "ABC@123");
  assert.throws(() => sso.parseSessionToken("<config-auth><error id=\"13\">Login failed.</error></config-auth>"), /Login failed/);
  assert.throws(() => sso.parseAuthRequest("<config-auth><auth><message>Enter password</message></auth></config-auth>"), /Enter password/);
});

test("Microsoft page settings and self-posting forms are read", () => {
  const html = `<script>//<![CDATA[\n$Config={"pgid":"ConvergedTFA","sFT":"a};b","nested":{"x":"q\\"}"},"arrUserProofs":[{"authMethodId":"PhoneAppNotification","isDefault":true}]};\n//]]></script>`;
  const config = sso.parseConfig(html)!;
  assert.equal(config.pgid, "ConvergedTFA");
  assert.equal(config.sFT, "a};b");
  assert.equal(config.arrUserProofs[0].authMethodId, "PhoneAppNotification");
  assert.equal(sso.parseConfig("<html>nothing</html>"), undefined);
  const form = sso.parseForm(`<form method="POST" name="hiddenform" action="https://vpn.example.edu/+CSCOE+/saml/sp/acs?tgname=A&amp;b=1">
<input type="hidden" name="SAMLResponse" value="PHNhbWw+&#x2b;x==" /><input type='hidden' value='ctx=1' name='RelayState'/><input type="submit" value="Go"/></form>`)!;
  assert.equal(form.action, "https://vpn.example.edu/+CSCOE+/saml/sp/acs?tgname=A&b=1");
  assert.deepEqual(form.fields, { SAMLResponse: "PHNhbWw++x==", RelayState: "ctx=1" });
  assert.equal(sso.parseForm("<p>no form</p>"), undefined);
});

test("cookie jar keeps cookies to their own site and saves only lasting Microsoft ones", () => {
  const jar = new sso.Jar();
  jar.store("login.microsoftonline.com", "ESTSAUTHPERSISTENT=keep; domain=.login.microsoftonline.com; expires=Fri, 01-Jan-2100 00:00:00 GMT; path=/; secure");
  jar.store("login.microsoftonline.com", "esctx=temp; path=/; secure");
  jar.store("vpn.example.edu", "acSamlv2Token=tok; path=/; secure");
  jar.store("vpn.example.edu", "evil=1; domain=login.microsoftonline.com");
  assert.equal(jar.header("login.microsoftonline.com"), "ESTSAUTHPERSISTENT=keep; esctx=temp");
  assert.equal(jar.get("vpn.example.edu", "acSamlv2Token"), "tok");
  assert.equal(jar.get("login.microsoftonline.com", "acSamlv2Token"), undefined);
  assert.equal(jar.exportSession(), "ESTSAUTHPERSISTENT=keep");
  jar.store("login.microsoftonline.com", "esctx=; expires=Thu, 01-Jan-1970 00:00:00 GMT");
  assert.equal(jar.header("login.microsoftonline.com"), "ESTSAUTHPERSISTENT=keep");
  const restored = new sso.Jar();
  restored.importSession(jar.exportSession());
  assert.equal(restored.header("login.microsoftonline.com"), "ESTSAUTHPERSISTENT=keep");
  assert.equal(restored.header("example.com"), "");
});

test("UCF VPN settings are top-level config keys", () => {
  const config = structuredClone(DEFAULTS);
  setKey(config, "ucfVpnUser", "ab123456@ucf.edu");
  setKey(config, "ucfVpnGroup", "UCF Students");
  assert.equal(config.ucfVpnUser, "ab123456@ucf.edu");
  assert.equal(config.ucfVpnGroup, "UCF Students");
  assert.throws(() => setKey(config, "ucfVpnHost", "https://bad/host"), /host name/);
  assert.equal(config.ucfVpnMode, "tunnel");
  setKey(config, "ucfVpnMode", "proxy");
  assert.equal(config.ucfVpnMode, "proxy");
  assert.throws(() => setKey(config, "ucfVpnMode", "socks"), /tunnel or proxy/);
});

test("ssh goes through the campus proxy only while one is running", () => {
  delete process.env.LABGATE_SSH_PROXY;
  assert.ok(!sshArgv("newton").some((word) => word.startsWith("ProxyCommand=")));
  process.env.LABGATE_SSH_PROXY = "/usr/bin/nc -X 5 -x 127.0.0.1:11080 %h %p";
  assert.ok(sshArgv("newton").includes("ProxyCommand=/usr/bin/nc -X 5 -x 127.0.0.1:11080 %h %p"));
  delete process.env.LABGATE_SSH_PROXY;
});
