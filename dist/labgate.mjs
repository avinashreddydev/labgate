#!/usr/bin/env node

// src/cli.ts
import { existsSync as existsSync3, readFileSync as readFileSync3 } from "node:fs";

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
async function waitFor(probe2, timeoutMs, everyMs = 2e3) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    const value = await probe2();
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
  ucfVpnHost: "secure.vpn.ucf.edu",
  ucfVpnUser: "",
  ucfVpnGroup: "",
  ucfVpnMode: "tunnel"
};
var TOP_LEVEL = ["ucfVpnHost", "ucfVpnUser", "ucfVpnGroup"];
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
  for (const key of TOP_LEVEL) config2[key] = saved[key] ?? config2[key];
  if (saved.ucfVpnMode === "proxy" || saved.ucfVpnMode === "tunnel") config2.ucfVpnMode = saved.ucfVpnMode;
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
  if (key === "ucfVpnMode") {
    if (value !== "tunnel" && value !== "proxy") throw new Fail("ucfVpnMode must be tunnel or proxy");
    config2.ucfVpnMode = value;
    return;
  }
  const topLevel = TOP_LEVEL.find((name2) => name2 === key);
  if (topLevel) {
    if (topLevel === "ucfVpnHost" && !/^[A-Za-z0-9.-]+$/.test(value)) throw new Fail("ucfVpnHost must be a host name, such as secure.vpn.ucf.edu");
    config2[topLevel] = value;
    return;
  }
  const [name, field] = key.split(".");
  const fields = ["vpn", "host", "user", "codeDir", "python", "prelude"];
  if (!name || !field || !fields.includes(field)) {
    throw new Fail(`Use CLUSTER.FIELD with one of: ${fields.join(", ")}; or ${TOP_LEVEL.join(", ")}, ucfVpnMode`);
  }
  if (field === "vpn" && value !== "uf" && value !== "ucf") throw new Fail("vpn must be uf or ucf");
  const target2 = config2.clusters[name] ??= cluster("ucf", "");
  target2[field] = value;
}

// src/keychain.ts
var KEYCHAIN_SERVICE = "labgate";
var UCF_VPN_ACCOUNT = "vpn-ucf";
var UCF_VPN_SESSION = "vpn-ucf-session";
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
function readSecret(name) {
  const result = capture("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
  return result.code === 0 ? result.out.replace(/\n$/, "") : void 0;
}
function writeSecret(name, value) {
  if (process.platform !== "darwin" || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value)) return false;
  const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -l "labgate ${name}" -w "${value}"
`;
  return capture("security", ["-i"], { input: command }).code === 0;
}

// src/ssh.ts
import { chmodSync, mkdirSync as mkdirSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";

// src/vpn.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";

// src/sso.ts
var CLIENT_VERSION = "5.1.2.42";
var CLIENT_AGENT = `AnyConnect Darwin_arm64 ${CLIENT_VERSION}`;
var CLIENT_VERSION_STRING = CLIENT_VERSION;
var BROWSER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";
var MICROSOFT_HOST = "login.microsoftonline.com";
var USE_CLIENT = "To sign in through the Cisco window instead, run: lg vpn ucf up --client";
var NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code) => {
    if (code[0] !== "#") return NAMED[code.toLowerCase()] ?? whole;
    return String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10));
  });
}
var encodeEntities = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
var Jar = class {
  cookies = [];
  /** Record one Set-Cookie header received from `host`. */
  store(host, header) {
    const [pair, ...attributes] = header.split(";");
    const equals = pair.indexOf("=");
    if (equals < 1) return;
    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    let domain = host.toLowerCase();
    let persistent = false;
    let expired = false;
    for (const attribute of attributes) {
      const [key, ...rest] = attribute.split("=");
      const text = rest.join("=").trim();
      switch (key.trim().toLowerCase()) {
        case "domain":
          if (text) domain = text.replace(/^\./, "").toLowerCase();
          break;
        case "max-age":
          persistent = true;
          expired ||= Number(text) <= 0;
          break;
        case "expires":
          persistent = true;
          expired ||= Date.parse(text) <= Date.now();
          break;
      }
    }
    if (!matches(host.toLowerCase(), domain)) return;
    this.cookies = this.cookies.filter((cookie) => !(cookie.name === name && cookie.domain === domain));
    if (!expired && value) this.cookies.push({ name, value, domain, persistent });
  }
  header(host) {
    return this.cookies.filter((cookie) => matches(host.toLowerCase(), cookie.domain)).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }
  get(host, name) {
    return this.cookies.find((cookie) => cookie.name === name && matches(host.toLowerCase(), cookie.domain))?.value;
  }
  /** The Microsoft cookies a browser would keep, as one line for the Keychain. */
  exportSession() {
    return this.cookies.filter((cookie) => cookie.persistent && matches(MICROSOFT_HOST, cookie.domain)).map((cookie) => `${cookie.name}=${cookie.value}`).join("|");
  }
  importSession(saved) {
    for (const pair of saved.split("|")) {
      const equals = pair.indexOf("=");
      if (equals > 0) this.cookies.push({ name: pair.slice(0, equals), value: pair.slice(equals + 1), domain: MICROSOFT_HOST, persistent: true });
    }
  }
};
function matches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}
async function send(jar, url, request = {}) {
  let { method = "GET", body, headers = {} } = request;
  for (let hop = 0; hop < 12; hop++) {
    const target2 = new URL(url);
    if (target2.protocol !== "https:") throw new Fail(`Sign-in was redirected to an address that is not HTTPS (${target2.host})`);
    const cookie = jar.header(target2.hostname);
    let response;
    try {
      response = await fetch(target2, {
        method,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(3e4),
        headers: { "User-Agent": BROWSER_AGENT, Accept: "*/*", ...headers, ...cookie ? { Cookie: cookie } : {} }
      });
    } catch (error) {
      throw new Fail(`Cannot reach ${target2.host}: ${error.message}`);
    }
    for (const header of response.headers.getSetCookie()) jar.store(target2.hostname, header);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      url = new URL(location, target2).href;
      if (response.status !== 307 && response.status !== 308) {
        method = "GET";
        body = void 0;
        headers = {};
      }
      continue;
    }
    return { url, status: response.status, text: await response.text() };
  }
  throw new Fail("Sign-in redirected too many times");
}
var postForm = (jar, url, fields) => send(jar, url, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
function tag(xml, name) {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return match ? decodeEntities(match[1].trim()) : void 0;
}
var envelope = (type, inner) => `<?xml version="1.0" encoding="UTF-8"?><config-auth client="vpn" type="${type}" aggregate-auth-version="2"><version who="vpn">${CLIENT_VERSION}</version><device-id>mac-intel</device-id>${inner}</config-auth>`;
function initRequest(gateway2, group) {
  return envelope(
    "init",
    `<capabilities><auth-method>single-sign-on-v2</auth-method></capabilities>` + (group ? `<group-select>${encodeEntities(group)}</group-select>` : "") + `<group-access>https://${encodeEntities(gateway2)}</group-access>`
  );
}
function parseAuthRequest(xml) {
  const loginUrl = tag(xml, "sso-v2-login");
  const opaque = /<opaque[\s\S]*?<\/opaque>/.exec(xml)?.[0];
  if (!loginUrl || !opaque) {
    const reason = tag(xml, "error") ?? tag(xml, "message");
    throw new Fail(`The VPN gateway did not offer browser-free sign-in${reason ? `: ${reason}` : ""}. ${USE_CLIENT}`);
  }
  return { loginUrl, opaque, tokenCookie: tag(xml, "sso-v2-token-cookie-name") ?? "acSamlv2Token" };
}
function authReply(opaque, token) {
  return envelope("auth-reply", `<session-token/><session-id/>${opaque}<auth><sso-token>${encodeEntities(token)}</sso-token></auth>`);
}
function parseSessionToken(xml) {
  const token = tag(xml, "session-token");
  if (!token) throw new Fail(`The VPN gateway refused the sign-in: ${tag(xml, "error") ?? tag(xml, "message") ?? "no session was issued"}`);
  return token;
}
async function gateway(jar, host, body) {
  const page = await send(jar, `https://${host}/`, {
    method: "POST",
    body,
    headers: { "User-Agent": CLIENT_AGENT, "X-Aggregate-Auth": "1", "X-Transcend-Version": "1", "Content-Type": "application/x-www-form-urlencoded" }
  });
  if (page.status !== 200) throw new Fail(`The VPN gateway answered HTTP ${page.status}`);
  return page.text;
}
function parseConfig(html) {
  const marker = html.indexOf("$Config=");
  if (marker < 0) return void 0;
  const from = marker + "$Config=".length;
  let depth = 0;
  let inString = false;
  for (let index = from; index < html.length; index++) {
    const char = html[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(from, index + 1));
      } catch {
        return void 0;
      }
    }
  }
  return void 0;
}
function parseForm(html) {
  const attribute = (element, name) => {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(element);
    return match ? decodeEntities(match[1] ?? match[2]) : void 0;
  };
  const form = /<form\b[^>]*>/i.exec(html);
  const action = form && attribute(form[0], "action");
  if (!action) return void 0;
  const fields = {};
  for (const input of html.matchAll(/<input\b[^>]*>/gi)) {
    const name = attribute(input[0], "name");
    if (name) fields[name] = attribute(input[0], "value") ?? "";
  }
  return { action, fields };
}
function microsoftUrl(address, page) {
  const url = new URL(String(address), page.url);
  if (url.protocol !== "https:" || url.hostname !== MICROSOFT_HOST) throw new Fail(`Sign-in pointed to an unexpected address (${url.host}), so it was stopped. ${USE_CLIENT}`);
  return url.href;
}
function plain(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function signInError(config2) {
  const code = String(config2.sErrorCode ?? "");
  if (code === "50126") return "Microsoft rejected the saved password. Update it with: lg password set ucf";
  if (code === "50053") return "Microsoft has locked this account after too many failed sign-ins. Wait, or reset the password at UCF.";
  if (code === "50034") return "Microsoft does not know this account. Check it with: lg config set ucfVpnUser NID@ucf.edu";
  const detail = plain(config2.strServiceExceptionMessage ?? config2.sErrTxt ?? config2.strMainMessage);
  return `Microsoft refused the sign-in${code ? ` (error ${code})` : ""}${detail ? `: ${detail}` : ""}. ${USE_CLIENT}`;
}
async function api(jar, url, config2, payload) {
  const page = await send(jar, url, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      Accept: "application/json",
      canary: String(config2.apiCanary ?? ""),
      "client-request-id": String(config2.correlationId ?? ""),
      hpgact: String(config2.hpgact ?? ""),
      hpgid: String(config2.hpgid ?? ""),
      hpgrequestid: String(config2.sessionId ?? "")
    }
  });
  try {
    return JSON.parse(page.text);
  } catch {
    throw new Fail(`Microsoft's MFA service gave an unreadable answer (HTTP ${page.status}). ${USE_CLIENT}`);
  }
}
var MFA_METHODS = ["PhoneAppNotification", "PhoneAppOTP", "OneWaySMS"];
async function secondFactor(page, config2, options2) {
  const proofs = config2.arrUserProofs ?? [];
  const proof = proofs.find((entry) => entry.isDefault && MFA_METHODS.includes(entry.authMethodId)) ?? proofs.find((entry) => MFA_METHODS.includes(entry.authMethodId));
  if (!proof) throw new Fail(`This account's MFA method (${proofs.map((entry) => entry.authMethodId).join(", ") || "unknown"}) is not supported here. ${USE_CLIENT}`);
  const method = proof.authMethodId;
  const push = method === "PhoneAppNotification";
  let state = await api(options2.jar, microsoftUrl(config2.urlBeginAuth, page), config2, {
    AuthMethodId: method,
    Method: "BeginAuth",
    ctx: config2.sCtx,
    flowToken: config2.sFT
  });
  if (!state.Success) throw new Fail(`Microsoft could not start MFA: ${state.Message || state.ResultValue || "no reason given"}`);
  let code = "";
  if (push) step(state.Entropy ? `Open Microsoft Authenticator and enter ${bold(String(state.Entropy))}` : "Approve the sign-in in Microsoft Authenticator");
  else code = await ask(method === "OneWaySMS" ? "Code from the text message:" : "Code from your authenticator app:");
  const deadline = Date.now() + options2.timeoutSeconds * 1e3;
  for (let poll = 1; ; poll++) {
    const reply = await api(options2.jar, microsoftUrl(config2.urlEndAuth, page), config2, {
      AuthMethodId: method,
      Method: "EndAuth",
      SessionId: state.SessionId,
      FlowToken: state.FlowToken,
      Ctx: state.Ctx,
      AdditionalAuthData: code,
      PollCount: poll
    });
    state = { ...state, FlowToken: reply.FlowToken || state.FlowToken, Ctx: reply.Ctx || state.Ctx, SessionId: reply.SessionId || state.SessionId };
    if (reply.Success) break;
    if (!push || reply.Retry === false) throw new Fail(`MFA was not approved: ${reply.Message || reply.ResultValue || "denied"}`);
    if (Date.now() > deadline) throw new Fail(`MFA was not approved within ${options2.timeoutSeconds}s`);
    await sleep(2e3);
  }
  return postForm(options2.jar, microsoftUrl(config2.urlPost, page), {
    type: "22",
    request: state.Ctx,
    mfaAuthMethod: method,
    canary: String(config2.canary ?? ""),
    otc: code,
    rememberMFA: "false",
    login: options2.user,
    flowToken: state.FlowToken,
    hpgrequestid: String(config2.sessionId ?? ""),
    sacxt: "",
    hideSmsInMfaProofs: "false",
    i19: "5000"
  });
}
async function microsoft(start, options2) {
  let page = start;
  let passwordSent = false;
  for (let turn = 0; turn < 10; turn++) {
    const form = parseForm(page.text);
    if (form?.fields.SAMLResponse) {
      const action = new URL(form.action, page.url);
      if (action.hostname !== options2.gateway) throw new Fail(`Microsoft addressed the sign-in to ${action.host}, not the VPN gateway, so it was stopped.`);
      await postForm(options2.jar, action.href, form.fields);
      return;
    }
    const config2 = parseConfig(page.text);
    if (!config2) {
      if (form && Object.keys(form.fields).length) {
        page = await postForm(options2.jar, microsoftUrl(form.action, page), form.fields);
        continue;
      }
      throw new Fail(`Sign-in stopped at a page lg does not understand (${new URL(page.url).host}). ${USE_CLIENT}`);
    }
    const common = { canary: String(config2.canary ?? ""), ctx: String(config2.sCtx ?? ""), flowToken: String(config2.sFT ?? ""), hpgrequestid: String(config2.sessionId ?? "") };
    switch (config2.pgid) {
      case "ConvergedSignIn":
        if (passwordSent) throw new Fail(signInError(config2));
        passwordSent = true;
        page = await postForm(options2.jar, microsoftUrl(config2.urlPost, page), {
          ...common,
          i13: "0",
          login: options2.user,
          loginfmt: options2.user,
          type: "11",
          LoginOptions: "3",
          passwd: options2.password(),
          ps: "2",
          NewUser: "1",
          fspost: "0",
          i21: "0",
          CookieDisclosure: "0",
          IsFidoSupported: "0",
          isSignupPost: "0",
          i19: "20000"
        });
        break;
      case "ConvergedTFA":
        page = await secondFactor(page, config2, options2);
        break;
      case "KmsiInterrupt":
        page = await postForm(options2.jar, microsoftUrl(config2.urlPost, page), { ...common, LoginOptions: "1", type: "28", i19: "3000" });
        break;
      case "ConvergedError":
        throw new Fail(signInError(config2));
      default:
        throw new Fail(`Microsoft asked for a step lg cannot do in the terminal (${config2.pgid ?? "unknown page"}). ${USE_CLIENT}`);
    }
  }
  throw new Fail(`Sign-in did not finish. ${USE_CLIENT}`);
}
async function sessionCookie(options2) {
  const request = parseAuthRequest(await gateway(options2.jar, options2.gateway, initRequest(options2.gateway, options2.group)));
  if (new URL(request.loginUrl).hostname !== options2.gateway) throw new Fail(`The VPN gateway sent sign-in to an unexpected address (${new URL(request.loginUrl).host})`);
  await microsoft(await send(options2.jar, request.loginUrl), options2);
  const token = options2.jar.get(options2.gateway, request.tokenCookie);
  if (!token) throw new Fail(`The VPN gateway did not accept Microsoft's sign-in. ${USE_CLIENT}`);
  return parseSessionToken(await gateway(options2.jar, options2.gateway, authReply(request.opaque, token)));
}
async function probe(gatewayHost, group) {
  const jar = new Jar();
  const request = parseAuthRequest(await gateway(jar, gatewayHost, initRequest(gatewayHost, group)));
  const page = await send(jar, request.loginUrl);
  const config2 = parseConfig(page.text);
  if (new URL(page.url).hostname !== MICROSOFT_HOST || config2?.pgid !== "ConvergedSignIn") {
    throw new Fail(`sign-in page at ${new URL(page.url).host} is not the one lg knows (${config2?.pgid ?? "no page settings"})`);
  }
  return tag(request.opaque, "tunnel-group") ?? "default group";
}

// src/vpn.ts
var EDUVPN_APP = "/Applications/eduVPN.app";
var CISCO_APP = "/Applications/Cisco/Cisco Secure Client.app";
var CISCO_CLI = "/opt/cisco/secureclient/bin/vpn";
var CAMPUS_LABEL = {
  uf: "UF eduVPN",
  ucf: "UCF VPN"
};
function openconnectPath() {
  return ["/opt/homebrew/bin/openconnect", "/usr/local/bin/openconnect"].find((path) => existsSync2(path));
}
function ocproxyPath() {
  return ["/opt/homebrew/bin/ocproxy", "/usr/local/bin/ocproxy"].find((path) => existsSync2(path));
}
var PROXY_PORT = 11080;
var pidFile = () => join2(process.env.LABGATE_HOME ?? join2(homedir2(), ".labgate"), "ucf-openconnect.pid");
function tunnelPid() {
  return tunnel()?.pid;
}
function tunnel() {
  let pid;
  try {
    pid = Number(readFileSync2(pidFile(), "utf8").trim());
  } catch {
    return void 0;
  }
  if (!Number.isInteger(pid) || pid <= 1) return void 0;
  const command = capture("ps", ["-p", String(pid), "-o", "command="]).out;
  return /openconnect/.test(command) ? { pid, proxy: command.includes("--script-tun") } : void 0;
}
function openconnectArgv(program, gateway2, ocproxy) {
  return [
    program,
    "--protocol=anyconnect",
    "--cookie-on-stdin",
    "--background",
    "--quiet",
    "--syslog",
    `--pid-file=${pidFile()}`,
    ...ocproxy ? ["--script-tun", "--script", `${ocproxy} -D ${PROXY_PORT} -k 30`] : [],
    `--useragent=${CLIENT_AGENT}`,
    `--version-string=${CLIENT_VERSION_STRING}`,
    "--os=mac-intel",
    `https://${gateway2}`
  ];
}
function sshProxyCommand(campus) {
  return campus === "ucf" && tunnel()?.proxy ? `/usr/bin/nc -X 5 -x 127.0.0.1:${PROXY_PORT} %h %p` : void 0;
}
function proxyReachable(host, port) {
  return capture("/usr/bin/nc", ["-z", "-X", "5", "-x", `127.0.0.1:${PROXY_PORT}`, host, String(port)], { timeoutMs: 8e3 }).code === 0;
}
function terminalSignIn(ucf) {
  return !!ucf && !ucf.useClient && hasSavedPassword(UCF_VPN_ACCOUNT);
}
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
  const running = tunnel();
  if (running) return { state: "connected", note: running.proxy ? `openconnect, SSH only through a proxy on 127.0.0.1:${PROXY_PORT}` : "openconnect" };
  if (!existsSync2(CISCO_CLI)) {
    if (openconnectPath()) return { state: "disconnected", note: "openconnect" };
    return { state: "missing", note: "Cisco Secure Client is not installed. Get it from https://secure.vpn.ucf.edu/" };
  }
  const result = capture(CISCO_CLI, ["state"], { timeoutMs: 15e3 });
  const state = parseCiscoState(result.out);
  return state ? { state, note: "Cisco Secure Client" } : { state: "disconnected", note: "the Cisco agent did not report a state" };
}
function plan(campus, action, gateway2, ucf) {
  if (campus === "uf") {
    return action === "up" ? ["scutil --nc start <eduVPN service>", shellJoin(["open", "-a", EDUVPN_APP]), "scutil --nc status <eduVPN service>   # until Connected"] : ["scutil --nc stop <eduVPN service>"];
  }
  if (action === "up" && terminalSignIn(ucf)) {
    const signIn = `# sign in to Microsoft as ${ucf.user || "ucfVpnUser"}: password from the Keychain, MFA on your phone`;
    const program = openconnectPath() ?? "openconnect";
    return ucf.mode === "proxy" ? [signIn, shellJoin(openconnectArgv(program, gateway2, ocproxyPath() ?? "ocproxy"))] : ["sudo -v", signIn, shellJoin(["sudo", ...openconnectArgv(program, gateway2)])];
  }
  return action === "up" ? [shellJoin(["open", "-a", CISCO_APP]), `${CISCO_CLI} state   # until Connected to ${gateway2}`] : ["kill -INT <openconnect pid>   # when lg opened the tunnel, with sudo in tunnel mode", `${CISCO_CLI} disconnect`];
}
async function terminalUp(ucf, options2) {
  const label = CAMPUS_LABEL.ucf;
  const program = openconnectPath();
  if (!program) throw new Fail("Terminal sign-in needs openconnect. Install it with: brew install openconnect");
  if (!ucf.user) throw new Fail("Set your UCF sign-in name first: lg config set ucfVpnUser NID@ucf.edu");
  const ocproxy = ucf.mode === "proxy" ? ocproxyPath() : void 0;
  if (ucf.mode === "proxy") {
    if (!ocproxy) throw new Fail("Proxy mode needs ocproxy. Install it with: brew install ocproxy");
    if (capture("/usr/bin/nc", ["-z", "127.0.0.1", String(PROXY_PORT)], { timeoutMs: 3e3 }).code === 0) {
      throw new Fail(`Port ${PROXY_PORT} on this Mac is already in use, so the SSH proxy cannot start there`);
    }
  } else {
    step(`${label}: openconnect needs sudo to create the tunnel. Your Mac password may be asked for.`);
    if (run("sudo", ["-v"]) !== 0) throw new Fail("sudo was not authorized, so the tunnel was not opened");
  }
  const jar = new Jar();
  const saved = readSecret(UCF_VPN_SESSION);
  if (saved) jar.importSession(saved);
  step(`${label}: signing in to Microsoft as ${ucf.user}`);
  const cookie = await sessionCookie({
    gateway: options2.gateway,
    group: ucf.group,
    user: ucf.user,
    timeoutSeconds: options2.timeoutSeconds,
    jar,
    password: () => {
      const password2 = readSecret(UCF_VPN_ACCOUNT);
      if (!password2) throw new Fail("The saved UCF VPN password could not be read from the Keychain. Save it again: lg password set ucf");
      return password2;
    }
  });
  const session = jar.exportSession();
  if (session) writeSecret(UCF_VPN_SESSION, session);
  mkdirSync2(dirname2(pidFile()), { recursive: true });
  const [first, ...argv] = ocproxy ? openconnectArgv(program, options2.gateway, ocproxy) : ["sudo", ...openconnectArgv(program, options2.gateway)];
  const result = spawnSync2(first, argv, { input: `${cookie}
`, stdio: ["pipe", "inherit", "inherit"] });
  if (result.error || result.status !== 0) throw new Fail(`openconnect could not open the tunnel${result.error ? `: ${result.error.message}` : ` (exit ${result.status})`}`);
  const running = await waitFor(() => tunnelPid() ? true : void 0, 15e3, 500);
  if (!running) throw new Fail(`openconnect started but the tunnel is not running. See: log show --last 2m --predicate 'process == "openconnect"'`);
}
async function up(campus, options2) {
  const label = CAMPUS_LABEL[campus];
  if (options2.dryRun) {
    for (const line of plan(campus, "up", options2.gateway, options2.ucf)) console.log(line);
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
  } else if (terminalSignIn(options2.ucf)) {
    await terminalUp(options2.ucf, options2);
    ok(`${label} is connected`);
    return true;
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
  const pid = campus === "ucf" ? tunnelPid() : void 0;
  if (campus === "uf") {
    const service = eduvpnService();
    if (service) capture("scutil", ["--nc", "stop", service.id]);
  } else if (pid) {
    try {
      process.kill(pid, "SIGINT");
    } catch {
      step(`${label}: stopping openconnect needs sudo`);
      run("sudo", ["kill", "-INT", String(pid)]);
    }
    for (let wait = 0; wait < 20 && tunnelPid(); wait++) capture("sleep", ["0.5"]);
  } else {
    capture(CISCO_CLI, ["disconnect"], { timeoutMs: 3e4 });
  }
  if (status(campus).state === "disconnected") ok(`${label} disconnected`);
  else warn(`${label} is still up. Disconnect it in the client.`);
}

// src/ssh.ts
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
function useSavedPassword(name) {
  if (!hasSavedPassword(name)) return;
  const directory = process.env.LABGATE_HOME ?? join3(homedir3(), ".labgate");
  const script = join3(directory, "askpass.sh");
  mkdirSync3(directory, { recursive: true });
  writeFileSync2(script, ASKPASS);
  chmodSync(script, 448);
  process.env.SSH_ASKPASS = script;
  process.env.SSH_ASKPASS_REQUIRE = "prefer";
  process.env.LABGATE_ASKPASS_ACCOUNT = name;
}
function target(name, cluster2) {
  useSavedPassword(name);
  const proxy = sshProxyCommand(cluster2.vpn);
  if (proxy) process.env.LABGATE_SSH_PROXY = proxy;
  else delete process.env.LABGATE_SSH_PROXY;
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
    `ControlPath=${join3(homedir3(), ".ssh", "labgate-%C")}`,
    "-o",
    "ControlPersist=8h",
    ...process.env.LABGATE_SSH_PROXY ? ["-o", `ProxyCommand=${process.env.LABGATE_SSH_PROXY}`] : [],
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

// src/cli.ts
var VERSION = true ? "0.4.0" : "dev";
var INSTALL_URL = process.env.LABGATE_INSTALL_URL ?? "https://raw.githubusercontent.com/avinashreddydev/labgate/main/install.sh";
var HELP = `${bold("lg")} ${VERSION} (labgate): campus VPN, SSH, and Slurm jobs from a Mac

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
var BOOLEAN_FLAGS = ["dry-run", "yes", "no-vpn", "client", "net", "follow", "remote", "submit", "help", "version"];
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
function ucfSignIn(config2, args) {
  return { user: config2.ucfVpnUser, group: config2.ucfVpnGroup, mode: config2.ucfVpnMode, useClient: args.flags.has("client") };
}
async function loginNodeReachable(cluster2) {
  return sshProxyCommand(cluster2.vpn) ? proxyReachable(cluster2.host, 22) : tcpReachable(cluster2.host, 22);
}
async function up2(name, cluster2, args) {
  const config2 = loadConfig();
  let dest = target(name, cluster2);
  const dryRun = args.flags.has("dry-run");
  let newTunnel = false;
  if (!args.flags.has("no-vpn")) {
    newTunnel = await up(cluster2.vpn, { gateway: config2.ucfVpnHost, timeoutSeconds: timeoutSeconds(args), dryRun, ucf: ucfSignIn(config2, args) });
  }
  if (dryRun) {
    console.log(shellJoin(sshArgv(dest, "hostname")));
    return 0;
  }
  dest = target(name, cluster2);
  if (newTunnel) closeMaster(dest);
  else if (dropStaleMaster(dest)) warn(`The earlier SSH connection to ${name} had stopped answering, so it was closed`);
  if (!masterAlive(dest)) {
    const reachable = await waitFor(async () => await loginNodeReachable(cluster2) ? true : void 0, 2e4);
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
  if (hasSavedPassword(UCF_VPN_ACCOUNT)) {
    check(!!openconnectPath(), `UCF terminal sign-in: openconnect ${openconnectPath() ?? "is missing. Install it with: brew install openconnect"}`);
    if (config2.ucfVpnMode === "proxy") check(!!ocproxyPath(), `UCF proxy mode: ocproxy ${ocproxyPath() ?? "is missing. Install it with: brew install ocproxy"}`);
    check(!!config2.ucfVpnUser, `UCF terminal sign-in: ${config2.ucfVpnUser ? `signs in as ${config2.ucfVpnUser}` : "no sign-in name. Run: lg config set ucfVpnUser NID@ucf.edu"}`);
    if (args.flags.has("net")) {
      try {
        check(true, `UCF terminal sign-in: gateway and Microsoft sign-in page answer as expected (${await probe(config2.ucfVpnHost, config2.ucfVpnGroup)})`);
      } catch (error) {
        check(false, `UCF terminal sign-in: ${error.message}`);
      }
    }
  } else {
    console.log(dim("UCF sign-in uses the Cisco window. For terminal sign-in: lg config set ucfVpnUser NID@ucf.edu, then lg password set ucf"));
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
      const reachable = await loginNodeReachable(cluster2);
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
    input = readFileSync3(script, "utf8");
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
function vpnPassword(action, settings) {
  if (action === "set") {
    console.log("Type your UCF (Microsoft) sign-in password. It is stored in your macOS login Keychain, not in labgate's files.");
    if (savePassword(UCF_VPN_ACCOUNT) !== 0) throw new Fail("The password was not saved");
    clearPassword(UCF_VPN_SESSION);
    ok("Saved. lg vpn ucf up now signs in from the terminal and opens the tunnel with openconnect.");
    if (!settings.ucfVpnUser) warn("Set your sign-in name too: lg config set ucfVpnUser NID@ucf.edu");
    if (!openconnectPath()) warn("openconnect is not installed. Run: brew install openconnect");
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
function password(args) {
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
      const settings = loadConfig();
      const gateway2 = settings.ucfVpnHost;
      const dryRun = args.flags.has("dry-run");
      if (action === "up") await up(second, { gateway: gateway2, timeoutSeconds: timeoutSeconds(args), dryRun, ucf: ucfSignIn(settings, args) });
      else if (action === "down") down(second, { gateway: gateway2, dryRun });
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
