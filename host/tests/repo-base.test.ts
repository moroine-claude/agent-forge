// La branche de base d'un dépôt (première installation, plan 1, tâche 1) : sa
// branche par défaut, lue chez le distant, gardée à côté des miroirs ; une
// base déclarée dans la config l'emporte. De vrais dépôts, dans un dossier
// temporaire.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "../../shared/src/system/context.ts";
import { fakeContext } from "../../tests/lib/fake-context.ts";
import { remoteDefaultBranch, type GitRemote } from "../src/services/git/mirror.ts";
import { learnBase, recordBase, repoBase } from "../src/services/git/repo-base.ts";
import type { ProjectConfig } from "../../shared/src/config/project-config.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-repo-base-"));
  process.env.FORGE_MIRRORS = join(dir, "mirrors");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.FORGE_MIRRORS;
});

const git = (args: string[], cwd = dir) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
// Un distant local : le chemin du dépôt pour URL, le transport file permis.
const local = (path: string): GitRemote => ({ url: () => path, protocol: ["-c", "protocol.file.allow=always"] });

test("remoteDefaultBranch gives the branch the remote's HEAD points to, and null for a repository with no commit", async () => {
  git(["init", "-q", "-b", "develop", "work"]);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"], join(dir, "work"));
  git(["clone", "-q", "--bare", "work", "full.git"]);
  git(["init", "-q", "--bare", "empty.git"]);
  const ctx = createContext();
  assert.equal(await remoteDefaultBranch(ctx, "o/full", local(join(dir, "full.git"))), "develop");
  assert.equal(await remoteDefaultBranch(ctx, "o/empty", local(join(dir, "empty.git"))), null);
  await assert.rejects(remoteDefaultBranch(ctx, "o/gone", local(join(dir, "gone.git"))), /cannot read the default branch of o\/gone/);
});

const project = (base: string | null): ProjectConfig => ({
  repositories: { web: { repo: "o/web", lfs: false, specDir: null, deployKey: null, base } },
  executors: { count: 1, memory: null, cpu: null, strict: false, plugins: [], env: null, kind: "container", packages: [], disk: null },
  tickets: { base: "/t", prefix: "T", adapter: null },
  briefs: { dir: "~/b" },
  control: { memory: null },
  gitIdentity: null,
});

test("a configured base wins over the recorded default branch; without either, none", () => {
  assert.equal(repoBase(project(null), "web"), null);
  recordBase("web", "develop");
  assert.equal(repoBase(project(null), "web"), "develop");
  assert.equal(repoBase(project("release"), "web"), "release");
  recordBase("web", null);
  assert.equal(repoBase(project(null), "web"), null);
});

test("learnBase: a mirror with no branch is an empty repository, without asking the remote; a configured base needs no remote either", async () => {
  git(["init", "-q", "--bare", "empty.git"]);
  const ctx = createContext();
  // A remote that cannot be reached: never asked for an empty mirror.
  const nowhere = local(join(dir, "nowhere.git"));
  assert.equal(await learnBase(ctx, project(null), "web", "o/web", join(dir, "empty.git"), { remote: nowhere }), null);
  git(["init", "-q", "-b", "trunk", "work"]);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"], join(dir, "work"));
  git(["clone", "-q", "--bare", "work", "full.git"]);
  assert.equal(await learnBase(ctx, project("release"), "web", "o/web", join(dir, "full.git"), { remote: nowhere }), "release");
  // Unreadable remote, nothing recorded: the mirror's own HEAD, with a warning.
  const warned: string[] = [];
  const quiet = { ...ctx, err: (l: string) => void warned.push(l) };
  assert.equal(await learnBase(quiet, project(null), "web", "o/web", join(dir, "full.git"), { remote: nowhere }), "trunk");
  assert.match(warned.join("\n"), /cannot read the default branch of o\/web/);
});

// Relecture de la PR 226, point 6 : un nom de branche que git refuserait n'est pas retenu.
test("remoteDefaultBranch refuses a name that is not a branch name", async () => {
  const ctx = fakeContext({ rules: [{ match: "ls-remote --symref", stdout: "ref: refs/heads/-x..y\tHEAD\n" }] });
  await assert.rejects(remoteDefaultBranch(ctx, "o/web"), /is not a branch name/);
});
