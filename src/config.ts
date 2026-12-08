import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Fail } from "./util.ts";

export type Campus = "uf" | "ucf";

export interface Cluster {
  /** Campus VPN that fronts this cluster. */
  vpn: Campus;
  host: string;
  /** Cluster login name. Empty means: use the `Host <name>` alias from ~/.ssh/config. */
  user: string;
  /** Directory on the cluster that holds the training code, for `lg recipe plan-train`. */
  codeDir: string;
  python: string;
  /** Shell snippet run before the remote input checks, such as `module load python/3.12`. */
  prelude: string;
}

export interface Config {
  clusters: Record<string, Cluster>;
  ucfVpnHost: string;
  /** Microsoft sign-in name for the UCF VPN, such as NID@ucf.edu. Used by terminal sign-in. */
  ucfVpnUser: string;
  /** UCF VPN group, such as "UCF Students". Empty means the gateway's default. */
  ucfVpnGroup: string;
  /**
   * How terminal sign-in carries traffic. "tunnel" is a system-wide VPN and needs sudo.
   * "proxy" needs no sudo and carries only lg's SSH connections, leaving other traffic on its normal route.
   */
  ucfVpnMode: "tunnel" | "proxy";
}

const cluster = (vpn: Campus, host: string): Cluster => ({
  vpn, host, user: "", codeDir: "", python: "python3", prelude: "",
});

export const DEFAULTS: Config = {
  clusters: {
    hpg: cluster("uf", "hpg.rc.ufl.edu"),
    newton: cluster("ucf", "newton.ist.ucf.edu"),
    eustis: cluster("ucf", "eustis.eecs.ucf.edu"),
  },
  ucfVpnHost: "secure.vpn.ucf.edu",
  ucfVpnUser: "",
  ucfVpnGroup: "",
  ucfVpnMode: "tunnel",
};

const TOP_LEVEL = ["ucfVpnHost", "ucfVpnUser", "ucfVpnGroup"] as const;

export const configPath = () =>
  process.env.LABGATE_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "labgate", "config.json");

export function loadConfig(): Config {
  const path = configPath();
  if (!existsSync(path)) return structuredClone(DEFAULTS);
  let saved: Partial<Config>;
  try {
    saved = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Fail(`Cannot read ${path}: ${(error as Error).message}`);
  }
  const config = structuredClone(DEFAULTS);
  for (const key of TOP_LEVEL) config[key] = saved[key] ?? config[key];
  if (saved.ucfVpnMode === "proxy" || saved.ucfVpnMode === "tunnel") config.ucfVpnMode = saved.ucfVpnMode;
  for (const [name, value] of Object.entries(saved.clusters ?? {})) {
    config.clusters[name] = { ...(config.clusters[name] ?? cluster("ucf", "")), ...value };
  }
  return config;
}

export function saveConfig(config: Config): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

export function getCluster(config: Config, name: string | undefined): Cluster {
  const names = Object.keys(config.clusters).join(", ");
  if (!name) throw new Fail(`Name a cluster: ${names}`);
  const found = config.clusters[name];
  if (!found) throw new Fail(`Unknown cluster "${name}". Known: ${names}`);
  return found;
}

/** Set `hpg.user`, `hpg.codeDir`, `ucfVpnUser`, and so on. */
export function setKey(config: Config, key: string, value: string): void {
  if (key === "ucfVpnMode") {
    if (value !== "tunnel" && value !== "proxy") throw new Fail("ucfVpnMode must be tunnel or proxy");
    config.ucfVpnMode = value;
    return;
  }
  const topLevel = TOP_LEVEL.find((name) => name === key);
  if (topLevel) {
    if (topLevel === "ucfVpnHost" && !/^[A-Za-z0-9.-]+$/.test(value)) throw new Fail("ucfVpnHost must be a host name, such as secure.vpn.ucf.edu");
    config[topLevel] = value;
    return;
  }
  const [name, field] = key.split(".");
  const fields = ["vpn", "host", "user", "codeDir", "python", "prelude"];
  if (!name || !field || !fields.includes(field)) {
    throw new Fail(`Use CLUSTER.FIELD with one of: ${fields.join(", ")}; or ${TOP_LEVEL.join(", ")}, ucfVpnMode`);
  }
  if (field === "vpn" && value !== "uf" && value !== "ucf") throw new Fail("vpn must be uf or ucf");
  const target = (config.clusters[name] ??= cluster("ucf", ""));
  (target as unknown as Record<string, string>)[field] = value;
}
