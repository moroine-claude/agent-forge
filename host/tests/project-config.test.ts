import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, parseConfig } from "../src/services/config/config.ts";

const PATH = "/home/u/.config/agent-forge/config.json";
const parse = (raw: unknown) => parseConfig(PATH, raw);

function rejects(raw: unknown, pattern: RegExp) {
  assert.throws(() => parse(raw), (e: Error) => {
    assert.ok(e.message.startsWith(`${PATH}: `), e.message);
    assert.match(e.message, pattern);
    return true;
  });
}

const proj = (over: Record<string, unknown> = {}) => ({
  project: { repositories: { web: { repo: "o/web" } }, executors: { count: 2 }, ...over },
});

test("no project by default", () => {
  assert.equal(DEFAULT_CONFIG.project, null);
  assert.equal(parse({}).project, null);
});

test("a minimal project gets its defaults", () => {
  assert.deepEqual(parse(proj()).project, {
    repositories: { web: { repo: "o/web", lfs: false, specDir: null, deployKey: null, base: null } },
    executors: { count: 2, memory: null, cpu: null, strict: false, plugins: [], env: null, kind: "container", packages: [], disk: null },
    tickets: { base: "~/.local/share/agent-forge/tickets", prefix: "T", adapter: null },
    briefs: { dir: "~/.local/share/agent-forge/briefs" },
    control: { memory: null },
    gitIdentity: null,
  });
});

// Des exécuteurs en VM (#347) : le type, les paquets de l'image, le disque.
// Un nom de paquet finit dans la ligne d'apt de l'image : jamais une option,
// un chemin ou deux mots.
test("executors.kind: container or vm; packages and disk only for a vm; never strict with a vm", () => {
  const vm = parse(proj({ executors: { count: 1, kind: "vm", packages: ["docker.io", "g++", "libc6-dev"], disk: "50GiB" } })).project!.executors;
  assert.deepEqual([vm.kind, vm.packages, vm.disk], ["vm", ["docker.io", "g++", "libc6-dev"], "50GiB"]);
  const bare = parse(proj({ executors: { count: 1, kind: "vm" } })).project!.executors;
  assert.deepEqual([bare.kind, bare.packages, bare.disk], ["vm", [], null]);
  assert.equal(parse(proj({ executors: { count: 1, kind: "container" } })).project!.executors.kind, "container");
  for (const kind of ["VM", "lxc", "", 1]) rejects(proj({ executors: { count: 1, kind } }), /project\.executors\.kind/);
  for (const name of ["-o", "a b", "x;y", "../x", "a", "A", "x".repeat(65), 3]) {
    rejects(proj({ executors: { count: 1, kind: "vm", packages: [name] } }), /project\.executors\.packages/);
  }
  rejects(proj({ executors: { count: 1, kind: "vm", packages: "git" } }), /project\.executors\.packages/);
  rejects(proj({ executors: { count: 1, kind: "vm", packages: Array.from({ length: 65 }, (_, i) => `p${i}`) } }), /project\.executors\.packages/);
  rejects(proj({ executors: { count: 1, kind: "vm", disk: "big" } }), /project\.executors\.disk/);
  rejects(proj({ executors: { count: 1, packages: ["git"] } }), /project\.executors\.packages/);
  rejects(proj({ executors: { count: 1, kind: "container", disk: "50GiB" } }), /project\.executors\.disk/);
  rejects(proj({ executors: { count: 1, kind: "vm", strict: true } }), /project\.executors\.strict/);
});

// The control container's own limit (first-install spec, §6.3, step 3).
test("control.memory: null or a size; anything else is refused", () => {
  assert.equal(parse(proj({ control: { memory: "2GiB" } })).project!.control.memory, "2GiB");
  assert.equal(parse(proj({ control: {} })).project!.control.memory, null);
  rejects(proj({ control: { memory: "lots" } }), /project\.control\.memory/);
  rejects(proj({ control: { cpu: 2 } }), /project\.control/);
});

// Un connecteur de tickets hors de ce dépôt (docs/connector.md) : son
// exécutable sur l'hôte, et le fichier d'identifiants s'il en faut un.
test("tickets.adapter: an absolute command, an optional credential file; anything else is refused", () => {
  const adapter = (a: unknown) => parse(proj({ tickets: { adapter: a } })).project!.tickets.adapter;
  assert.deepEqual(adapter({ command: "/opt/tickets/linear-adapter" }), { command: "/opt/tickets/linear-adapter", credential: null });
  assert.deepEqual(adapter({ command: "/opt/a", credential: "~/.config/agent-forge/linear-token" }),
    { command: "/opt/a", credential: "~/.config/agent-forge/linear-token" });
  for (const bad of [{ command: "linear-adapter" }, {}, { command: "/opt/a", credential: "token" }, { command: "/opt/a", credential: "/run/x\u0000y" },
    { command: "/opt/a", args: ["x"] }, "/opt/a"]) {
    rejects(proj({ tickets: { adapter: bad } }), /project\.tickets\.adapter/);
  }
});

test("a full project round-trips", () => {
  const project = {
    repositories: { web: { repo: "o/web", lfs: true, specDir: "docs/specs", deployKey: null, base: null }, "api-2": { repo: "o/api", lfs: false, specDir: null, deployKey: null, base: null } },
    executors: { count: 16, memory: "8GiB", cpu: 4, strict: true, plugins: ["p@m"], env: "~/x.env", kind: "container", packages: [], disk: null },
    tickets: { base: "/srv/tickets", prefix: "FG", adapter: null },
    briefs: { dir: "/srv/briefs" },
    control: { memory: "2GiB" },
    gitIdentity: { name: "N", email: "n@example.com" },
  };
  assert.deepEqual(parse({ project }).project, project);
});

test("each rule is refused naming its key", () => {
  rejects({ project: { executors: { count: 1 } } }, /project\.repositories/);
  rejects(proj({ repositories: {} }), /project\.repositories/);
  rejects(proj({ repositories: { Web: { repo: "o/web" } } }), /project\.repositories\.Web/);
  // Ni tiret final ni double tiret : un seul motif de nom pour la config, l'API et upload-pack.
  rejects(proj({ repositories: { "web-": { repo: "o/web" } } }), /project\.repositories\.web-/);
  rejects(proj({ repositories: { "a--b": { repo: "o/web" } } }), /project\.repositories\.a--b/);
  rejects(proj({ repositories: { web: { repo: "nope" } } }), /project\.repositories\.web\.repo/);
  rejects(proj({ repositories: { web: { repo: "o/w", lfs: 1 } } }), /project\.repositories\.web\.lfs/);
  // Le dossier où le ship copie la spec : relatif, sans « .. » ni segment vide.
  for (const specDir of ["../x", "/abs", "a//b", "a/../b", "", "a/", "a b", "x".repeat(201)]) {
    rejects(proj({ repositories: { web: { repo: "o/w", specDir } } }), /project\.repositories\.web\.specDir/);
  }
  rejects(proj({ executors: {} }), /project\.executors\.count/);
  rejects(proj({ executors: { count: 0 } }), /project\.executors\.count/);
  rejects(proj({ executors: { count: 17 } }), /project\.executors\.count/);
  rejects(proj({ executors: { count: 1, memory: "lots" } }), /project\.executors\.memory/);
  rejects(proj({ executors: { count: 1, cpu: 0 } }), /project\.executors\.cpu/);
  rejects(proj({ executors: { count: 1, strict: "y" } }), /project\.executors\.strict/);
  rejects(proj({ executors: { count: 1, plugins: ["a b"] } }), /project\.executors\.plugins/);
  rejects(proj({ executors: { count: 1, env: "rel.env" } }), /project\.executors\.env/);
  rejects(proj({ tickets: { base: "rel" } }), /project\.tickets\.base/);
  rejects(proj({ tickets: { prefix: "bad prefix" } }), /project\.tickets\.prefix/);
  rejects(proj({ gitIdentity: { name: "N" } }), /project\.gitIdentity\.email/);
  rejects(proj({ extra: 1 }), /unknown key project\.extra/);
});

test("a config that still holds teams or pilot is refused, with or without a project", () => {
  rejects({ ...proj(), teams: { web: { repo: "o/web" } } }, /teams and pilot are gone/);
  rejects({ pilot: {} }, /teams and pilot are gone/);
  rejects({ teams: {} }, /teams and pilot are gone/);
});

// Décision 51 : une clé de déploiement facultative, un fichier de l'hôte.
test("a deploy key is an absolute path (or ~/…) on the host; a relative one is refused", () => {
  const withKey = (deployKey: unknown) => proj({ repositories: { web: { repo: "o/web", deployKey } } });
  assert.equal(parse(withKey("~/.ssh/web-deploy")).project!.repositories.web.deployKey, "~/.ssh/web-deploy");
  assert.equal(parse(withKey("/etc/forge/web")).project!.repositories.web.deployKey, "/etc/forge/web");
  assert.equal(parse(withKey(null)).project!.repositories.web.deployKey, null);
  rejects(withKey("keys/web"), /project\.repositories\.web\.deployKey/);
  rejects(withKey(3), /project\.repositories\.web\.deployKey/);
});

// Première installation, plan 1 : une base déclarée l'emporte sur la branche par défaut du dépôt.
test("a repository's base is a branch name, null by default", () => {
  const withBase = (base: unknown) => proj({ repositories: { web: { repo: "o/web", base } } });
  assert.equal(parse(withBase("develop")).project!.repositories.web.base, "develop");
  assert.equal(parse(withBase(null)).project!.repositories.web.base, null);
  rejects(withBase("a..b"), /project\.repositories\.web\.base/);
  rejects(withBase("stack:T-1"), /project\.repositories\.web\.base/);
});
