// Sign in to the UCF VPN gateway from the terminal, with no browser window.
//
// The gateway (a Cisco ASA) hands out a SAML sign-in URL at Microsoft Entra ID. This module walks that
// sign-in over HTTPS: the caller supplies the password, the Authenticator number is printed for the user
// to approve on their phone, and the resulting token is traded at the gateway for a session cookie that
// openconnect uses to open the tunnel.
//
// Microsoft's sign-in pages are not a public API. The password is sent once, only to Microsoft, and when
// a page appears that this module does not know it stops instead of guessing.
import { ask, bold, Fail, sleep, step } from "./util.ts";

const CLIENT_VERSION = "5.1.2.42";
export const CLIENT_AGENT = `AnyConnect Darwin_arm64 ${CLIENT_VERSION}`;
export const CLIENT_VERSION_STRING = CLIENT_VERSION;
const BROWSER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";
const MICROSOFT_HOST = "login.microsoftonline.com";
const USE_CLIENT = "To sign in through the Cisco window instead, run: lg vpn ucf up --client";

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code: string) => {
    if (code[0] !== "#") return NAMED[code.toLowerCase()] ?? whole;
    return String.fromCodePoint(code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10));
  });
}

const encodeEntities = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

// ---- Cookies ----

interface Cookie {
  name: string;
  value: string;
  domain: string;
  /** Has an expiry, so a browser would keep it across restarts. */
  persistent: boolean;
}

export class Jar {
  cookies: Cookie[] = [];

  /** Record one Set-Cookie header received from `host`. */
  store(host: string, header: string): void {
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
    // A site may only set cookies for itself or a parent domain.
    if (!matches(host.toLowerCase(), domain)) return;
    this.cookies = this.cookies.filter((cookie) => !(cookie.name === name && cookie.domain === domain));
    if (!expired && value) this.cookies.push({ name, value, domain, persistent });
  }

  header(host: string): string {
    return this.cookies.filter((cookie) => matches(host.toLowerCase(), cookie.domain)).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }

  get(host: string, name: string): string | undefined {
    return this.cookies.find((cookie) => cookie.name === name && matches(host.toLowerCase(), cookie.domain))?.value;
  }

  /** The Microsoft cookies a browser would keep, as one line for the Keychain. */
  exportSession(): string {
    return this.cookies
      .filter((cookie) => cookie.persistent && matches(MICROSOFT_HOST, cookie.domain))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("|");
  }

  importSession(saved: string): void {
    for (const pair of saved.split("|")) {
      const equals = pair.indexOf("=");
      if (equals > 0) this.cookies.push({ name: pair.slice(0, equals), value: pair.slice(equals + 1), domain: MICROSOFT_HOST, persistent: true });
    }
  }
}

function matches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

// ---- HTTPS ----

interface Page {
  url: string;
  status: number;
  text: string;
}

interface Request {
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
}

/** One request, following redirects by hand so every hop stays on HTTPS and its cookies are kept. */
async function send(jar: Jar, url: string, request: Request = {}): Promise<Page> {
  let { method = "GET", body, headers = {} } = request;
  for (let hop = 0; hop < 12; hop++) {
    const target = new URL(url);
    if (target.protocol !== "https:") throw new Fail(`Sign-in was redirected to an address that is not HTTPS (${target.host})`);
    const cookie = jar.header(target.hostname);
    let response: Response;
    try {
      response = await fetch(target, {
        method,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(30000),
        headers: { "User-Agent": BROWSER_AGENT, Accept: "*/*", ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      });
    } catch (error) {
      throw new Fail(`Cannot reach ${target.host}: ${(error as Error).message}`);
    }
    for (const header of response.headers.getSetCookie()) jar.store(target.hostname, header);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      url = new URL(location, target).href;
      if (response.status !== 307 && response.status !== 308) {
        method = "GET";
        body = undefined;
        headers = {};
      }
      continue;
    }
    return { url, status: response.status, text: await response.text() };
  }
  throw new Fail("Sign-in redirected too many times");
}

const postForm = (jar: Jar, url: string, fields: Record<string, string>) =>
  send(jar, url, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });

// ---- Gateway ----

export interface AuthRequest {
  loginUrl: string;
  tokenCookie: string;
  /** The gateway's own state, returned to it unchanged. */
  opaque: string;
}

function tag(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return match ? decodeEntities(match[1].trim()) : undefined;
}

const envelope = (type: string, inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><config-auth client="vpn" type="${type}" aggregate-auth-version="2">` +
  `<version who="vpn">${CLIENT_VERSION}</version><device-id>mac-intel</device-id>${inner}</config-auth>`;

/** The first message to the gateway. An empty group means the gateway's default. */
export function initRequest(gateway: string, group: string): string {
  return envelope(
    "init",
    `<capabilities><auth-method>single-sign-on-v2</auth-method></capabilities>` +
      (group ? `<group-select>${encodeEntities(group)}</group-select>` : "") +
      `<group-access>https://${encodeEntities(gateway)}</group-access>`,
  );
}

export function parseAuthRequest(xml: string): AuthRequest {
  const loginUrl = tag(xml, "sso-v2-login");
  const opaque = /<opaque[\s\S]*?<\/opaque>/.exec(xml)?.[0];
  if (!loginUrl || !opaque) {
    const reason = tag(xml, "error") ?? tag(xml, "message");
    throw new Fail(`The VPN gateway did not offer browser-free sign-in${reason ? `: ${reason}` : ""}. ${USE_CLIENT}`);
  }
  return { loginUrl, opaque, tokenCookie: tag(xml, "sso-v2-token-cookie-name") ?? "acSamlv2Token" };
}

export function authReply(opaque: string, token: string): string {
  return envelope("auth-reply", `<session-token/><session-id/>${opaque}<auth><sso-token>${encodeEntities(token)}</sso-token></auth>`);
}

export function parseSessionToken(xml: string): string {
  const token = tag(xml, "session-token");
  if (!token) throw new Fail(`The VPN gateway refused the sign-in: ${tag(xml, "error") ?? tag(xml, "message") ?? "no session was issued"}`);
  return token;
}

async function gateway(jar: Jar, host: string, body: string): Promise<string> {
  const page = await send(jar, `https://${host}/`, {
    method: "POST",
    body,
    headers: { "User-Agent": CLIENT_AGENT, "X-Aggregate-Auth": "1", "X-Transcend-Version": "1", "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (page.status !== 200) throw new Fail(`The VPN gateway answered HTTP ${page.status}`);
  return page.text;
}

// ---- Microsoft sign-in pages ----

/** The settings object Microsoft embeds in each sign-in page as `$Config={...};`. */
export function parseConfig(html: string): Record<string, any> | undefined {
  const marker = html.indexOf("$Config=");
  if (marker < 0) return undefined;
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
        return undefined;
      }
    }
  }
  return undefined;
}

/** The first form on a page with its named inputs, as used by pages that post themselves onward. */
export function parseForm(html: string): { action: string; fields: Record<string, string> } | undefined {
  const attribute = (element: string, name: string) => {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(element);
    return match ? decodeEntities(match[1] ?? match[2]) : undefined;
  };
  const form = /<form\b[^>]*>/i.exec(html);
  const action = form && attribute(form[0], "action");
  if (!action) return undefined;
  const fields: Record<string, string> = {};
  for (const input of html.matchAll(/<input\b[^>]*>/gi)) {
    const name = attribute(input[0], "name");
    if (name) fields[name] = attribute(input[0], "value") ?? "";
  }
  return { action, fields };
}

export interface SignIn {
  gateway: string;
  /** Tunnel group shown in the Cisco client, such as "UCF Students". Empty for the gateway default. */
  group: string;
  user: string;
  /** Called at most once, and only when Microsoft asks for the password. */
  password: () => string;
  /** How long to wait for the MFA approval. */
  timeoutSeconds: number;
  jar: Jar;
}

type PageConfig = Record<string, any>;

/** A Microsoft address named by a sign-in page. Anything that points elsewhere is refused. */
function microsoftUrl(address: unknown, page: Page): string {
  const url = new URL(String(address), page.url);
  if (url.protocol !== "https:" || url.hostname !== MICROSOFT_HOST) throw new Fail(`Sign-in pointed to an unexpected address (${url.host}), so it was stopped. ${USE_CLIENT}`);
  return url.href;
}

function plain(html: unknown): string {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function signInError(config: PageConfig): string {
  const code = String(config.sErrorCode ?? "");
  if (code === "50126") return "Microsoft rejected the saved password. Update it with: lg password set ucf";
  if (code === "50053") return "Microsoft has locked this account after too many failed sign-ins. Wait, or reset the password at UCF.";
  if (code === "50034") return "Microsoft does not know this account. Check it with: lg config set ucfVpnUser NID@ucf.edu";
  const detail = plain(config.strServiceExceptionMessage ?? config.sErrTxt ?? config.strMainMessage);
  return `Microsoft refused the sign-in${code ? ` (error ${code})` : ""}${detail ? `: ${detail}` : ""}. ${USE_CLIENT}`;
}

async function api(jar: Jar, url: string, config: PageConfig, payload: Record<string, unknown>): Promise<PageConfig> {
  const page = await send(jar, url, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      Accept: "application/json",
      canary: String(config.apiCanary ?? ""),
      "client-request-id": String(config.correlationId ?? ""),
      hpgact: String(config.hpgact ?? ""),
      hpgid: String(config.hpgid ?? ""),
      hpgrequestid: String(config.sessionId ?? ""),
    },
  });
  try {
    return JSON.parse(page.text);
  } catch {
    throw new Fail(`Microsoft's MFA service gave an unreadable answer (HTTP ${page.status}). ${USE_CLIENT}`);
  }
}

const MFA_METHODS = ["PhoneAppNotification", "PhoneAppOTP", "OneWaySMS"];

async function secondFactor(page: Page, config: PageConfig, options: SignIn): Promise<Page> {
  const proofs: { authMethodId: string; isDefault?: boolean }[] = config.arrUserProofs ?? [];
  const proof =
    proofs.find((entry) => entry.isDefault && MFA_METHODS.includes(entry.authMethodId)) ??
    proofs.find((entry) => MFA_METHODS.includes(entry.authMethodId));
  if (!proof) throw new Fail(`This account's MFA method (${proofs.map((entry) => entry.authMethodId).join(", ") || "unknown"}) is not supported here. ${USE_CLIENT}`);
  const method = proof.authMethodId;
  const push = method === "PhoneAppNotification";

  let state = await api(options.jar, microsoftUrl(config.urlBeginAuth, page), config, {
    AuthMethodId: method, Method: "BeginAuth", ctx: config.sCtx, flowToken: config.sFT,
  });
  if (!state.Success) throw new Fail(`Microsoft could not start MFA: ${state.Message || state.ResultValue || "no reason given"}`);

  let code = "";
  if (push) step(state.Entropy ? `Open Microsoft Authenticator and enter ${bold(String(state.Entropy))}` : "Approve the sign-in in Microsoft Authenticator");
  else code = await ask(method === "OneWaySMS" ? "Code from the text message:" : "Code from your authenticator app:");

  const deadline = Date.now() + options.timeoutSeconds * 1000;
  for (let poll = 1; ; poll++) {
    const reply = await api(options.jar, microsoftUrl(config.urlEndAuth, page), config, {
      AuthMethodId: method, Method: "EndAuth", SessionId: state.SessionId, FlowToken: state.FlowToken, Ctx: state.Ctx,
      AdditionalAuthData: code, PollCount: poll,
    });
    state = { ...state, FlowToken: reply.FlowToken || state.FlowToken, Ctx: reply.Ctx || state.Ctx, SessionId: reply.SessionId || state.SessionId };
    if (reply.Success) break;
    if (!push || reply.Retry === false) throw new Fail(`MFA was not approved: ${reply.Message || reply.ResultValue || "denied"}`);
    if (Date.now() > deadline) throw new Fail(`MFA was not approved within ${options.timeoutSeconds}s`);
    await sleep(2000);
  }

  return postForm(options.jar, microsoftUrl(config.urlPost, page), {
    type: "22", request: state.Ctx, mfaAuthMethod: method, canary: String(config.canary ?? ""), otc: code, rememberMFA: "false",
    login: options.user, flowToken: state.FlowToken, hpgrequestid: String(config.sessionId ?? ""), sacxt: "", hideSmsInMfaProofs: "false", i19: "5000",
  });
}

/** Walk Microsoft's sign-in until it posts the SAML answer back to the gateway. */
async function microsoft(start: Page, options: SignIn): Promise<void> {
  let page = start;
  let passwordSent = false;
  for (let turn = 0; turn < 10; turn++) {
    const form = parseForm(page.text);
    if (form?.fields.SAMLResponse) {
      const action = new URL(form.action, page.url);
      if (action.hostname !== options.gateway) throw new Fail(`Microsoft addressed the sign-in to ${action.host}, not the VPN gateway, so it was stopped.`);
      await postForm(options.jar, action.href, form.fields);
      return;
    }
    const config = parseConfig(page.text);
    if (!config) {
      // Some steps are a bare form that a browser submits on load.
      if (form && Object.keys(form.fields).length) {
        page = await postForm(options.jar, microsoftUrl(form.action, page), form.fields);
        continue;
      }
      throw new Fail(`Sign-in stopped at a page lg does not understand (${new URL(page.url).host}). ${USE_CLIENT}`);
    }
    const common = { canary: String(config.canary ?? ""), ctx: String(config.sCtx ?? ""), flowToken: String(config.sFT ?? ""), hpgrequestid: String(config.sessionId ?? "") };
    switch (config.pgid) {
      case "ConvergedSignIn":
        // The same page again after the password went in means Microsoft said no. Never try twice.
        if (passwordSent) throw new Fail(signInError(config));
        passwordSent = true;
        page = await postForm(options.jar, microsoftUrl(config.urlPost, page), {
          ...common, i13: "0", login: options.user, loginfmt: options.user, type: "11", LoginOptions: "3", passwd: options.password(), ps: "2",
          NewUser: "1", fspost: "0", i21: "0", CookieDisclosure: "0", IsFidoSupported: "0", isSignupPost: "0", i19: "20000",
        });
        break;
      case "ConvergedTFA":
        page = await secondFactor(page, config, options);
        break;
      case "KmsiInterrupt":
        // "Stay signed in?" Yes, so the next connection can skip the password and MFA while Microsoft allows it.
        page = await postForm(options.jar, microsoftUrl(config.urlPost, page), { ...common, LoginOptions: "1", type: "28", i19: "3000" });
        break;
      case "ConvergedError":
        throw new Fail(signInError(config));
      default:
        throw new Fail(`Microsoft asked for a step lg cannot do in the terminal (${config.pgid ?? "unknown page"}). ${USE_CLIENT}`);
    }
  }
  throw new Fail(`Sign-in did not finish. ${USE_CLIENT}`);
}

/** Sign in and return the gateway session cookie for `openconnect --cookie-on-stdin`. */
export async function sessionCookie(options: SignIn): Promise<string> {
  const request = parseAuthRequest(await gateway(options.jar, options.gateway, initRequest(options.gateway, options.group)));
  if (new URL(request.loginUrl).hostname !== options.gateway) throw new Fail(`The VPN gateway sent sign-in to an unexpected address (${new URL(request.loginUrl).host})`);
  await microsoft(await send(options.jar, request.loginUrl), options);
  const token = options.jar.get(options.gateway, request.tokenCookie);
  if (!token) throw new Fail(`The VPN gateway did not accept Microsoft's sign-in. ${USE_CLIENT}`);
  return parseSessionToken(await gateway(options.jar, options.gateway, authReply(request.opaque, token)));
}

/** Reach the gateway and Microsoft's first page without sending any credentials. For `lg doctor --net`. */
export async function probe(gatewayHost: string, group: string): Promise<string> {
  const jar = new Jar();
  const request = parseAuthRequest(await gateway(jar, gatewayHost, initRequest(gatewayHost, group)));
  const page = await send(jar, request.loginUrl);
  const config = parseConfig(page.text);
  if (new URL(page.url).hostname !== MICROSOFT_HOST || config?.pgid !== "ConvergedSignIn") {
    throw new Fail(`sign-in page at ${new URL(page.url).host} is not the one lg knows (${config?.pgid ?? "no page settings"})`);
  }
  return tag(request.opaque, "tunnel-group") ?? "default group";
}
