// Couche transport : parle à Incus, ne sait rien de forge. Tout ce qui est
// spécifique au domaine vit dans containers.ts / worktrees.ts.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeError, type Context, type ExecResult } from "../../../../shared/src/system/context.ts";

export type Instance = {
  name: string;
  status: string;
  config: Record<string, string>;
  // Les devices locaux de l'instance, sans ceux de ses profils.
  devices: Record<string, Record<string, string>>;
  expandedDevices: Record<string, Record<string, string>>;
  ipv4: string[];
};

export const DEFAULT_PROJECT = "agent-forge";

// Instances, profils et images de forge vivent dans un projet Incus à part :
// forge ne voit ni ne touche rien d'autre sur l'Incus de l'hôte.
// FORGE_INCUS_PROJECT pointe le CLI vers un projet jetable : il sert aux
// tests et n'est délibérément pas documenté pour les utilisateurs.
export function forgeProject(): string {
  return process.env.FORGE_INCUS_PROJECT || DEFAULT_PROJECT;
}

// Préfixe de tout appel qui touche un objet du projet.
export function incus(...args: string[]): string[] {
  return ["incus", "--project", forgeProject(), ...args];
}

// `incus list -f json` est analysé par JSON.parse : le CLI n'a pas besoin de
// jq sur l'hôte. Une sonde : [] en cas d'échec.
export async function listInstances(ctx: Context, opts: { timeoutMs?: number } = {}): Promise<Instance[]> {
  return (await readInstances(ctx, opts)) ?? [];
}

// Les instances, ou un refus : une liste en échec, hors délai ou illisible ne
// se lit jamais comme « aucune instance » (#190, point 4). Pour ce qui décide
// d'une mission : qui est libre, qui tient quoi.
export async function listInstancesOrFail(ctx: Context, opts: { timeoutMs?: number } = {}): Promise<Instance[]> {
  const found = await readInstances(ctx, opts);
  if (found === null) throw new ForgeError("incus list failed or answered something unreadable: try again in a moment");
  return found;
}

async function readInstances(ctx: Context, opts: { timeoutMs?: number }): Promise<Instance[] | null> {
  const argv = incus("list", "-f", "json");
  const r = opts.timeoutMs === undefined ? await ctx.exec(argv) : await ctx.exec(argv, { timeoutMs: opts.timeoutMs });
  if (r.timedOut || r.code !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(parsed)) return null;
    type Raw = {
      name: string; status: string; config?: Record<string, string>;
      devices?: Record<string, Record<string, string>>;
      expanded_devices?: Record<string, Record<string, string>>;
      state?: { network?: { eth0?: { addresses?: { family?: string; address?: string }[] } } };
    };
    return parsed
      .filter((i): i is Raw =>
        typeof i === "object" && i !== null &&
        typeof (i as Raw).name === "string" &&
        typeof (i as Raw).status === "string")
      .map((i) => ({
        name: i.name,
        status: i.status,
        config: i.config ?? {},
        devices: i.devices ?? {},
        expandedDevices: i.expanded_devices ?? {},
        // Les JSON minimaux (tests) n'ont ni state ni adresses.
        ipv4: (i.state?.network?.eth0?.addresses ?? [])
          .filter((a) => a.family === "inet" && typeof a.address === "string")
          .map((a) => a.address as string),
      }));
  } catch {
    return null;
  }
}

export type Lease = { hostname: string; address: string };

// Sonde : les baux DHCP d'un réseau, ceux des instances arrêtées compris
// (`incus list` ne leur montre plus d'adresse). Le bridge vit dans `default`,
// atteint par --project comme les autres commandes réseau. Le hostname d'un
// bail dynamique est celui que le client a envoyé. Un échec vaut « aucun bail ».
export async function listLeases(ctx: Context, network: string): Promise<Lease[]> {
  const r = await ctx.exec(incus("network", "list-leases", network, "-f", "json"));
  if (r.code !== 0) return [];
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((l): l is Lease =>
        typeof l === "object" && l !== null &&
        typeof (l as Lease).hostname === "string" && typeof (l as Lease).address === "string")
      .map((l) => ({ hostname: l.hostname, address: l.address }));
  } catch {
    return [];
  }
}

export async function instanceStatus(ctx: Context, name: string): Promise<string | null> {
  const found = (await listInstances(ctx)).find((i) => i.name === name);
  return found ? found.status : null;
}

export async function instanceExists(ctx: Context, name: string): Promise<boolean> {
  return (await ctx.exec(incus("info", name))).code === 0;
}

// `timeoutMs` : un appel de l'API, dans sa file ; dépassé, c'est un refus qui
// nomme l'étape plutôt qu'une valeur vide.
export async function configGet(ctx: Context, name: string, key: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  const argv = incus("config", "get", name, key);
  const r = opts.timeoutMs === undefined ? await ctx.exec(argv) : await ctx.exec(argv, { timeoutMs: opts.timeoutMs });
  if (r.timedOut) throw new ForgeError(`incus config get ${key} of ${name} timed out after ${(opts.timeoutMs ?? 0) / 1000} s`);
  return r.code === 0 ? r.stdout.trim() : "";
}

// Comme configGet, mais un échec est un refus, jamais une valeur vide : une
// clé de mission illisible ne se lit pas « aucune mission » (#190, point 4).
export async function configRead(ctx: Context, name: string, key: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  const argv = incus("config", "get", name, key);
  const r = opts.timeoutMs === undefined ? await ctx.exec(argv) : await ctx.exec(argv, { timeoutMs: opts.timeoutMs });
  if (r.timedOut) throw new ForgeError(`incus config get ${key} of ${name} timed out after ${(opts.timeoutMs ?? 0) / 1000} s`);
  if (r.code !== 0) throw new ForgeError(`incus config get ${key} of ${name} failed: ${r.stderr.trim() || `exit code ${r.code}`}`);
  return r.stdout.trim();
}

// Sonde : les noms des devices de l'instance, [] en cas d'échec.
export async function deviceNames(ctx: Context, name: string): Promise<string[]> {
  const r = await ctx.exec(incus("config", "device", "list", name));
  if (r.code !== 0) return [];
  return r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

// Les mutateurs ci-dessous rendent leur ExecResult au lieu de le jeter :
// c'est l'appelant qui décide (via mustSucceed) d'échouer bruyamment. Renvoyer
// void revenait à avaler le code de sortie ET le stderr capturé.
// `timeoutMs` (facultatif, ici et pour startInstance, configUnset, pushText) :
// un appel fait dans la file d'`exclusive()` de l'API, qu'un incus muet ne doit
// pas bloquer ; le résultat porte alors `timedOut`, que l'appelant tranche.
const withTimeout = (opts: { timeoutMs?: number }) => (opts.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs });

export function configSet(ctx: Context, name: string, key: string, value: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
  // Le client incus lit la valeur sur stdin quand elle vaut `-` (aussi dans
  // `clé=-`) : stdin vide, valeur vide, clé retirée.
  if (value === "-") throw new Error(`incus config set ${key}: a value of "-" is read from stdin`);
  const o = withTimeout(opts);
  return o ? ctx.exec(incus("config", "set", name, key, value), o) : ctx.exec(incus("config", "set", name, key, value));
}

export async function imageProperty(ctx: Context, alias: string, key: string): Promise<string> {
  const r = await ctx.exec(incus("image", "get-property", alias, key));
  return r.code === 0 ? r.stdout.trim() : "";
}

// Le script est un seul élément d'argv : aucun shell hôte ne le réinterprète
// avant `su`. La validation des noms interpolés dedans reste indispensable
// (validate.ts).
export function execAsAgent(ctx: Context, name: string, script: string): Promise<ExecResult> {
  return ctx.exec(incus("exec", name, "--", "su", "-", "aiuser", "-c", script));
}

export function startInstance(ctx: Context, name: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
  const o = withTimeout(opts);
  return o ? ctx.exec(incus("start", name), o) : ctx.exec(incus("start", name));
}

export function stopInstance(ctx: Context, name: string): Promise<ExecResult> {
  return ctx.exec(incus("stop", name));
}

export function deleteInstance(ctx: Context, name: string): Promise<ExecResult> {
  return ctx.exec(incus("delete", name, "--force"));
}

export type ServerInfo = { environment?: { firewall?: string; server_version?: string; driver?: string } };

// `incus query /1.0` rend les infos du serveur en JSON — les mêmes que
// `incus info`, sans parseur YAML. Niveau hôte : pas de --project.
export async function serverInfo(ctx: Context): Promise<{ ok: true; info: ServerInfo } | { ok: false; error: string }> {
  const r = await ctx.exec(["incus", "query", "/1.0"]);
  if (r.code !== 0) return { ok: false, error: r.stderr.trim() || `exit code ${r.code}` };
  try {
    return { ok: true, info: JSON.parse(r.stdout) as ServerInfo };
  } catch {
    return { ok: false, error: "unreadable answer to incus query /1.0" };
  }
}

// Ce qu'il faut à l'hôte pour lancer une VM (#347) : le pilote qemu d'Incus (le paquet incus complet, pas
// incus-base) et /dev/kvm. `reason` dit ce qui manque et comment l'ajouter. `kvm` : le chemin, que les tests fixent.
const VM_FIX = "set incus_vm_support: true in the host's inventory, then run forge install --host <host> again";
export async function vmSupport(ctx: Context, opts: { kvm?: string } = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const server = await serverInfo(ctx);
  if (!server.ok) return { ok: false, reason: `cannot read Incus's drivers (${server.error})` };
  const drivers = (server.info.environment?.driver ?? "").split("|").map((d) => d.trim());
  if (!drivers.includes("qemu")) {
    return { ok: false, reason: `this host's Incus has no qemu driver (incus-base, without QEMU): ${VM_FIX}` };
  }
  const kvm = opts.kvm ?? "/dev/kvm";
  if (!existsSync(kvm)) {
    return { ok: false, reason: `${kvm} does not exist: this host has no hardware virtualisation, which incus_vm_support ` +
      "does not add (on a cloud VM, an instance type with nested virtualisation)" };
  }
  return { ok: true };
}

// Sonde : les pools sont globaux, pas de --project.
export async function storagePoolExists(ctx: Context, name: string): Promise<boolean> {
  const r = await ctx.exec(["incus", "storage", "list", "-f", "json"]);
  if (r.code !== 0) return false;
  try {
    const pools: unknown = JSON.parse(r.stdout);
    return Array.isArray(pools) && pools.some((p) => (p as { name?: unknown })?.name === name);
  } catch {
    return false;
  }
}

// Les objets que `forge setup` possède. Les réseaux et les ACL passent aussi
// par --project : avec features.networks=false, Incus les résout dans
// `default`, et un utilisateur restreint (B) ne peut pas forcément nommer ce
// projet-là. Les projets, eux, sont globaux.
export type ObjectKind = "project" | "network" | "network acl" | "profile";

export type IncusObject = {
  name: string;
  description?: string;
  config?: Record<string, string>;
  devices?: Record<string, Record<string, string>>;
  ingress?: Record<string, string>[];
  egress?: Record<string, string>[];
};

function objectArgv(kind: ObjectKind, ...args: string[]): string[] {
  const words = kind.split(" ");
  return kind === "project" ? ["incus", ...words, ...args] : incus(...words, ...args);
}

// Sonde : une liste en échec ou illisible vaut « aucun objet ». La création
// qui suit échoue alors avec le message d'Incus, remonté par mustSucceed.
export async function listObjects(ctx: Context, kind: ObjectKind): Promise<IncusObject[]> {
  const r = await ctx.exec(objectArgv(kind, "list", "-f", "json"));
  if (r.code !== 0) return [];
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((o): o is IncusObject =>
      typeof o === "object" && o !== null && typeof (o as IncusObject).name === "string");
  } catch {
    return [];
  }
}

// L'objet entier passe sur stdin, en JSON (YAML 1.2 en est un sur-ensemble).
// Jamais via ctx.attach : `create`/`edit` lisent stdin dès qu'il n'est pas un
// terminal, et un stdin vide remplacerait l'objet par un objet vide.
export function createObject(ctx: Context, kind: ObjectKind, name: string, body: object): Promise<ExecResult> {
  return ctx.exec(objectArgv(kind, "create", name), { input: JSON.stringify(body) });
}

export function editObject(ctx: Context, kind: ObjectKind, name: string, body: object): Promise<ExecResult> {
  return ctx.exec(objectArgv(kind, "edit", name), { input: JSON.stringify(body) });
}

// Attend que systemd ait fini de démarrer l'instance. `degraded` compte pour
// prêt : une unité en échec (souvent liée au matériel dans un container) ne
// doit pas bloquer forge. Partagé par le build d'image et le provisioning.
// Juste après `launch`, systemctl ne répond rien (le bus n'est pas encore là)
// ou répond `offline` (systemd n'est pas encore PID 1) avant de donner un vrai
// état : on réessaie tant que l'état est vide ou `offline`. Tout autre état
// (maintenance, stopping...) échoue aussitôt.
export async function waitReady(
  ctx: Context, name: string, opts: { attempts?: number; delayMs?: number } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 60;
  const delayMs = opts.delayMs ?? 1000;
  for (let i = 1; ; i++) {
    const r = await ctx.exec(incus("exec", name, "--", "systemctl", "is-system-running", "--wait"));
    const state = r.stdout.trim();
    if (state === "running" || state === "degraded") return;
    if ((state !== "" && state !== "offline") || i >= attempts) {
      throw new ForgeError(
        `${name} did not finish booting (systemd state: ${state || "unknown"}): ${r.stderr.trim() || `exit code ${r.code}`}`);
    }
    await new Promise((res) => setTimeout(res, delayMs));
  }
}

// Sonde : l'empreinte de l'image qui porte l'alias, ou null.
export async function imageFingerprint(ctx: Context, alias: string): Promise<string | null> {
  const r = await ctx.exec(incus("image", "list", "-f", "json"));
  if (r.code !== 0) return null;
  try {
    const images = JSON.parse(r.stdout) as { fingerprint?: string; aliases?: { name?: string }[] }[];
    return images.find((i) => i.aliases?.some((a) => a.name === alias))?.fingerprint ?? null;
  } catch {
    return null;
  }
}

// Écrit un fichier en aiuser, dans un dossier qu'aiuser possède : le contenu
// arrive sur stdin, jamais dans un argv ni dans une chaîne de shell. Root n'écrit
// jamais là (incus file push suit un lien symbolique planté par l'agent, et
// donne la cible au propriétaire demandé). Le fichier est écrit à côté puis
// renommé : un lien symbolique à sa place est remplacé, jamais suivi. Mode 600.
export const AGENT_WRITE_SCRIPT = `
const fs = require("fs");
const path = require("path");
const file = process.argv[1];
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const tmp = file + ".forge-" + process.pid;
fs.writeFileSync(tmp, fs.readFileSync(0), { mode: 0o600, flag: "wx" });
fs.renameSync(tmp, file);
`;

export function writeAsAgent(
  ctx: Context, name: string, file: string, content: string, opts: { timeoutMs?: number } = {},
): Promise<ExecResult> {
  const argv = incus("exec", name, "--user", "1001", "--group", "1001", "--env", "HOME=/home/aiuser", "--",
    "node", "-e", AGENT_WRITE_SCRIPT, file);
  return ctx.exec(argv, opts.timeoutMs === undefined ? { input: content } : { input: content, timeoutMs: opts.timeoutMs });
}

// Comme execAsAgent, mais sans shell : chaque valeur est un élément d'argv.
// Pour les valeurs venues de l'hôte (l'identité git : apostrophes, espaces,
// accents), qui n'ont pas de jeu de caractères à valider. `timeoutMs` : un délai
// au client incus, pour une commande que l'agent pourrait faire attendre.
export function execAsAgentArgv(ctx: Context, name: string, argv: string[], opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
  const argvFull = incus("exec", name, "--user", "1001", "--group", "1001", "--env", "HOME=/home/aiuser", "--", ...argv);
  return opts.timeoutMs === undefined ? ctx.exec(argvFull) : ctx.exec(argvFull, { timeoutMs: opts.timeoutMs });
}

export async function imageExists(ctx: Context, alias: string): Promise<boolean> {
  return (await ctx.exec(incus("image", "info", alias))).code === 0;
}

// Écrit le contenu dans un fichier temporaire (répertoire neuf, retiré dans
// tous les cas) puis le pousse avec son propriétaire et son mode.
export async function pushText(
  ctx: Context, instance: string, dest: string, content: string,
  owner: { uid: number; gid: number; mode: string }, opts: { timeoutMs?: number } = {},
): Promise<ExecResult> {
  const dir = mkdtempSync(join(tmpdir(), "forge-push-"));
  try {
    const src = join(dir, "content");
    writeFileSync(src, content);
    const argv = incus(
      "file", "push", src, `${instance}${dest}`,
      "--uid", String(owner.uid), "--gid", String(owner.gid), "--mode", owner.mode, "--create-dirs");
    const o = withTimeout(opts);
    return await (o ? ctx.exec(argv, o) : ctx.exec(argv));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Sonde : null si le fichier n'existe pas (ou n'est pas lisible).
export async function pullText(ctx: Context, instance: string, path: string): Promise<string | null> {
  const r = await ctx.exec(incus("file", "pull", `${instance}${path}`, "-"));
  return r.code === 0 ? r.stdout : null;
}

function kv(pairs: Record<string, string>): string[] {
  return Object.entries(pairs).map(([k, v]) => `${k}=${v}`);
}

export function configSetMany(ctx: Context, instance: string, pairs: Record<string, string>): Promise<ExecResult> {
  return ctx.exec(incus("config", "set", instance, ...kv(pairs)));
}

export function configUnset(ctx: Context, instance: string, key: string, opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
  const o = withTimeout(opts);
  return o ? ctx.exec(incus("config", "unset", instance, key), o) : ctx.exec(incus("config", "unset", instance, key));
}

// override : crée un device local qui masque celui du profil ; set : modifie
// un device local existant.
export function deviceOverride(ctx: Context, instance: string, device: string, pairs: Record<string, string>): Promise<ExecResult> {
  return ctx.exec(incus("config", "device", "override", instance, device, ...kv(pairs)));
}

export function deviceSet(ctx: Context, instance: string, device: string, pairs: Record<string, string>): Promise<ExecResult> {
  return ctx.exec(incus("config", "device", "set", instance, device, ...kv(pairs)));
}

export function deviceRemove(ctx: Context, instance: string, device: string): Promise<ExecResult> {
  return ctx.exec(incus("config", "device", "remove", instance, device));
}

export function restartInstance(ctx: Context, name: string): Promise<ExecResult> {
  return ctx.exec(incus("restart", name));
}

// Comme execAsAgentArgv mais en root, avec un environnement explicite.
export function execArgv(ctx: Context, name: string, argv: string[], env: Record<string, string> = {}): Promise<ExecResult> {
  return ctx.exec(incus("exec", name, ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", ...argv));
}

// Récupération du travail de l'agent : `git-upload-pack` tourne dans le
// container en tant qu'aiuser, pas sur l'hôte. --force-noninteractive (forme
// longue de -T) : pas de pty, stdout porte le protocole git. GIT_PROTOCOL
// n'est transmis que s'il a la forme `version=N`. `dir` : le dépôt servi,
// /workspace, ou le clone d'un dépôt chez un exécuteur de projet.
export function uploadPackArgv(container: string, gitProtocol: string | undefined, dir = "/workspace"): string[] {
  const protocol = gitProtocol !== undefined && /^version=[0-9]$/.test(gitProtocol)
    ? ["--env", `GIT_PROTOCOL=${gitProtocol}`]
    : [];
  return [
    ...incus("exec", container, "--force-noninteractive"),
    "--user", "1001", "--group", "1001",
    "--cwd", dir,
    "--env", "HOME=/home/aiuser",
    ...protocol,
    "--", "git-upload-pack", dir,
  ];
}
