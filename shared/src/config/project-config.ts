// La clé `project` de la configuration (forge à tickets) : les dépôts du
// projet, ses exécuteurs, l'endroit des tickets. Validée à la main comme
// le reste de la config : une faute de frappe arrête forge avec le fichier et la clé.
import { bool, configHelpers, envPath, memory, plugins } from "./config-fields.ts";
import { ForgeError } from "../system/context.ts";
import { parseBriefsStudio, parseStudioSettings, type BriefsStudio, type StudioSettings } from "../ticket/studio-source.ts";
import { validateRepo } from "../safe-text/validate.ts";
import { isGitRef, isTicketId, REPO_NAME } from "../ticket/model.ts";

// Le clone d'un dépôt dans un container (le Pilote, un exécuteur) : la machine de dev le nomme aussi.
export const cloneDir = (repo: string) => `/workspace/${repo}`;

// Un membre du projet : le contrôle, ou l'exécuteur n (index 1 à N).
export type ProjectMember = { name: string; kind: "control" | "executor"; index: number | null };

export type ProjectConfig = {
  // `specDir` : le dossier du dépôt où `forge ship` copie la spec d'un ticket
  // (`<specDir>/<ticket>.md`), null : pas de copie. `deployKey` : une clé de
  // déploiement en lecture seule, un fichier de l'hôte (`~/` permis), avec
  // laquelle l'hôte rafraîchit seul le miroir d'origine (décision 51).
  // `base` : la branche de base déclarée ; null : la branche par défaut du dépôt,
  // lue chez le distant (repo-base.ts).
  repositories: Record<string, { repo: string; lfs: boolean; specDir: string | null; deployKey: string | null; base: string | null }>;
  // `kind` : des containers (le défaut) ou des VM Incus où l'agent est root
  // (#347). `packages` : les paquets apt que l'image VM ajoute ; `disk` : la
  // taille du disque racine de la VM, null : celle du profil. Les deux, et
  // `strict`, n'ont de sens que pour un seul des deux types.
  executors: {
    count: number; memory: string | null; cpu: number | null; strict: boolean; plugins: string[]; env: string | null;
    kind: "container" | "vm"; packages: string[]; disk: string | null;
  };
  // `adapter` : un connecteur de tickets hors de ce dépôt (docs/connector.md),
  // un exécutable de l'hôte et son fichier d'identifiants ; null : la base Markdown.
  tickets: { base: string; prefix: string; studio?: StudioSettings; adapter: { command: string; credential: string | null } | null };
  // Le dossier des briefs sur l'hôte (spec des briefs, §6.1), `~/` permis.
  // `studio` : le dossier des spécifications du Studio tenu au pas d'un jeu
  // (spec de la synchro des briefs avec le Studio, §5.1).
  briefs: { dir: string; studio?: BriefsStudio };
  // La limite du container de contrôle ; null : celle du profil (limits.memory).
  control: { memory: string | null };
  gitIdentity: { name: string; email: string } | null;
};

// Le nom d'un dépôt du projet : des mots [a-z0-9] séparés d'un tiret, le
// premier commençant par une lettre ; ni tiret final ni double tiret. Le même
// motif pour la config, l'API (missions.ts) et `forge upload-pack`.
export { REPO_NAME };
export const DEFAULT_TICKETS_BASE = "~/.local/share/agent-forge/tickets";
// Un nom de paquet apt : il finit dans la ligne d'apt de l'image, jamais une
// option (« -o »), un chemin ou deux mots. 64 noms au plus.
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{1,63}$/;
export const MAX_PACKAGES = 64;
export const DEFAULT_BRIEFS_DIR = "~/.local/share/agent-forge/briefs";

// Un dossier relatif d'un dépôt : des segments de [A-Za-z0-9._-], ni « / » en
// tête, ni « . » ni « .. », ni segment vide ; 200 octets au plus.
export function isSpecDir(v: unknown): v is string {
  if (typeof v !== "string" || v === "" || Buffer.byteLength(v, "utf8") > 200) return false;
  return v.split("/").every((s) => /^[A-Za-z0-9._-]+$/.test(s) && s !== "." && s !== "..");
}

export function parseProject(path: string, raw: unknown): ProjectConfig | null {
  if (raw === undefined || raw === null) return null;
  const { invalid, fields } = configHelpers(path);
  const p = fields(raw, "project", ["repositories", "executors", "tickets", "briefs", "control", "gitIdentity"]);

  const reposRaw = fields(p.repositories ?? {}, "project.repositories", Object.keys((p.repositories as object) ?? {}));
  const repositories: ProjectConfig["repositories"] = {};
  for (const [name, value] of Object.entries(reposRaw)) {
    const at = `project.repositories.${name}`;
    if (!REPO_NAME.test(name)) throw invalid(at, "a repository name such as web or api-2 ([a-z0-9], dashes)", name);
    const r = fields(value, at, ["repo", "lfs", "specDir", "deployKey", "base"]);
    if (typeof r.repo !== "string") throw invalid(`${at}.repo`, "an owner/repo string", r.repo);
    try {
      validateRepo(r.repo);
    } catch {
      throw invalid(`${at}.repo`, "owner/repo", r.repo);
    }
    if (r.specDir !== undefined && r.specDir !== null && !isSpecDir(r.specDir)) {
      throw invalid(`${at}.specDir`, "a relative folder of the repository, such as docs/specs", r.specDir);
    }
    const specDir = r.specDir === undefined || r.specDir === null ? null : r.specDir;
    const deployKey = r.deployKey ?? null;
    if (deployKey !== null && (typeof deployKey !== "string" || !(deployKey.startsWith("/") || deployKey.startsWith("~/")) || deployKey.includes("\0"))) {
      throw invalid(`${at}.deployKey`, "null or an absolute path (or ~/…) of a key file on the host", r.deployKey);
    }
    const base = r.base ?? null;
    if (base !== null && !isGitRef(base)) throw invalid(`${at}.base`, "null or a branch name, such as develop", r.base);
    repositories[name] = { repo: r.repo, lfs: bool(invalid, `${at}.lfs`, r.lfs), specDir, deployKey: deployKey as string | null, base: base as string | null };
  }
  // Un dépôt GitHub déclaré deux fois aurait deux miroirs et deux piles.
  const seen = new Map<string, string>();
  for (const [name, r] of Object.entries(repositories)) {
    const other = seen.get(r.repo.toLowerCase());
    if (other !== undefined) throw invalid(`project.repositories.${name}.repo`, `a repository not declared already (${other} is ${r.repo})`, r.repo);
    seen.set(r.repo.toLowerCase(), name);
  }
  if (Object.keys(repositories).length === 0) {
    throw invalid("project.repositories", "an object with at least one repository", p.repositories);
  }

  const e = fields(p.executors, "project.executors", ["count", "memory", "cpu", "strict", "plugins", "env", "kind", "packages", "disk"]);
  if (typeof e.count !== "number" || !Number.isInteger(e.count) || e.count < 1 || e.count > 16) {
    throw invalid("project.executors.count", "an integer from 1 to 16", e.count);
  }
  if (e.cpu !== undefined && e.cpu !== null && (typeof e.cpu !== "number" || !Number.isInteger(e.cpu) || e.cpu < 1)) {
    throw invalid("project.executors.cpu", "null or a positive integer", e.cpu);
  }
  const executors = {
    count: e.count,
    memory: memory(invalid, "project.executors.memory", e.memory),
    cpu: (e.cpu as number | null | undefined) ?? null,
    strict: bool(invalid, "project.executors.strict", e.strict),
    plugins: plugins(invalid, "project.executors.plugins", e.plugins),
    env: envPath(invalid, "project.executors.env", e.env),
    ...vmSettings(invalid, e),
  };
  // Le mode strict passe par le proxy, qu'une VM où l'agent est root contournerait.
  if (executors.kind === "vm" && executors.strict) {
    throw invalid("project.executors.strict", 'false with kind "vm" (a VM executor cannot be strict)', e.strict);
  }

  const t = fields(p.tickets ?? {}, "project.tickets", ["base", "prefix", "adapter", "studio"]);
  const base = t.base ?? DEFAULT_TICKETS_BASE;
  if (typeof base !== "string" || !(base.startsWith("/") || base.startsWith("~/"))) {
    throw invalid("project.tickets.base", "an absolute path (or ~/…)", t.base);
  }
  const prefix = t.prefix ?? "T";
  if (typeof prefix !== "string" || !isTicketId(`${prefix}-1`)) {
    throw invalid("project.tickets.prefix", 'a ticket prefix such as "T" (the ticket id is <prefix>-<n>)', t.prefix);
  }

  let gitIdentity: ProjectConfig["gitIdentity"] = null;
  if (p.gitIdentity !== undefined && p.gitIdentity !== null) {
    const g = fields(p.gitIdentity, "project.gitIdentity", ["name", "email"]);
    for (const k of ["name", "email"] as const) {
      if (typeof g[k] !== "string" || g[k] === "") throw invalid(`project.gitIdentity.${k}`, "a non-empty string", g[k]);
    }
    gitIdentity = { name: g.name as string, email: g.email as string };
  }
  let adapter: ProjectConfig["tickets"]["adapter"] = null;
  if (t.adapter !== undefined && t.adapter !== null) {
    const a = fields(t.adapter, "project.tickets.adapter", ["command", "credential"]);
    if (typeof a.command !== "string" || !a.command.startsWith("/") || a.command.includes("\0")) {
      throw invalid("project.tickets.adapter.command", "the absolute path of an executable on the host", a.command);
    }
    const credential = a.credential ?? null;
    if (credential !== null && (typeof credential !== "string" || !(credential.startsWith("/") || credential.startsWith("~/")) || credential.includes("\0"))) {
      throw invalid("project.tickets.adapter.credential", "an absolute path (or ~/…) of a file on the host", a.credential);
    }
    adapter = { command: a.command, credential };
  }
  let studio: StudioSettings | undefined;
  if (t.studio !== undefined && t.studio !== null) {
    const at = `${path}: project.tickets.studio`;
    if (adapter) throw new ForgeError(`${at} requires Markdown tickets and cannot be combined with an adapter`);
    try {
      studio = parseStudioSettings(t.studio, at);
    } catch (error) {
      throw new ForgeError((error as Error).message);
    }
    if (!Object.hasOwn(repositories, studio.repository)) throw new ForgeError(`${at}.repository must name a repository in this project`);
  }
  const b = fields(p.briefs ?? {}, "project.briefs", ["dir", "studio"]);
  const dir = b.dir ?? DEFAULT_BRIEFS_DIR;
  if (typeof dir !== "string" || !(dir.startsWith("/") || dir.startsWith("~/")) || dir.includes("\0")) {
    throw invalid("project.briefs.dir", "an absolute path (or ~/…)", b.dir);
  }
  const c = fields(p.control ?? {}, "project.control", ["memory"]);
  const control = { memory: memory(invalid, "project.control.memory", c.memory) };
  let briefsStudio: BriefsStudio | undefined;
  if (b.studio !== undefined && b.studio !== null) {
    if (!studio) throw new ForgeError(`${path}: project.briefs.studio uses the Studio connection of project.tickets.studio: declare it first (forge connect studio)`);
    try {
      briefsStudio = parseBriefsStudio(b.studio, `${path}: project.briefs.studio`);
    } catch (error) {
      throw new ForgeError((error as Error).message);
    }
  }
  return {
    repositories, executors, tickets: { base, prefix, adapter, ...(studio && { studio }) },
    briefs: { dir, ...(briefsStudio && { studio: briefsStudio }) }, control, gitIdentity,
  };
}

// `kind`, `packages` et `disk` des exécuteurs : un fichier sans eux est un
// projet de containers, comme avant.
function vmSettings(invalid: ReturnType<typeof configHelpers>["invalid"], e: Record<string, unknown>): Pick<ProjectConfig["executors"], "kind" | "packages" | "disk"> {
  const kind = e.kind ?? "container";
  if (kind !== "container" && kind !== "vm") throw invalid("project.executors.kind", '"container" or "vm"', e.kind);
  if (kind === "container") {
    // [] et null : la forme que forge relit, sans paquet ni disque.
    if (!(e.packages === undefined || (Array.isArray(e.packages) && e.packages.length === 0))) {
      throw invalid("project.executors.packages", 'absent unless kind is "vm"', e.packages);
    }
    if (e.disk !== undefined && e.disk !== null) throw invalid("project.executors.disk", 'absent unless kind is "vm"', e.disk);
    return { kind, packages: [], disk: null };
  }
  const packages = e.packages ?? [];
  if (!Array.isArray(packages) || packages.length > MAX_PACKAGES || !packages.every((n) => typeof n === "string" && PACKAGE_NAME.test(n))) {
    throw invalid("project.executors.packages", `a list of at most ${MAX_PACKAGES} apt package names such as git or g++`, e.packages);
  }
  return { kind, packages: packages as string[], disk: memory(invalid, "project.executors.disk", e.disk) };
}
