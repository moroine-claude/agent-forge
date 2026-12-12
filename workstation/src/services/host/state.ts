// The laptop's record of the forge hosts it installed (`forge install`), kept
// in <state>/hosts.json. It holds no secret: only addresses, account names and
// paths to key files.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ForgeError, type Context } from "../../../../shared/src/system/context.ts";
import { laptopStateDir } from "../install/paths.ts";
import { isSetName } from "../../../../shared/src/ticket/brief-links.ts";
import { REPO_NAME } from "../../../../shared/src/config/project-config.ts";

export type InstallStep = "vm" | "inventory" | "playbook" | "ssh" | "identity" | "claude" | "setup" | "image" | "relay";

const STEPS: readonly string[] = ["vm", "inventory", "playbook", "ssh", "identity", "claude", "setup", "image", "relay"];
const KINDS: readonly string[] = ["lima", "remote", "cloud"];
const EXPOSURES: readonly string[] = ["local", "public", "lan"];

export const PERSIST = /^[1-9][0-9]*[smhdw]?$/;

export type LaptopHost = {
  name: string;
  kind: "lima" | "remote" | "cloud";
  address: string;
  port: number;
  user: string;
  admin: string;
  // The key the admin account accepts: the admin's private key file, or the
  // chosen GitHub key's .pub under forgeKeyPath(name); for Lima, its own key.
  adminKey: string;
  exposure: "local" | "public" | "lan";
  identityAgent?: string;
  // Asked once for a new remote or cloud host: the inventory then installs QEMU (incus_vm_support), for
  // executors that are VMs (#347). Absent: no.
  vmSupport?: boolean;
  // How long the shared SSH connection outlives its last use (OpenSSH's
  // ControlPersist: a number and s, m, h, d or w); absent means 8h.
  sshPersist?: string;
  // A cloud host's relay, by its public address (an Elastic IP, kept when the
  // relay is rebuilt); recorded once OpenTofu has created it.
  relayAddress?: string;
  // The checkout commit the playbook last deployed: another one, after a git
  // pull, is deployed again on the next forge install.
  deployed?: string;
  // The sha256 of the inventories (the host's, and a cloud host's relay's) the
  // playbook last ran with: an edit after a failed step is deployed again on
  // the next forge install. Absent (an older state) counts as changed.
  deployedInventory?: string;
  // When forge install last ran the whole playbook (an ISO date): forge update
  // deploys forge alone, and says when the system's own updates are older than 30 days.
  playbookAt?: string;
  // The checkout commit the whole playbook last deployed (forge install):
  // forge update compares it with its own, to say what it does not deploy.
  playbookDeployed?: string;
  // forge update said once that the whole playbook's last run is not recorded.
  playbookUnrecordedSaid?: boolean;
  // The working clone of each repository of the host's project, by its name:
  // an absolute path on this machine (first install, decision 62).
  clones?: Record<string, string>;
  // Where the project's briefs live on this machine, and the set they are
  // deposited as (forge project): forge briefs push and pull need no argument.
  briefs?: { folder: string; set: string };
  // The repositories of the host's project, by their name, as forge project
  // last read or wrote them: forge hosts says them without connecting (#240).
  project?: { repositories: string[] };
  done: InstallStep[];
};

export function validHostName(name: string): boolean {
  return /^forge-[a-z0-9][a-z0-9-]*$/.test(name);
}

function statePath(): string {
  return join(laptopStateDir(), "hosts.json");
}

export function hostDir(name: string): string {
  return join(laptopStateDir(), "hosts", name);
}

export function inventoryPath(name: string): string {
  return join(hostDir(name), "inventory.yml");
}

export function forgeKeyPath(name: string): string {
  return join(hostDir(name), "forge-key.pub");
}

// A cloud host's relay: its inventory (written once, like inventory.yml), the
// public data contributor.yml gets about it, and the dev VM's relay client
// key (its public half), which contributor.yml fetches and relay.yml installs.
export function relayInventoryPath(name: string): string {
  return join(hostDir(name), "relay-inventory.yml");
}

export function relayLinkPath(name: string): string {
  return join(hostDir(name), "relay-link.json");
}

export function relayClientKeyPath(name: string): string {
  return join(hostDir(name), "relay-client.pub");
}

export function knownHostsPath(): string {
  return join(laptopStateDir(), "known_hosts");
}

function isHost(h: unknown): h is LaptopHost {
  if (typeof h !== "object" || h === null) return false;
  const o = h as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === "string";
  // A valid name only: hostDir(name) is removed recursively when a host is forgotten.
  return str("name") && validHostName(o.name as string) && str("address") && str("user") && str("admin") && str("adminKey") &&
    typeof o.port === "number" && Number.isInteger(o.port) &&
    str("kind") && KINDS.includes(o.kind as string) &&
    str("exposure") && EXPOSURES.includes(o.exposure as string) &&
    (o.identityAgent === undefined || typeof o.identityAgent === "string") &&
    (o.vmSupport === undefined || typeof o.vmSupport === "boolean") &&
    (o.sshPersist === undefined || (typeof o.sshPersist === "string" && PERSIST.test(o.sshPersist))) &&
    (o.relayAddress === undefined || typeof o.relayAddress === "string") &&
    (o.deployed === undefined || typeof o.deployed === "string") &&
    (o.deployedInventory === undefined || typeof o.deployedInventory === "string") &&
    (o.playbookAt === undefined || typeof o.playbookAt === "string") &&
    (o.clones === undefined || (typeof o.clones === "object" && o.clones !== null && !Array.isArray(o.clones) &&
      Object.values(o.clones).every((v) => typeof v === "string" && v.startsWith("/")))) &&
    (o.briefs === undefined || (typeof o.briefs === "object" && o.briefs !== null &&
      typeof (o.briefs as Record<string, unknown>).folder === "string" && ((o.briefs as Record<string, unknown>).folder as string).startsWith("/") &&
      typeof (o.briefs as Record<string, unknown>).set === "string" && isSetName((o.briefs as Record<string, unknown>).set as string))) &&
    (o.project === undefined || (typeof o.project === "object" && o.project !== null &&
      Array.isArray((o.project as Record<string, unknown>).repositories) &&
      ((o.project as Record<string, unknown>).repositories as unknown[]).every((r) => typeof r === "string" && REPO_NAME.test(r)))) &&
    Array.isArray(o.done) && o.done.every((s) => typeof s === "string" && STEPS.includes(s));
}

export function loadHosts(): LaptopHost[] {
  const path = statePath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ForgeError(`${path}: not valid JSON (${(e as Error).message}); fix or remove the file`);
  }
  if (!Array.isArray(parsed) || !parsed.every(isHost)) {
    throw new ForgeError(`${path}: not a list of forge hosts; fix or remove the file`);
  }
  return parsed;
}

// Atomic write: temp file next to the target, then rename; 0600 file in a 0700 directory.
function writeHosts(hosts: LaptopHost[]): void {
  const path = statePath();
  const dir = laptopStateDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.forge-tmp`;
  writeFileSync(tmp, JSON.stringify(hosts, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600); // the umask may have narrowed the mode above
  renameSync(tmp, path);
}

export function saveHost(host: LaptopHost): void {
  const hosts = loadHosts();
  const i = hosts.findIndex((h) => h.name === host.name);
  if (i === -1) hosts.push(host); else hosts[i] = host;
  writeHosts(hosts);
}

export function forgetHost(name: string): void {
  writeHosts(loadHosts().filter((h) => h.name !== name));
}

export async function selectHost(ctx: Context, wanted?: string): Promise<LaptopHost> {
  const hosts = loadHosts();
  if (wanted !== undefined) {
    const found = hosts.find((h) => h.name === wanted);
    if (found) return found;
    const names = hosts.map((h) => h.name).join(", ") || "none";
    throw new ForgeError(`unknown host ${wanted}: known hosts are ${names}`);
  }
  if (hosts.length === 0) throw new ForgeError("no forge host yet: run forge install");
  if (hosts.length === 1) return hosts[0];
  const i = await ctx.prompt.pick("Host", hosts.map((h) => h.name));
  if (i === null) throw new ForgeError(`several forge hosts: pass --host with one of ${hosts.map((h) => h.name).join(", ")}`);
  return hosts[i - 1];
}

// The questions forge install asks without needing the answer, which a no
// silences (first install, §6.2): the ~/.local/bin/forge link, Herdr App's
// telemetry, the layout that shows the forge bar. Kept in
// <state>/preferences.json, `{ "declined": [...] }`; forge install --ask-again
// clears the list.
export const QUESTIONS = ["link", "telemetry", "layout"] as const;
export type Question = (typeof QUESTIONS)[number];

export function preferencesPath(): string {
  return join(laptopStateDir(), "preferences.json");
}

export function loadDeclined(): Question[] {
  const path = preferencesPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const declined = (parsed as { declined?: unknown } | null)?.declined;
  if (!Array.isArray(declined) || !declined.every((q) => (QUESTIONS as readonly unknown[]).includes(q))) {
    throw new ForgeError(`${path}: not forge's preferences ({ "declined": [${QUESTIONS.map((q) => `"${q}"`).join(", ")}] }); fix or remove the file`);
  }
  return declined as Question[];
}

export function saveDeclined(declined: Question[]): void {
  const path = preferencesPath();
  const dir = laptopStateDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.forge-tmp`;
  writeFileSync(tmp, JSON.stringify({ declined: [...new Set(declined)] }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
