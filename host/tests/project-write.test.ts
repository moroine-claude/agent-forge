import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeContext, type ExecRule, type FakeContext } from "../../tests/lib/fake-context.ts";
import { cmdTeam } from "../src/commands/team/index.ts";

let home: string;
let cfgFile: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "forge-project-write-"));
  mkdirSync(join(home, "agent-forge"), { recursive: true });
  cfgFile = join(home, "agent-forge", "config.json");
  process.env.XDG_CONFIG_HOME = home;
  delete process.env.XDG_DATA_HOME;
  process.env.FORGE_HOME = home;
  process.env.FORGE_MIRRORS = join(home, "mirrors");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const k of ["XDG_CONFIG_HOME", "FORGE_HOME", "FORGE_MIRRORS"]) delete process.env[k];
});

const RULES: ExecRule[] = [{ match: "systemctl show -p MemoryMin", stdout: "335544320\n" }];

// ssh-keygen writes the two halves of the key, as the real one does (mode 600).
function withKeygen(ctx: FakeContext): FakeContext {
  const exec = ctx.exec;
  ctx.exec = async (argv, o) => {
    if (argv[0] === "ssh-keygen") {
      ctx.calls.push(argv);
      const file = argv[argv.indexOf("-f") + 1];
      writeFileSync(file, "PRIVATE", { mode: 0o600 });
      writeFileSync(`${file}.pub`, `ssh-ed25519 AAAAPUB ${argv[argv.indexOf("-C") + 1]}\n`);
      return { code: 0, stdout: "", stderr: "" };
    }
    return exec(argv, o);
  };
  return ctx;
}
const ctxOf = (stdin?: string) => {
  const ctx = withKeygen(fakeContext({ rules: RULES }));
  return { ctx, opts: stdin === undefined ? {} : { stdin: async () => stdin } };
};
const lastJson = (ctx: FakeContext) => JSON.parse(ctx.out_lines.at(-1)!);

test("project-read without a project gives null, the host's figures, and no bases", async () => {
  const { ctx } = ctxOf();
  assert.equal(await cmdTeam(ctx, ["project-read"]), 0);
  const r = lastJson(ctx);
  assert.equal(r.version, 1);
  assert.equal(r.project, null);
  assert.deepEqual(r.kept, []);
  assert.ok(r.host.memoryBytes > 0 && r.host.cpus > 0);
  assert.equal(r.host.reserveBytes, 2 * 335544320);
  assert.deepEqual(r.bases, {});
});

test("project-read names the keys the guide does not know as kept, and never a key's path", async () => {
  writeFileSync(cfgFile, JSON.stringify({ project: {
    repositories: { web: { repo: "o/web", deployKey: "~/.ssh/web-deploy", specDir: "docs/specs" } },
    executors: { count: 2, memory: "4GiB", plugins: ["p@m"] },
    tickets: { adapter: { command: "/opt/a", credential: "~/secret" } },
  } }));
  const { ctx } = ctxOf();
  assert.equal(await cmdTeam(ctx, ["project-read"]), 0);
  const r = lastJson(ctx);
  assert.deepEqual(r.project, {
    repositories: { web: { repo: "o/web", deployKey: true, base: null } },
    executors: { count: 2, memory: "4GiB" }, control: { memory: null },
  });
  for (const k of ["tickets.adapter", "repositories.web.specDir", "executors.plugins"]) assert.ok(r.kept.includes(k), `${k} in ${r.kept}`);
  const text = ctx.out_lines.join("\n");
  assert.ok(!text.includes("web-deploy") && !text.includes("secret") && !text.includes("/opt/a"), text);
});

const NEW = {
  repositories: { web: { repo: "o/web", deployKey: false, base: null }, api: { repo: "o/api", deployKey: false, base: null } },
  executors: { count: 1, memory: "4GiB" }, control: { memory: "2GiB" },
};

test("project-write adds a repository and keeps the adapter, specDir and a top-level limits", async () => {
  writeFileSync(cfgFile, JSON.stringify({
    limits: { memory: "80%" },
    project: {
      repositories: { web: { repo: "o/web", specDir: "docs/specs" } }, executors: { count: 2 },
      tickets: { adapter: { command: "/opt/a" } },
    },
  }));
  const { ctx, opts } = ctxOf(JSON.stringify(NEW));
  assert.equal(await cmdTeam(ctx, ["project-write"], opts), 0);
  const written = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(written.limits, { memory: "80%" });
  assert.equal(written.project.repositories.web.specDir, "docs/specs");
  assert.equal(written.project.repositories.api.repo, "o/api");
  assert.deepEqual(written.project.tickets.adapter, { command: "/opt/a" });
  assert.deepEqual(written.project.executors, { count: 1, memory: "4GiB" });
  assert.deepEqual(written.project.control, { memory: "2GiB" });
  assert.equal(lastJson(ctx).version, 1);
});

// Le guide ne connaît pas encore le type d'exécuteur (#347) : une écriture le garde.
test("project-write keeps the executors' kind, packages and disk", async () => {
  const vm = { kind: "vm", packages: ["docker.io"], disk: "50GiB" };
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 2, ...vm } } }));
  const { ctx, opts } = ctxOf(JSON.stringify(NEW));
  assert.equal(await cmdTeam(ctx, ["project-write"], opts), 0);
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).project.executors, { count: 1, memory: "4GiB", ...vm });
});

test("config.json.before holds the old file", async () => {
  const old = JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 2 } } });
  writeFileSync(cfgFile, old);
  const { ctx, opts } = ctxOf(JSON.stringify(NEW));
  assert.equal(await cmdTeam(ctx, ["project-write"], opts), 0);
  assert.equal(readFileSync(`${cfgFile}.before`, "utf8"), old);
});

test("a project the validation refuses writes nothing and leaves the file byte for byte", async () => {
  const old = JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 2 } } }, null, 1);
  writeFileSync(cfgFile, old);
  const twice = { ...NEW, repositories: { web: { repo: "o/web", deployKey: false, base: null }, web2: { repo: "o/WEB", deployKey: false, base: null } } };
  const { ctx, opts } = ctxOf(JSON.stringify(twice));
  await assert.rejects(cmdTeam(ctx, ["project-write"], opts), /o\/web/i);
  assert.equal(readFileSync(cfgFile, "utf8"), old);
  assert.ok(!existsSync(`${cfgFile}.before`));
});

test("a repository name the configuration refuses creates no key", async () => {
  const bad = { ...NEW, repositories: { "../x": { repo: "o/web", deployKey: "create", base: null } } };
  const { ctx, opts } = ctxOf(JSON.stringify(bad));
  await assert.rejects(cmdTeam(ctx, ["project-write"], opts), /repositor/);
  assert.ok(!ctx.calls.some((c) => c[0] === "ssh-keygen"));
  assert.ok(!existsSync(cfgFile));
});

test("deployKey create makes a key of mode 600 and returns its public half; a second write keeps the same key", async () => {
  const withKey = { ...NEW, repositories: { web: { repo: "o/web", deployKey: "create", base: null } } };
  const first = ctxOf(JSON.stringify(withKey));
  assert.equal(await cmdTeam(first.ctx, ["project-write"], first.opts), 0);
  const path = JSON.parse(readFileSync(cfgFile, "utf8")).project.repositories.web.deployKey as string;
  assert.equal(path, join(home, "agent-forge", "deploy-keys", "web"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(lastJson(first.ctx).publicKeys, { web: "ssh-ed25519 AAAAPUB forge-deploy-web" });
  assert.ok(!first.ctx.out_lines.join("\n").includes(path));

  const second = ctxOf(JSON.stringify(withKey));
  assert.equal(await cmdTeam(second.ctx, ["project-write"], second.opts), 0);
  assert.ok(!second.ctx.calls.some((c) => c[0] === "ssh-keygen"));
  assert.equal(readFileSync(path, "utf8"), "PRIVATE");
  assert.deepEqual(lastJson(second.ctx).publicKeys, { web: "ssh-ed25519 AAAAPUB forge-deploy-web" });
});

test("deployKey true keeps the configured key; false removes it from the configuration", async () => {
  const key = join(home, "web-deploy");
  writeFileSync(key, "k", { mode: 0o600 });
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web", deployKey: key } }, executors: { count: 1 } } }));
  const keep = ctxOf(JSON.stringify({ ...NEW, repositories: { web: { repo: "o/web", deployKey: true, base: null } } }));
  assert.equal(await cmdTeam(keep.ctx, ["project-write"], keep.opts), 0);
  assert.equal(JSON.parse(readFileSync(cfgFile, "utf8")).project.repositories.web.deployKey, key);
  const drop = ctxOf(JSON.stringify({ ...NEW, repositories: { web: { repo: "o/web", deployKey: false, base: null } } }));
  assert.equal(await cmdTeam(drop.ctx, ["project-write"], drop.opts), 0);
  assert.equal(JSON.parse(readFileSync(cfgFile, "utf8")).project.repositories.web.deployKey, undefined);
});

test("deployKey true on a repository without a key, or a key file gone, is refused and writes nothing", async () => {
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web", deployKey: join(home, "gone") } }, executors: { count: 1 } } }));
  const before = readFileSync(cfgFile, "utf8");
  const gone = ctxOf(JSON.stringify({ ...NEW, repositories: { web: { repo: "o/web", deployKey: true, base: null } } }));
  await assert.rejects(cmdTeam(gone.ctx, ["project-write"], gone.opts), /does not exist/);
  const none = ctxOf(JSON.stringify({ ...NEW, repositories: { api: { repo: "o/api", deployKey: true, base: null } } }));
  await assert.rejects(cmdTeam(none.ctx, ["project-write"], none.opts), /api has no deploy key/);
  assert.equal(readFileSync(cfgFile, "utf8"), before);
});

test("repo-check says a readable repository and its base", async () => {
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 1 } } }));
  const ctx = fakeContext({ rules: [
    { match: "for-each-ref --count=1", stdout: "refs/heads/main\n" },
    { match: "ls-remote --symref", stdout: "ref: refs/heads/main\tHEAD\n" },
  ] });
  assert.equal(await cmdTeam(ctx, ["repo-check", "web"]), 0);
  assert.deepEqual(lastJson(ctx), { version: 1, repositories: { web: { readable: true, base: "main", error: null } } });
});

test("repo-check of a repository the host cannot read says so, with the error", async () => {
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 1 } } }));
  const ctx = fakeContext({ rules: [{ match: "clone --bare", code: 128, stderr: "ERROR: Repository not found." }] });
  assert.equal(await cmdTeam(ctx, ["repo-check", "web"]), 0);
  const r = lastJson(ctx).repositories.web;
  assert.equal(r.readable, false);
  assert.equal(r.base, null);
  assert.match(r.error, /Repository not found/);
});

// Relecture finale : project-read dit quels dépôts l'hôte a lus (leur miroir
// d'origine existe) et rend la moitié publique des clés qu'il a créées ; aucun
// message ne nomme le chemin d'une clé.
test("project-read says which repositories have an origin mirror, and the public half of the keys it created", async () => {
  mkdirSync(join(home, "mirrors", "repo-web.git"), { recursive: true });
  const first = ctxOf(JSON.stringify({ ...NEW, repositories: { web: { repo: "o/web", deployKey: false, base: null }, api: { repo: "o/api", deployKey: "create", base: null } } }));
  assert.equal(await cmdTeam(first.ctx, ["project-write"], first.opts), 0);
  const { ctx } = ctxOf();
  assert.equal(await cmdTeam(ctx, ["project-read"]), 0);
  const r = lastJson(ctx);
  assert.deepEqual(r.read, { web: true, api: false });
  assert.deepEqual(r.publicKeys, { api: "ssh-ed25519 AAAAPUB forge-deploy-api" });
});

test("a deploy key file gone is refused naming its repository, never its path", async () => {
  const gone = join(home, "secret-place", "web-key");
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web", deployKey: gone } }, executors: { count: 1 } } }));
  const w = ctxOf(JSON.stringify({ ...NEW, repositories: { web: { repo: "o/web", deployKey: true, base: null } } }));
  await assert.rejects(cmdTeam(w.ctx, ["project-write"], w.opts), (e: Error) => /the deploy key of web/.test(e.message) && !e.message.includes("secret-place"));
  const c = fakeContext({ rules: [] });
  assert.equal(await cmdTeam(c, ["repo-check", "web"]), 0);
  const r = lastJson(c).repositories.web;
  assert.equal(r.readable, false);
  assert.match(r.error, /the deploy key of web/);
  assert.ok(!c.out_lines.join("\n").includes("secret-place"));
  assert.ok(!c.calls.some((x) => x[0] === "git"), "no fetch with a missing key");
});

// La relecture de la #234, point 3 : plusieurs dépôts en un appel, donc une
// seule connexion transmise à l'hôte ; un nom hors du projet est refusé avant
// tout fetch.
test("repo-check takes several repositories and answers each in one line", async () => {
  writeFileSync(cfgFile, JSON.stringify({ project: { repositories: { web: { repo: "o/web" }, api: { repo: "o/api" } }, executors: { count: 1 } } }));
  const ctx = fakeContext({ rules: [
    { match: "o/api", code: 128, stderr: "ERROR: Repository not found." },
    { match: "for-each-ref --count=1", stdout: "refs/heads/main\n" },
    { match: "ls-remote --symref", stdout: "ref: refs/heads/main\tHEAD\n" },
  ] });
  assert.equal(await cmdTeam(ctx, ["repo-check", "web", "api"]), 0);
  const r = lastJson(ctx).repositories;
  assert.deepEqual(r.web, { readable: true, base: "main", error: null });
  assert.equal(r.api.readable, false);
  const bad = fakeContext({ rules: [] });
  await assert.rejects(cmdTeam(bad, ["repo-check", "web", "nope"]), /nope is not a repository of the project/);
  assert.ok(!bad.calls.some((x) => x[0] === "git"));
});

// forge connect studio : l'hôte range le jeton et écrit le pont du Studio.
const STUDIO = { origin: "https://studio.example", backlog: "PLAN", epic: "PLAN-2", repository: "web", token: "jiroo_pat_SECRET" };
const WITH_PROJECT = { project: { repositories: { web: { repo: "o/web" } }, executors: { count: 1 }, tickets: { prefix: "W" } } };

test("studio-write keeps the token in a private file next to the configuration and writes the bridge, never echoing the token", async () => {
  writeFileSync(cfgFile, JSON.stringify(WITH_PROJECT));
  const { ctx, opts } = ctxOf(JSON.stringify(STUDIO));
  assert.equal(await cmdTeam(ctx, ["studio-write"], opts), 0);
  const token = join(home, "agent-forge", "studio", "api-token");
  assert.equal(readFileSync(token, "utf8"), "jiroo_pat_SECRET");
  assert.equal(statSync(token).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "agent-forge", "studio")).mode & 0o777, 0o700);
  const written = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(written.project.tickets, {
    prefix: "W", studio: { origin: "https://studio.example", backlog: "PLAN", epic: "PLAN-2", repository: "web", credential: token },
  });
  assert.deepEqual(lastJson(ctx), { version: 1, connected: true });
  assert.ok(!readFileSync(cfgFile, "utf8").includes("SECRET") && !ctx.out_lines.join("\n").includes("SECRET"));
  // project-read names the bridge, never the token's path.
  const r = ctxOf();
  assert.equal(await cmdTeam(r.ctx, ["project-read"]), 0);
  assert.deepEqual(lastJson(r.ctx).studio, { origin: "https://studio.example", backlog: "PLAN", epic: "PLAN-2", repository: "web" });
  assert.ok(!r.ctx.out_lines.join("\n").includes("api-token"));
});

test("studio-write refused by the validation writes neither the configuration nor the token", async () => {
  const old = JSON.stringify(WITH_PROJECT);
  writeFileSync(cfgFile, old);
  const { ctx, opts } = ctxOf(JSON.stringify({ ...STUDIO, repository: "api" }));
  await assert.rejects(cmdTeam(ctx, ["studio-write"], opts), (e: Error) => !e.message.includes("SECRET"));
  assert.equal(readFileSync(cfgFile, "utf8"), old);
  assert.equal(existsSync(join(home, "agent-forge", "studio", "api-token")), false);
});

test("studio-write remove takes the bridge out and deletes the token file", async () => {
  writeFileSync(cfgFile, JSON.stringify(WITH_PROJECT));
  assert.equal(await cmdTeam(ctxOf(JSON.stringify(STUDIO)).ctx, ["studio-write"], ctxOf(JSON.stringify(STUDIO)).opts), 0);
  const { ctx, opts } = ctxOf(JSON.stringify({ remove: true }));
  assert.equal(await cmdTeam(ctx, ["studio-write"], opts), 0);
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).project.tickets, { prefix: "W" });
  assert.equal(existsSync(join(home, "agent-forge", "studio", "api-token")), false);
  assert.deepEqual(lastJson(ctx), { version: 1, connected: false });
});
