import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeContext, type ExecRule } from "../../tests/lib/fake-context.ts";
import { FakeIncus } from "../../tests/lib/fake-incus.ts";
import { cmdTeam } from "../src/commands/team/index.ts";
import { recordBranch, setBuiltOn } from "../src/services/git/branch-records.ts";
import { recordBase } from "../src/services/git/repo-base.ts";
import { home, inControl, project, PROJECT, RULES, useHome } from "../../tests/lib/control-fixture.ts";
import { HANDLERS } from "../src/workstation-api/handlers.ts";
import { answerLine } from "../src/workstation-api/server.ts";
import { loadConfig } from "../src/services/config/config.ts";
import { configPath } from "../src/services/config/paths.ts";

// A verb of the protocol through the table, as forge rpc answers it (the replaced forge team verbs are
// gone, step 3 of forge rpc): the answer's data as the last line of stdout, 0; a refusal, its code and
// message on stderr, 1.
async function viaRpc(ctx: ReturnType<typeof fakeContext>, verb: string, params: object = {}, by?: string): Promise<number> {
  const a = JSON.parse(await answerLine(ctx, JSON.stringify({ v: 1, verb, params, ...(by === undefined ? {} : { by }) }),
    { handlers: HANDLERS, project: () => loadConfig(configPath()).project, commit: () => null }));
  if (!a.ok) return ctx.err(`${a.error.code}: ${a.error.message}`), 1;
  ctx.out(JSON.stringify(a.data));
  return 0;
}

useHome();

// ---------------------------------------------------------------- un projet (forge à tickets)

// Aucun clone (ni donc de remote team) n'existe encore dans un exécuteur neuf.
const NO_CLONE: ExecRule[] = [{ match: "-- test -d /workspace/", code: 1 }, { match: "remote get-url team", code: 2 }];


test("converge of a fresh project creates both mirrors of each repository, then the control and two executors, then restarts the API", async () => {
  const { fake, ctx } = project(undefined, NO_CLONE);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  const calls = ctx.calls.map((c) => c.join(" "));
  const launches = ctx.calls.filter((c) => c.includes("launch")).map((c) => c[c.indexOf("launch") + 2]);
  assert.deepEqual(launches, ["agent-control", "agent-executor-1", "agent-executor-2"]);
  for (const repo of ["web", "api"]) {
    const origin = calls.findIndex((c) => c.includes("clone --bare") && c.endsWith(`/repo-${repo}.git`));
    const team = calls.findIndex((c) => c.includes("init --bare") && c.endsWith(`/repo-${repo}.agents.git`));
    assert.ok(origin >= 0 && team > origin, calls.join("\n"));
    assert.ok(origin < calls.findIndex((c) => c.includes(" launch ")), "the mirrors come before any container");
  }
  const restart = calls.indexOf("systemctl --user try-restart forge-api.service");
  assert.ok(restart > calls.findLastIndex((c) => c.includes(" launch ")), calls.join("\n"));
  assert.ok(fake.instances.get("agent-forge")!.has("agent-executor-2"));
});

test("converge of a project converges the present members, never deletes a stray executor, and takes no team", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  for (const n of [1, 2, 3]) fake.addInstance("agent-forge", `agent-executor-${n}`, { status: "Running", config: { "user.forge.role": "executor" } });
  const { ctx } = project(fake);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  assert.ok(!ctx.calls.some((c) => c.includes("launch") || c.includes("delete")), ctx.calls.map((c) => c.join(" ")).join("\n"));
});

const LIVE_IDLE: ExecRule = { match: "-- hc get agent", stdout: '{"address":"t7","pid":21,"argv":["forge-agent"],"state":"live","status":{"state":"idle"}}' };
// systemctl is-active sort en 3 pour un service en échec, et en écrit l'état.
const ORCH_FAILED: ExecRule = { match: "systemctl is-active forge-orchestrator", code: 3, stdout: "failed\n" };
const HELD = { kind: "dev", ticket: "T-1", subtask: "T-1.2", repository: "web", branch: "agent/T-1.2", base: "agent/T-1.1" };

// #333, raison 4: an executor left after the count went down is removed only after a yes, and never one in the config,
// the control, or one that holds a mission (even with --force).
test("remove: a stray executor goes on a yes only; one in the config, the control or one with a mission never", async () => {
  const strays = () => {
    const fake = FakeIncus.withRuntime();
    fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
    for (const n of [1, 2, 3]) fake.addInstance("agent-forge", `agent-executor-${n}`, { status: "Running", config: { "user.forge.role": "executor" } });
    fake.addInstance("agent-forge", "agent-executor-4", { status: "Running", config: { "user.forge.role": "executor", "user.forge.mission": JSON.stringify(HELD) } });
    fake.addInstance("agent-forge", "agent-executor-5", { status: "Running", config: { "user.forge.role": "executor", "user.forge.mission": "{not json" } });
    return fake;
  };
  const deleted = (ctx: ReturnType<typeof fakeContext>) => ctx.calls.filter((c) => c.includes("delete")).map((c) => c.at(-2));
  for (const answer of [false, null]) {
    const { ctx } = project(strays(), [], [answer]);
    assert.equal(await cmdTeam(ctx, ["remove", "agent-executor-3"]), 1);
    assert.deepEqual(deleted(ctx), []);
  }
  const { fake, ctx } = project(strays(), [], [true]);
  assert.equal(await cmdTeam(ctx, ["remove", "agent-executor-3"]), 0);
  assert.deepEqual(deleted(ctx), ["agent-executor-3"]);
  assert.ok(!fake.instances.get("agent-forge")!.has("agent-executor-3"));
  for (const [name, refusal] of [["agent-executor-2", /in the config/], ["agent-control", /not an executor left/], ["agent-executor-4", /holds a mission/], ["agent-executor-5", /cannot be read/]] as const) {
    const { ctx } = project(strays());
    await assert.rejects(cmdTeam(ctx, ["remove", name], { force: true }), (e) => e instanceof Error && refusal.test(e.message));
    assert.deepEqual(deleted(ctx), [], name);
  }
});


test("status --json of a project prints its members: kind, presence, the mission held and the session", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running", config: { "user.forge.mission": JSON.stringify(HELD) } });
  const { ctx } = project(fake, [LIVE_IDLE, ORCH_FAILED]);
  assert.equal(await cmdTeam(ctx, ["status"], { json: true }), 0);
  assert.equal(ctx.out_lines.length, 1);
  assert.deepEqual(JSON.parse(ctx.out_lines[0]), { members: [
    { name: "agent-control", kind: "control", present: true, mission: null, session: "idle", orchestrator: "failed" },
    { name: "agent-executor-1", kind: "executor", present: true, mission: HELD, session: "idle" },
    { name: "agent-executor-2", kind: "executor", present: false, mission: null, session: "none" },
  ], problems: null, tickets: null });
});

test("status prints the orchestrator's problems under the table; unreachable, it says unavailable and exits 0", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  const line = "T-2: assign T-2.1 to agent-executor-1: refused";
  const problems: ExecRule = { match: "forge-team problems --json", stdout: JSON.stringify([line]) };
  const { ctx } = project(fake, [LIVE_IDLE, problems]);
  assert.equal(await cmdTeam(ctx, ["status"]), 0);
  const call = ctx.calls.map((c) => c.join(" ")).find((c) => c.includes("forge-team problems"))!;
  assert.ok(call.includes("exec agent-control --user 1001"), call);
  const json = project(fake, [LIVE_IDLE, problems]).ctx;
  await cmdTeam(json, ["status"], { json: true });
  assert.deepEqual(JSON.parse(json.out_lines[0]).problems, [line]);
  const down = project(fake, [LIVE_IDLE, { match: "forge-team problems --json", code: 2 }]).ctx;
  assert.equal(await cmdTeam(down, ["status"]), 0);
  assert.ok(down.out_lines.at(-1)?.includes("unavailable"), down.out_lines.join("\n"));
});

test("status shows a blocked session, and warns of a mission whose agent waits on its screen", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running", config: { "user.forge.mission": JSON.stringify(HELD) } });
  const { ctx } = project(fake, [{ match: "-- hc get agent", stdout: '{"argv":["forge-agent"],"state":"live","status":{"state":"blocked"}}' }]);
  assert.equal(await cmdTeam(ctx, ["status"]), 0);
  assert.ok(ctx.out_lines.some((l) => l.split(/\s+/).join(" ").trim() === "agent-executor-1 executor Running blocked T-1.2 (web)"),
    ctx.out_lines.join("\n"));
  const blocked = ctx.err_lines.filter((l) => l.startsWith("WARNING"));
  assert.equal(blocked.length, 1, ctx.err_lines.join("\n"));
  assert.ok(blocked[0].includes("agent-executor-1 holds T-1.2") && blocked[0].includes("blocked"), blocked[0]);
});

test("status: the orchestrator of a control that does not answer in time is unknown, with a deadline; a stopped control's is inactive", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  const { ctx } = project(fake, [{ match: "systemctl is-active forge-orchestrator", code: 124, timedOut: true }]);
  assert.equal(await cmdTeam(ctx, ["status"], { json: true }), 0);
  assert.equal(JSON.parse(ctx.out_lines[0]).members[0].orchestrator, "unknown");
  const at = ctx.calls.findIndex((c) => c.join(" ").endsWith("systemctl is-active forge-orchestrator"));
  assert.ok((ctx.execOptions[at]?.timeoutMs ?? 0) > 0);
  fake.instances.get("agent-forge")!.get("agent-control")!.status = "Stopped";
  const stopped = project(fake).ctx;
  assert.equal(await cmdTeam(stopped, ["status"], { json: true }), 0);
  assert.equal(JSON.parse(stopped.out_lines[0]).members[0].orchestrator, "inactive");
  assert.equal(JSON.parse(stopped.out_lines[0]).members[1].orchestrator, undefined);
});

test("status warns of a free executor whose clone has tracked changes, naming it and the clone; a busy one is not looked at", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running" });
  fake.addInstance("agent-forge", "agent-executor-2", { status: "Running", config: { "user.forge.mission": JSON.stringify(HELD) } });
  const { ctx } = project(fake, [{ match: "/workspace/api -c core.fsmonitor=false", stdout: " M a.ts\n" }]);
  assert.equal(await cmdTeam(ctx, ["status"]), 0);
  const status = ctx.calls.map((c) => c.join(" ")).filter((c) => c.includes("status --porcelain --untracked-files=no"));
  assert.ok(status.every((c) => c.includes("exec agent-executor-1 ")) && status.length === 2, status.join("\n"));
  const dirty = ctx.err_lines.filter((l) => l.startsWith("WARNING"));
  assert.equal(dirty.length, 1, ctx.err_lines.join("\n"));
  assert.ok(dirty[0].includes("agent-executor-1") && dirty[0].includes("/workspace/api"), dirty[0]);
});

test("for-repo of a project prints the repository's name; task-base its branches' sub-tasks and bases; upload-pack serves its team mirror", async () => {
  const { ctx } = project();
  assert.equal(await cmdTeam(ctx, ["for-repo", "o/api"]), 0);
  assert.deepEqual(ctx.out_lines, ["api"]);
  assert.equal(await cmdTeam(project().ctx, ["for-repo", "o/none"]), 1);

  mkdirSync(join(home, ".local", "share", "agent-forge", "api"), { recursive: true });
  const rec = (repository: string, subtask: string, base: string) =>
    ({ branch: `agent/${subtask}`, repository, ticket: subtask.split(".")[0], subtask, base, executor: null });
  writeFileSync(join(home, ".local", "share", "agent-forge", "api", "branches.json"), JSON.stringify({ version: 1, records: [
    rec("web", "T-1.2", "agent/T-1.1"), rec("api", "T-2.1", "origin/main"), rec("web", "T-1.1", "origin/main"), rec("web", "T-1.3", "--upload-pack=x"),
  ] }));
  const bases = project().ctx;
  assert.equal(await cmdTeam(bases, ["task-base", "web"]), 0);
  assert.deepEqual(bases.out_lines, ["T-1.1\torigin/main", "T-1.2\tagent/T-1.1"]);
  await assert.rejects(() => cmdTeam(project().ctx, ["task-base", "nope"]), /nope is not a repository of the project/);

  const pack = project().ctx;
  assert.equal(await cmdTeam(pack, ["upload-pack", "api", "/ignored"]), 0);
  assert.deepEqual(pack.out_lines, []);
  assert.deepEqual(pack.attachCalls[0].argv, ["git", "-c", "core.hooksPath=/dev/null", "upload-pack", join(home, "mirrors", "repo-api.agents.git")]);
  await assert.rejects(() => cmdTeam(project().ctx, ["upload-pack", "nope"]), /nope is not a repository of the project/);
});

test("sync <repository> of a project refreshes that repository's origin mirror from GitHub", async () => {
  const { ctx } = project();
  assert.equal(await cmdTeam(ctx, ["sync", "api"]), 0);
  const fetches = ctx.calls.map((c) => c.join(" ")).filter((c) => c.includes(" fetch --prune "));
  assert.equal(fetches.length, 1);
  assert.ok(fetches[0].includes(`--git-dir=${join(home, "mirrors", "repo-api.git")}`) && fetches[0].includes("o/API"), fetches[0]);
});

test("without a project, every subcommand says to declare one; for-repo answers nothing, exit 1", async () => {
  writeFileSync(join(home, "agent-forge", "config.json"), "{}");
  await assert.rejects(() => cmdTeam(fakeContext(), ["converge"]), /no project in .*config\.json/);
  const ctx = fakeContext();
  assert.equal(await cmdTeam(ctx, ["for-repo", "o/web"]), 1);
  assert.deepEqual(ctx.out_lines, []);
});

// Les limites promises (celle des exécuteurs, sinon celle du profil) contre la RAM moins la réserve de l'hôte.
const GIB = 2 ** 30;

test("converge warns, without refusing, when the containers' limits add up to more than the RAM minus the reserve", async () => {
  // Le contrôle et deux exécuteurs sans limite propre : 75 % de 4 GiB chacun, soit 9 GiB.
  const fake = FakeIncus.withRuntime();
  for (const n of ["agent-control", "agent-executor-1", "agent-executor-2"]) fake.addInstance("agent-forge", n, { status: "Running" });
  const { ctx } = project(fake);
  assert.equal(await cmdTeam(ctx, ["converge"], { hostMemory: 4 * GIB }), 0);
  const warning = ctx.err_lines.find((l) => l.startsWith("WARNING: the 3 containers' memory limits add up to 9.0 GiB"));
  assert.ok(warning?.includes("4.0 GiB of RAM, 0.0 GiB kept for the host"), ctx.err_lines.join("\n"));
});

test("converge counts the executors' own limit, the profile's for the control, and the reserve the host keeps", async () => {
  writeFileSync(join(home, "agent-forge", "config.json"), JSON.stringify({
    limits: { memory: "1GiB" }, project: { ...PROJECT.project, executors: { count: 2, memory: "512MiB" } },
  }));
  const reserve = { match: "systemctl show -p MemoryMin --value", stdout: `${GIB / 2}\n` };
  const fake = FakeIncus.withRuntime();
  for (const n of ["agent-control", "agent-executor-1", "agent-executor-2"]) fake.addInstance("agent-forge", n, { status: "Running" });
  // 2 GiB promis ; 4 GiB moins 2 × 0,5 GiB (system.slice, user.slice) = 3 GiB : rien à dire.
  const fits = fakeContext({ incus: fake, rules: [reserve, ...RULES] });
  await cmdTeam(fits, ["converge"], { hostMemory: 4 * GIB });
  assert.ok(!fits.err_lines.some((l) => l.includes("memory limits")), fits.err_lines.join("\n"));
  // Sur 2,5 GiB de RAM, il ne reste que 1,5 GiB.
  const tight = fakeContext({ incus: fake, rules: [reserve, ...RULES] });
  await cmdTeam(tight, ["converge"], { hostMemory: 2.5 * GIB });
  assert.ok(tight.err_lines.some((l) => l.includes("add up to 2.0 GiB, more than the 1.5 GiB")), tight.err_lines.join("\n"));
});

// ---------------------------------------------------------------- la main de l'humain

const JOURNAL = () => join(home, ".local", "share", "agent-forge", "api", "journal.jsonl");
const journalLines = () => readFileSync(JOURNAL(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
// Une sous-tâche jamais commencée : ni dans le miroir d'équipe, ni dans le clone.
const FRESH: ExecRule[] = [
  { match: "rev-parse --verify --quiet refs/remotes/team/agent/T-3.1", code: 1 },
  { match: "rev-parse --verify --quiet refs/heads/agent/T-3.1", code: 1 },
  LIVE_IDLE,
];
const instruction = (text: string) => async () => text;

test("assign: the human gives an executor a sub-task, its instruction from stdin, journaled as human with id 0", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running" });
  const { ctx } = project(fake, FRESH);
  recordBase("api", "main");
  assert.equal(await cmdTeam(ctx, ["assign", "agent-executor-1", "T-3.1"], { repository: "api", stdin: instruction("Corrige le login") }), 0);
  const held = JSON.parse(fake.instances.get("agent-forge")!.get("agent-executor-1")!.config["user.forge.mission"]);
  assert.deepEqual(held, { kind: "dev", ticket: "T-3", subtask: "T-3.1", repository: "api", branch: "agent/T-3.1", base: "origin/main" });
  assert.ok(ctx.calls.some((c) => c.join(" ").includes("/workspace/api") && c.join(" ").includes("switch -c agent/T-3.1 origin/main")));
  // La consigne n'est jamais dans un argv.
  assert.ok(!ctx.calls.some((c) => c.some((a) => a.includes("Corrige le login"))));
  const [line] = journalLines();
  assert.deepEqual([line.id, line.caller, line.op, line.to, line.task, line.outcome, line.text],
    [0, "human", "assign", "agent-executor-1", "T-3.1", "ok", "Corrige le login"]);
});

test("assign reads the repository and the base from the branch's record, and refuses what the API would", async () => {
  // La base de chaque dépôt, retenue au converge.
  recordBase("web", "main");
  recordBase("api", "main");
  mkdirSync(join(home, ".local", "share", "agent-forge", "api"), { recursive: true });
  writeFileSync(join(home, ".local", "share", "agent-forge", "api", "branches.json"), JSON.stringify({ version: 1, records: [
    { branch: "agent/T-3.1", repository: "web", ticket: "T-3", subtask: "T-3.1", base: "origin/release", executor: "agent-executor-2" },
  ] }));
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running" });
  const { ctx } = project(fake, FRESH);
  assert.equal(await cmdTeam(ctx, ["assign", "agent-executor-1", "T-3.1"], { stdin: instruction("Reprends") }), 0);
  const held = JSON.parse(fake.instances.get("agent-forge")!.get("agent-executor-1")!.config["user.forge.mission"]);
  assert.deepEqual([held.repository, held.base], ["web", "origin/release"]);

  // Plusieurs dépôts et aucune fiche : il faut dire lequel.
  await assert.rejects(() => cmdTeam(project().ctx, ["assign", "agent-executor-1", "T-4.1"], { stdin: instruction("x") }),
    /several repositories/);
  await assert.rejects(() => cmdTeam(project().ctx, ["assign", "agent-executor-9", "T-3.1"], { stdin: instruction("x") }),
    /agent-executor-9 is not an executor of this project/);
  await assert.rejects(() => cmdTeam(project().ctx, ["assign", "agent-executor-1", "fix-login"], { repository: "web", stdin: instruction("x") }),
    /mission.ticket is not a ticket id/);
  await assert.rejects(() => cmdTeam(project().ctx, ["assign", "agent-executor-1", "T-4.1"], { repository: "web", stdin: instruction(" ") }),
    /instruction is empty/);
  // Les refus des arguments sont journalisés sous l'humain, comme les autres.
  const refused = journalLines().filter((l) => l.outcome === "refused");
  assert.deepEqual(refused.map((l) => [l.caller, l.op, l.to]).slice(0, 2),
    [["human", "assign", "agent-executor-9"], ["human", "assign", "agent-executor-1"]]);
  assert.match(refused[1].error, /mission.ticket is not a ticket id/);
});

test("assign to a busy executor is refused by the host and journaled refused; release frees it, journaled as human", async () => {
  // La base de chaque dépôt, retenue au converge.
  recordBase("web", "main");
  recordBase("api", "main");
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running", config: { "user.forge.mission": JSON.stringify(HELD) } });
  const { ctx } = project(fake, FRESH);
  await assert.rejects(() => cmdTeam(ctx, ["assign", "agent-executor-1", "T-3.1"], { repository: "web", stdin: instruction("x") }),
    /agent-executor-1 holds T-1.2/);
  assert.equal(await cmdTeam(ctx, ["release", "agent-executor-1"]), 0);
  assert.equal(fake.instances.get("agent-forge")!.get("agent-executor-1")!.config["user.forge.mission"], undefined);
  assert.deepEqual(journalLines().map((l) => [l.id, l.caller, l.op, l.outcome]), [[0, "human", "assign", "refused"], [0, "human", "release", "ok"]]);
});

test("converge: a running Pilot is left alone, and a change of its instructions is said; with none, it is started", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  for (const n of [1, 2]) fake.addInstance("agent-forge", `agent-executor-${n}`, { status: "Running", config: { "user.forge.role": "executor" } });
  const { ctx } = project(fake, [LIVE_IDLE]);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  assert.ok(ctx.out_lines.some((l) => l.startsWith("NOTE: the Pilot's instructions changed")), ctx.out_lines.join("\n"));
  assert.ok(!ctx.calls.some((c) => c.includes("agent-control") && c.join(" ").includes("-- hc run ")));

  const none = project(fake, [{ match: "agent-control --user 1001 --group 1001 --cwd /workspace --env HOME=/home/aiuser --env XDG_RUNTIME_DIR=/run/user/1001 --env DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus -- hc get agent", code: 3, stderr: '{"error":{"kind":"not_found"}}' }, LIVE_IDLE]).ctx;
  const exec = none.exec;
  none.exec = (argv, opts) => {
    if (argv.includes("agent-control") && argv.includes("hc") && argv.includes("get") && opts?.timeoutMs !== undefined) {
      return Promise.resolve({ code: 124, timedOut: true, stdout: "", stderr: "" });
    }
    return exec(argv, opts);
  };
  assert.equal(await cmdTeam(none, ["converge"]), 0);
  assert.ok(none.calls.some((c) => c.join(" ").includes("exec agent-control") && c.join(" ").includes("-- hc run ")), none.calls.map((c) => c.join(" ")).join("\n"));
});

test("status shows the kind of a mission that is not dev", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running", config: { "user.forge.mission": JSON.stringify({ ...HELD, kind: "qa" }) } });
  fake.addInstance("agent-forge", "agent-executor-2", { status: "Running", config: { "user.forge.mission": JSON.stringify({ ...HELD, kind: "rebase" }) } });
  const { ctx } = project(fake, [LIVE_IDLE, ORCH_FAILED]);
  assert.equal(await cmdTeam(ctx, ["status"]), 0);
  const rows = ctx.out_lines.map((l) => l.split(/\s+/).join(" ").trim());
  assert.ok(rows.includes("agent-executor-1 executor Running idle qa T-1 (web)"), rows.join("\n"));
  assert.ok(rows.includes("agent-executor-2 executor Running idle rebase T-1.2 (web)"), rows.join("\n"));
  // Un correctif travaille sur la branche de la sous-tâche qu'il corrige.
  fake.instances.get("agent-forge")!.get("agent-executor-2")!.config["user.forge.mission"] =
    JSON.stringify({ ...HELD, subtask: "T-1.3", branch: "agent/T-1.1" });
  const fix = project(fake, [LIVE_IDLE, ORCH_FAILED]).ctx;
  assert.equal(await cmdTeam(fix, ["status"]), 0);
  const fixRows = fix.out_lines.map((l) => l.split(/\s+/).join(" ").trim());
  assert.ok(fixRows.includes("agent-executor-2 executor Running idle fix T-1.3 of T-1.1 (web)"), fixRows.join("\n"));
});

test("status prints the tickets under way, by priority, and says when one waits for an answer; unreachable, unavailable", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  const list = [
    { id: "T-2", title: "Spinner\u001b[31m", status: "human-review", priority: 1, waiting: 0 },
    { id: "T-1", title: "Paginate", status: "dev", priority: 2, waiting: 1 },
  ];
  const tickets: ExecRule = { match: "forge-team tickets --json", stdout: JSON.stringify(list) };
  const problems: ExecRule = { match: "forge-team problems --json", stdout: "[]" };
  const { ctx } = project(fake, [LIVE_IDLE, tickets, problems]);
  assert.equal(await cmdTeam(ctx, ["status"]), 0);
  const out = ctx.out_lines.map((l) => l.split(/\s+/).join(" ").trim());
  const at = out.indexOf("TICKETS");
  assert.ok(at > 0, out.join("\n"));
  assert.deepEqual(out.slice(at + 1, at + 3), ["T-2 human-review Spinner[31m", "T-1 dev Paginate (waits for 1 answer)"]);
  // A ticket held for the human after two failed QAs says so.
  const held = project(fake, [LIVE_IDLE, { match: "forge-team tickets --json", stdout: JSON.stringify([{ ...list[0], held: true }]) }, problems]).ctx;
  assert.equal(await cmdTeam(held, ["status"]), 0);
  const heldOut = held.out_lines.map((l) => l.split(/\s+/).join(" ").trim());
  assert.ok(heldOut.includes("T-2 human-review Spinner[31m (waits for you after two failed QAs)"), heldOut.join("\n"));
  const call = ctx.calls.map((c) => c.join(" ")).find((c) => c.includes("forge-team tickets"))!;
  assert.ok(call.includes("exec agent-control --user 1001") && call.endsWith("tickets --json spec dev qa human-review pr-review"), call);
  const json = project(fake, [LIVE_IDLE, tickets, problems]).ctx;
  await cmdTeam(json, ["status"], { json: true });
  assert.deepEqual(JSON.parse(json.out_lines[0]).tickets, list);
  const stopped = FakeIncus.withRuntime();
  stopped.addInstance("agent-forge", "agent-control", { status: "Stopped", config: { "user.forge.role": "control" } });
  const down = project(stopped, [LIVE_IDLE]).ctx;
  assert.equal(await cmdTeam(down, ["status"]), 0);
  assert.ok(down.out_lines.some((l) => /^agent-control\s+control\s+Stopped/.test(l)), down.out_lines.join("\n"));
  assert.ok(down.out_lines.includes("tickets: unavailable"));
});

// ------------------------------------------- l'hôte répond au laptop sur un ticket (plan 3d, tâche 2)

const TICKET_REPLY = {
  ticket: { id: "T-1", title: "Paginate", description: "d", status: "human-review", priority: 2, repositories: [{ name: "web", base: "main" }] },
  subtasks: [
    { id: "T-1.2", ticket: "T-1", repository: "web", position: 2, rank: 2, status: "done", kind: "implementation", fixes: null, reason: null, branch: "agent/T-1.2", pr: null, text: "The list\nmore" },
    { id: "T-1.1", ticket: "T-1", repository: "web", position: 1, rank: 1, status: "done", kind: "implementation", fixes: null, reason: null, branch: "agent/T-1.1", pr: "https://github.com/o/web/pull/1", text: "The API" },
    { id: "T-1.3", ticket: "T-1", repository: "web", position: 1, rank: 3, status: "ready", kind: "fix", fixes: "T-1.1", reason: null, branch: null, pr: null, text: "Fix it" },
    // Annulé : ni dans le compte des correctifs, ni dans les sous-tâches à finir.
    { id: "T-1.4", ticket: "T-1", repository: "web", position: 1, rank: 4, status: "cancelled", kind: "fix", fixes: "T-1.1", reason: null, branch: null, pr: null, text: "Dropped" },
  ],
  requests: [], comments: [],
};
const MISSION_REPLY = { spec: "# Spec\n", answers: "A1\n", split: null };

test("team ticket prints the stack of the ticket's repository, bottom first, the fixes counted, the unfinished and the mission files", async () => {
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(TICKET_REPLY) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await cmdTeam(ctx, ["ticket", "T-1"]), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.join("\n")), {
    id: "T-1", title: "Paginate", status: "human-review",
    stacks: [{ repository: "web", base: "origin/main", specDir: null, subtasks: [
      { id: "T-1.1", branch: "agent/T-1.1", text: "The API", pr: "https://github.com/o/web/pull/1" },
      { id: "T-1.2", branch: "agent/T-1.2", text: "The list", pr: null },
    ] }],
    fixes: 1, unfinished: ["T-1.3"], cancelled: 1, spec: "# Spec\n", answers: "A1\n", lastQa: null,
  });
  // Without its comments, the last QA is unreadable: a failure, never "no QA".
  const { comments: _c, ...noComments } = TICKET_REPLY;
  const blind = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(noComments) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]).ctx;
  await assert.rejects(cmdTeam(blind, ["ticket", "T-1"]), /no readable comments/);
  const missing = project(inControl(), [{ match: "forge-team ticket T-7 --json", code: 1, stderr: "forge-team: ticket not found: T-7\n" }]).ctx;
  assert.equal(await cmdTeam(missing, ["ticket", "T-7"]), 1);
  assert.ok(missing.err_lines.some((l) => l.includes("ticket not found: T-7")), missing.err_lines.join("\n"));
});

test("team shipped runs the reserved channel's client as the orchestrator's user, the JSON on stdin; a refusal is relayed with exit 1", async () => {
  const prs = [{ subtask: "T-1.1", url: "https://github.com/o/web/pull/1" }];
  const client = "/opt/forge/containers/control/src/human-client.ts";
  const { ctx } = project(inControl(), [
    { match: "id -u forge-orch", stdout: "1002\n" },
    { match: "id -g forge-orch", stdout: "1002\n" },
    { match: client, stdout: '{"ok":true}\n' },
  ]);
  assert.equal(await cmdTeam(ctx, ["shipped", "T-1"], { stdin: async () => JSON.stringify(prs) }), 0);
  const i = ctx.calls.findIndex((c) => c.includes(client));
  const run = ctx.calls[i]!.join(" ");
  assert.ok(run.includes("exec agent-control --user 1002 --group 1002 "), run);
  assert.ok(!run.includes("--user 1001") && !run.includes("https://"), run);
  assert.deepEqual(JSON.parse(ctx.execOptions[i]!.input!), { op: "shipped", id: "T-1", prs });

  const refused = project(inControl(), [
    { match: "id -u forge-orch", stdout: "1002\n" },
    { match: "id -g forge-orch", stdout: "1002\n" },
    { match: client, code: 1, stdout: '{"ok":false,"error":"T-1 is dev: only a reviewed ticket is shipped"}\n', stderr: "T-1 is dev: only a reviewed ticket is shipped\n" },
  ]).ctx;
  assert.equal(await cmdTeam(refused, ["merged", "T-1"]), 1);
  assert.ok(refused.err_lines.some((l) => l.includes("T-1 is dev: only a reviewed ticket is shipped")), refused.err_lines.join("\n"));
});

// ------------------------------------------- les commentaires des pairs, côté hôte (plan 3e, tâche 2)

const ORCH_IDS: ExecRule[] = [{ match: "id -u forge-orch", stdout: "1002\n" }, { match: "id -g forge-orch", stdout: "1002\n" }];
const CLIENT_RULE = (added: number): ExecRule => ({ match: "/opt/forge/containers/control/src/human-client.ts", stdout: `{"ok":true,"added":${added}}\n` });
const PEER_INPUT = async () => JSON.stringify([{ key: "https://github.com/o/web/pull/1#comment-1", author: "alice", subtask: "T-1.1", where: null, text: "Rename it." }]);
const typed = (ctx: ReturnType<typeof fakeContext>) => ctx.calls.map((c) => c.join(" ")).filter((c) => c.includes(" hc send "));
const IDENTITY: ExecRule = { match: "--input-type=module-typescript", stdout: JSON.stringify("00000000-0000-4000-8000-000000000001") };
const SENT: ExecRule = { match: " hc send --json --if idle t7", stdout: '{"turn":1}' };

test("team peer-comments types one line in the Pilot's session only when comments were added: the ticket id and a count", async () => {
  const told = project(inControl(), [...ORCH_IDS, CLIENT_RULE(2), LIVE_IDLE, IDENTITY, SENT]).ctx;
  assert.equal(await cmdTeam(told, ["peer-comments", "T-1"], { stdin: PEER_INPUT }), 0);
  assert.deepEqual(JSON.parse(told.out_lines.at(-1)!), { added: 2, pilot: "told", pilotDelivery: "told" });
  const [line] = typed(told);
  assert.ok(line?.endsWith("[forge] ticket T-1: 2 new peer comments. Read all peer comments on this ticket (forge-team ticket T-1)"), line);
  assert.ok(!line.includes("alice") && !line.includes("Rename") && !line.includes("https://"), line);
  const none = project(inControl(), [...ORCH_IDS, CLIENT_RULE(0), LIVE_IDLE]).ctx;
  assert.equal(await cmdTeam(none, ["peer-comments", "T-1"], { stdin: PEER_INPUT }), 0);
  assert.deepEqual([JSON.parse(none.out_lines.at(-1)!), typed(none)], [{ added: 0, pilot: "nothing new" }, []]);
});

// #328, raison 2 : la ligne que l'hôte tape est celle que le prompt du Pilote lui annonce, au ticket et au nombre près.
test("the peer-comments line is the one the Pilot's prompt quotes", async () => {
  const { peerCommentsNotice } = await import("../src/commands/team/peer-comments.ts");
  const prompt = readFileSync(join(import.meta.dirname, "..", "..", "containers", "control", "pilot-prompt.md"), "utf8");
  const quoted = peerCommentsNotice("<id>", 2).replace(": 2 new", ": <n> new");
  assert.ok(prompt.includes(`\`${quoted}\``), quoted);
  assert.ok(prompt.includes(`\`${peerCommentsNotice("<id>", 1).match(/1 new peer comment\./)![0]}\``));
});

test("a status mismatch after recording comments still acknowledges the batch", async () => {
  const ctx = project(inControl(), [...ORCH_IDS, CLIENT_RULE(2), LIVE_IDLE, IDENTITY, { match: " hc send", code: 10 }]).ctx;
  assert.equal(await cmdTeam(ctx, ["peer-comments", "T-1"], { stdin: PEER_INPUT }), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { added: 2, pilot: "not running", pilotDelivery: "not told" });
  assert.equal(typed(ctx).length, 1);
});

test("a 509182f workstation can only announce delivery after a confirmed notice covering the whole import", async () => {
  const item = JSON.parse(await PEER_INPUT())[0];
  const batch = async (count: number, sendCode: number, added = count) => {
    const ctx = project(inControl(), [...ORCH_IDS, CLIENT_RULE(added), LIVE_IDLE, IDENTITY, { ...SENT, code: sendCode }]).ctx;
    assert.equal(await cmdTeam(ctx, ["peer-comments", "T-1"], { stdin: async () => JSON.stringify(Array(count).fill(item)) }), 0);
    return JSON.parse(ctx.out_lines.at(-1)!);
  };
  const full = await batch(100, 0), missed = await batch(1, 255);
  assert.deepEqual(full, { added: 100, pilot: "not running", pilotDelivery: "told" });
  assert.deepEqual(missed, { added: 1, pilot: "not running", pilotDelivery: "unconfirmed" });
  for (const replies of [[full, missed], [await batch(100, 10), missed]]) {
    assert.ok(replies.every(r => r.pilot === "not running"));
  }
  const final = await batch(1, 0), partial = await batch(100, 0, 3), duplicate = await batch(1, 0, 0);
  assert.deepEqual(partial, { added: 3, pilot: "not running", pilotDelivery: "told" });
  assert.equal(duplicate.pilot, "nothing new");
  // 509182f retains any "told", then falls back to "not running".
  function legacy(replies: typeof full[]) {
    let pilot = "nothing new";
    for (const r of replies) {
      if (r.pilot === "told" || (r.pilot === "not running" && pilot !== "told")) pilot = r.pilot;
    }
    return pilot;
  }
  assert.equal(legacy([full]), "not running");
  assert.equal(legacy([full, partial, duplicate]), "not running");
  assert.equal(legacy([partial, missed]), "not running");
  assert.equal(legacy([await batch(100, 10), final]), "told");
});

test("team peer-comments with the Pilot's session exited types nothing, starts nothing, and says so", async () => {
  const exited: ExecRule = { match: "hc get agent", stdout: '{"argv":["/usr/local/bin/forge-agent"],"state":"finished","reason":"exited","exit_code":0,"status":null}' };
  const ctx = project(inControl(), [...ORCH_IDS, CLIENT_RULE(1), exited]).ctx;
  assert.equal(await cmdTeam(ctx, ["peer-comments", "T-1"], { stdin: PEER_INPUT }), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { added: 1, pilot: "not running", pilotDelivery: "not running" });
  assert.deepEqual(typed(ctx), []);
  assert.ok(!ctx.calls.some((c) => c.join(" ").includes(" hc run ")));
});

// Lot 4 : les gestes d'un écran, par le canal réservé, puis la ligne qui réveille le Pilote (décision 90).
const GESTURE_CLIENT = (reply: object, code = 0): ExecRule => ({
  match: "/opt/forge/containers/control/src/human-client.ts", stdout: `${JSON.stringify(reply)}\n`, code,
  ...(code === 1 ? { stderr: `${(reply as { error?: string }).error}\n` } : {}),
});
const WAKE = "[forge] T-1: the human acted; read it with forge-team inbox T-1";
// Le réveil d'un geste passe par l'envoi simple, sans vérifier la conversation.
const WOKEN: ExecRule = { match: "-- hc send --json agent", stdout: '{"turn":1}' };
const clones = (ctx: ReturnType<typeof fakeContext>) => ctx.calls.map((c) => c.join(" ")).filter((c) => c.includes("git -C /workspace/") && c.includes("fetch origin"));
const mirrors = (ctx: ReturnType<typeof fakeContext>) => ctx.calls.map((c) => c.join(" ")).filter((c) => c.startsWith("git ") && c.includes(".git"));

test("a gesture: a reply that wakes types the fixed line once; one that does not types nothing", async () => {
  const told = project(inControl(), [...ORCH_IDS, GESTURE_CLIENT({ ok: true, already: false, phase: "spec-writing", wake: true }), LIVE_IDLE, WOKEN]).ctx;
  assert.equal(await viaRpc(told, "ticket.tell", { id: "T-1", text: "Shorter, please.", gesture: "g-1" }), 0);
  assert.deepEqual(typed(told).map((c) => c.endsWith(WAKE)), [true]);
  assert.ok(!typed(told)[0]!.includes("Shorter"), typed(told)[0]);
  assert.deepEqual(JSON.parse(told.out_lines.at(-1)!), { ticket: "T-1", already: false, phase: "spec-writing", wake: true, pilot: "told" });
  const quiet = project(inControl(), [...ORCH_IDS, GESTURE_CLIENT({ ok: true, already: false, phase: "launched", wake: false, subtasks: ["T-1.1"] }), LIVE_IDLE, WOKEN]).ctx;
  assert.equal(await viaRpc(quiet, "ticket.approve", { id: "T-1", file: "split", revision: 1 }), 0);
  assert.deepEqual([typed(quiet), JSON.parse(quiet.out_lines.at(-1)!).pilot], [[], null]);
});

test("a gesture: prepare brings the Pilot's clones up to date from the mirrors, never the origin; a dead session is started first", async () => {
  const { ctx } = project(inControl(), [...ORCH_IDS, GESTURE_CLIENT({ ok: true, already: false, phase: "interview", wake: true }),
    { match: "-- hc get agent", stdout: '{"argv":["/usr/local/bin/forge-agent"],"state":"finished","reason":"exited","exit_code":0,"status":null}' }, WOKEN]);
  const inner = ctx.exec;
  let started = false;
  ctx.exec = async (argv, opts) => {
    if (argv.join(" ").includes("-- hc run ")) started = true;
    if (started && argv.join(" ").includes("-- hc get agent")) {
      ctx.calls.push(argv);
      return { code: 0, stdout: '{"argv":["/usr/local/bin/forge-agent"],"state":"live","status":{"state":"idle"}}', stderr: "" };
    }
    return inner(argv, opts);
  };
  assert.equal(await viaRpc(ctx, "ticket.prepare", { id: "T-1" }, "Ada"), 0);
  const l = ctx.calls.map((c) => c.join(" "));
  const run = l.findIndex((c) => c.includes("-- hc run "));
  const send = l.findIndex((c) => c.includes(" hc send "));
  assert.ok(clones(ctx).length > 0 && run >= 0 && send > run, l.join("\n"));
  assert.deepEqual(mirrors(ctx), []);
  assert.equal(JSON.parse(ctx.out_lines.at(-1)!).pilot, "started");
});

// Créer un ticket depuis un écran (décision 97) : new n'a pas d'id, sa réponse porte celui du ticket créé.
test("ticket.new: no ticket id, the only repository filled by the host, several need one; the line names the new ticket", async () => {
  const NEW = { title: "Export", text: "A CSV.", gesture: "new-1" };
  const several = project(inControl()).ctx;
  assert.equal(await viaRpc(several, "ticket.new", NEW), 1);
  assert.match(several.err_lines.join("\n"), /^usage: .*several repositories/m);
  const { ctx } = project(inControl(), [...ORCH_IDS, GESTURE_CLIENT({ ok: true, ticket: "T-5", already: false, phase: null, wake: false })]);
  writeFileSync(join(home, "agent-forge", "config.json"), JSON.stringify({ project: { repositories: { web: { repo: "o/web" } }, executors: { count: 1 } } }));
  const sent: string[] = [];
  const inner = ctx.exec;
  ctx.exec = async (argv, opts) => {
    if (argv.join(" ").includes("human-client.ts")) sent.push(String(opts?.input));
    return inner(argv, opts);
  };
  assert.equal(await viaRpc(ctx, "ticket.new", NEW), 0);
  assert.equal(JSON.parse(sent[0]!).repository, "web");
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { ticket: "T-5", already: false, phase: null, wake: false, pilot: null });
  assert.deepEqual(typed(ctx), []);
});

// ------------------------------------------- les briefs, reçus et rendus par l'hôte (plan a des briefs, tâche 2)

test("team briefs-receive takes an archive on stdin and prints what changed; briefs-list then lists the set; briefs-send writes the Pilot's files", async () => {
  const { writeArchive } = await import("../../shared/src/workstation-api/briefs-archive.ts");
  const src = join(home, "src");
  mkdirSync(src);
  writeFileSync(join(src, "a.md"), "a");
  const tar = join(home, "a.tar");
  writeArchive(tar, src, ["a.md"]);
  const { ctx } = project();
  assert.equal(await cmdTeam(ctx, ["briefs-receive", "shop"], { stdinBytes: async () => readFileSync(tar) }), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { added: ["a.md"], changed: [], removed: [], change: null });
  assert.ok(existsSync(join(home, ".local", "share", "agent-forge", "briefs", "shop", "a.md")));
  const listed = project().ctx;
  assert.equal(await cmdTeam(listed, ["briefs-list"]), 0);
  assert.deepEqual(JSON.parse(listed.out_lines.at(-1)!).map((s: { set: string; files: number }) => [s.set, s.files]), [["shop", 1]]);
  let sent: Buffer | null = null;
  assert.equal(await cmdTeam(project().ctx, ["briefs-send", "shop"], { stdoutBytes: (b) => { sent = b; } }), 0);
  assert.equal(sent!.length, 1024, "no Pilot file: an empty archive");
  await assert.rejects(cmdTeam(project().ctx, ["briefs-receive", "Mes Specs"], { stdinBytes: async () => readFileSync(tar) }), /not a brief set name/);
});

// Plan c des briefs, tâche 3 : un dépôt qui change le brief d'un ticket le dit à l'orchestrateur, et au Pilote par une ligne.
test("team briefs-receive tells the orchestrator of each touched ticket, then types the set and a count to the Pilot, no path", async () => {
  const { writeArchive } = await import("../../shared/src/workstation-api/briefs-archive.ts");
  const { hashBrief, writeLinks } = await import("../../shared/src/ticket/brief-links.ts");
  const src = join(home, "src");
  mkdirSync(src);
  writeFileSync(join(src, "story.md"), "v1");
  const tar = join(home, "a.tar");
  writeArchive(tar, src, ["story.md"]);
  assert.equal(await cmdTeam(project().ctx, ["briefs-receive", "shop"], { stdinBytes: async () => readFileSync(tar) }), 0);
  const store = join(home, ".local", "share", "agent-forge", "briefs");
  writeLinks(store, "T-3", [{ path: "shop/story.md", hash: hashBrief(store, "shop/story.md") }]);
  writeFileSync(join(src, "story.md"), "v2");
  writeArchive(tar, src, ["story.md"]);
  const client: ExecRule = { match: "/opt/forge/containers/control/src/human-client.ts", stdout: '{"ok":true,"outcome":"stopped"}\n' };
  const { ctx } = project(inControl(), [...ORCH_IDS, client, LIVE_IDLE, IDENTITY, SENT]);
  assert.equal(await cmdTeam(ctx, ["briefs-receive", "shop"], { stdinBytes: async () => readFileSync(tar) }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual([out.change, out.tickets, out.pilot], [{ number: 1, tickets: ["T-3"] }, [{ ticket: "T-3", outcome: "stopped" }], "told"]);
  const sent = ctx.execOptions[ctx.calls.findIndex((c) => c.join(" ").includes("human-client.ts"))]!.input!;
  assert.deepEqual(JSON.parse(sent), { op: "brief-changed", id: "T-3", change: 1, paths: ["shop/story.md"] });
  const [line] = typed(ctx);
  assert.ok(line?.endsWith("[forge] briefs shop: 1 tickets touched by a change (/workspace/briefs/.forge/changes/1/)"), line);
  assert.ok(!line.includes("story.md"), line);
});

for (const failedSend of [false, true]) test(`briefs-receive keeps the deposit after ${failedSend ? "a status mismatch" : "the Pilot exits"}`, async () => {
  const { writeArchive } = await import("../../shared/src/workstation-api/briefs-archive.ts");
  const { hashBrief, writeLinks } = await import("../../shared/src/ticket/brief-links.ts");
  const src = join(home, "src");
  mkdirSync(src);
  writeFileSync(join(src, "story.md"), "v1");
  const tar = join(home, "a.tar");
  writeArchive(tar, src, ["story.md"]);
  await cmdTeam(project().ctx, ["briefs-receive", "shop"], { stdinBytes: async () => readFileSync(tar) });
  const store = join(home, ".local", "share", "agent-forge", "briefs");
  writeLinks(store, "T-3", [{ path: "shop/story.md", hash: hashBrief(store, "shop/story.md") }]);
  writeFileSync(join(src, "story.md"), "v2");
  writeArchive(tar, src, ["story.md"]);
  const exited: ExecRule = { match: "hc get agent", stdout: '{"argv":["/usr/local/bin/forge-agent"],"state":"finished","reason":"exited","exit_code":0,"status":null}' };
  const client: ExecRule = { match: "human-client.ts", stdout: '{"ok":true,"outcome":"noted"}\n' };
  const { ctx } = project(inControl(), [...ORCH_IDS, client, ...(failedSend ? [LIVE_IDLE, IDENTITY, { match: " hc send", code: 10 }] : [exited])]);
  assert.equal(await cmdTeam(ctx, ["briefs-receive", "shop"], { stdinBytes: async () => readFileSync(tar) }), 0);
  const reply = JSON.parse(ctx.out_lines.at(-1)!);
  assert.equal(reply.pilot, "not running");
  assert.equal(reply.pilotDelivery, failedSend ? "not told" : "not running");
  assert.equal(readFileSync(join(store, "shop/story.md"), "utf8"), "v2");
  if (failedSend) assert.equal(typed(ctx).length, 1);
  else assert.deepEqual(typed(ctx), []);
});

// Plan d des briefs, tâche 1 : l'hôte rend la liste des tickets, un ticket entier et un brief, en JSON.
const TICKETS_FULL = {
  tickets: [
    { id: "T-3", title: "Cart", status: "dev", priority: 1, waiting: 1, held: false, lastQa: null, prs: [], subtasks: { ready: 1, inDev: 1, done: 0, cancelled: 0 } },
    { id: "T-4", title: "Pay", status: "human-review", priority: 2, waiting: 0, held: true, lastQa: "ko", prs: ["https://github.com/o/web/pull/9"], subtasks: { ready: 0, inDev: 0, done: 2, cancelled: 0 } },
  ],
  problems: ["T-9: header line 1 is not \"key: value\""],
};

// #329, raison 4 et 1 : un jeu se retire ; jamais celui du Studio, ni celui d'un ticket en cours, ni sans lire les tickets.
test("team briefs-remove removes a set and the Pilot's marks, keeps a finished ticket's links; refuses the Studio's set, a ticket under way, unread tickets", async () => {
  const { writePilotMarks } = await import("../../shared/src/ticket/brief-links.ts");
  const { writeLinks, readLinks } = await import("../../shared/src/ticket/brief-links.ts");
  const store = join(home, ".local", "share", "agent-forge", "briefs");
  const deposit = (set: string) => {
    mkdirSync(join(store, set), { recursive: true });
    writeFileSync(join(store, set, "story.md"), "s");
  };
  deposit("shop");
  deposit("other");
  writeLinks(store, "T-3", [{ path: "shop/story.md", hash: null }]);
  writeLinks(store, "T-5", [{ path: "other/story.md", hash: null }]);
  // T-3 under way, T-5 finished: shop is refused, other goes.
  const underWay: ExecRule = { match: "--json --full", stdout: JSON.stringify({ tickets: [TICKETS_FULL.tickets[0]], problems: [] }) };
  await assert.rejects(cmdTeam(project(inControl(), [underWay]).ctx, ["briefs-remove", "shop"]), /under way come from shop: T-3/);
  assert.ok(existsSync(join(store, "shop", "story.md")));
  // The control stopped: the tickets cannot be read, nothing removed.
  await assert.rejects(cmdTeam(project().ctx, ["briefs-remove", "other"]), /cannot be read/);
  assert.ok(existsSync(join(store, "other", "story.md")));
  writePilotMarks(store, "other", { "note.md": "h" });
  const { ctx } = project(inControl(), [underWay]);
  assert.equal(await cmdTeam(ctx, ["briefs-remove", "other"]), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { set: "other", removed: true, tickets: ["T-5"] });
  assert.ok(!existsSync(join(store, "other")));
  assert.ok(!existsSync(join(store, ".forge", "pilot", "other.json")));
  assert.deepEqual(readLinks(store, "T-5"), [{ path: "other/story.md", hash: null }]);
  // The Studio's set, never.
  deposit("studio-specs");
  const { briefsRemoveCommand } = await import("../src/commands/team/briefs-remove.ts");
  const studio = project();
  const p = loadConfig(configPath()).project!;
  await assert.rejects(briefsRemoveCommand(studio.ctx, { ...p, briefs: { ...p.briefs, studio: { folder: "", set: "studio-specs" } } }, "studio-specs"), /Le Studio/);
  assert.ok(existsSync(join(store, "studio-specs", "story.md")));
});

test("tickets.list lists the tickets under way, as the channel reads them", async () => {
  const { ctx } = project(inControl(), [{ match: "--json --full", stdout: JSON.stringify(TICKETS_FULL) }]);
  assert.equal(await viaRpc(ctx, "tickets.list"), 0);
  // Sans pile (la réponse d'un contrôle d'avant), ni base ni dépôt.
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), {
    ...TICKETS_FULL, tickets: TICKETS_FULL.tickets.map((t) => ({ ...t, base: null, baseBranch: null, repository: null })),
  });
  // Without a status, every ticket that is not done or cancelled.
  const call = ctx.calls.map((c) => c.join(" ")).find((c) => c.includes("forge-team tickets"))!;
  for (const s of ["todo", "spec", "dev", "qa", "human-review", "pr-review"]) assert.ok(call.includes(` ${s}`), call);
  assert.ok(!call.includes(" done") && !call.includes(" cancelled"), call);
});

test("ticket.read holds the ticket, its briefs with whether they are present, sub-tasks, requests, comments and the three mission files", async () => {
  const store = join(home, ".local", "share", "agent-forge", "briefs");
  mkdirSync(join(store, "shop"), { recursive: true });
  writeFileSync(join(store, "shop", "story.md"), "s");
  const reply = { ...TICKET_REPLY, briefs: [{ path: "shop/story.md", hash: "h" }, { path: "shop/gone.md", hash: null }] };
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual(Object.keys(out), ["ticket", "held", "heldReason", "lastQa", "awaits", "waitingSince", "base", "baseBranch", "repository", "briefs", "subtasks", "requests", "comments", "mission", "problems", "qa", "preparation", "actions"]);
  assert.equal(out.preparation, null);
  // Le nom donné par l'écran qui l'a créé (décision 96) ; null pour un contrôle d'avant.
  assert.equal(out.ticket.createdBy, null);
  assert.deepEqual(out.briefs, [{ path: "shop/story.md", hash: "h", present: true }, { path: "shop/gone.md", hash: null, present: false }]);
  assert.deepEqual(out.mission, { spec: "# Spec\n", answers: "A1\n", split: null });
  assert.deepEqual(Object.keys(out.subtasks[0]), ["id", "repository", "position", "rank", "status", "kind", "fixes", "reason", "branch", "pr", "title", "text", "runs"]);
  assert.deepEqual([out.held, out.lastQa, out.requests, out.comments, out.qa], [false, null, [], [], []]);
});

// Lot 4 : un ticket préparé sur un écran, tel que le canal le rend.
const PREP = { ticket: "T-1", phase: "spec-review", at: "2026-12-04T09:12:00.000Z", openedBy: "Ada", interviewEndedAt: "2026-12-04T09:00:00.000Z",
  pilotReadAt: "2026-12-04T09:10:00.000Z", pilotWroteAt: "2026-12-04T09:12:00.000Z" };
const QUESTION = { id: "1", ticket: "T-1", subtask: null, text: "How many rows?", recommended: "20", answer: "20", at: "2026-12-04T08:00:00.000Z",
  context: "None in the brief.", revision: 1, answeredAt: "2026-12-04T08:30:00.000Z", answeredBy: "Ada" };
const SPEC_V1 = { ticket: "T-1", file: "spec", revision: 1, text: "# Spec\n", items: null, note: "From the answers.", at: "2026-12-04T09:12:00.000Z", approvedAt: null, approvedBy: null };

test("ticket.read gives a prepared ticket's preparation: phase, questions, versions, the Pilot's state; awaits spec-approval", async () => {
  const reply = { ...TICKET_REPLY, ticket: { ...TICKET_REPLY.ticket, status: "spec" }, subtasks: [], preparation: PREP, questions: [QUESTION], revisions: [SPEC_V1],
    comments: [{ id: "000001", ticket: "T-1", author: "human", kind: "message", subtask: null, at: "2026-12-04T09:05:00.000Z", text: "Hi", gesture: "g-1", by: "Ada" }] };
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual([out.awaits, out.waitingSince, out.requests], ["spec-approval", SPEC_V1.at, []]);
  assert.deepEqual(out.comments[0], { id: "000001", author: "human", kind: "message", subtask: null, at: "2026-12-04T09:05:00.000Z", text: "Hi", gesture: "g-1", by: "Ada" });
  assert.deepEqual(out.preparation, {
    phase: "spec-review", since: PREP.at, openedBy: "Ada", interviewEnded: true,
    pilot: { state: "waiting", on: null, since: PREP.pilotWroteAt },
    questions: [{ id: "1", text: "How many rows?", context: "None in the brief.", recommended: "20", answer: "20", revision: 1, at: QUESTION.at, answeredAt: QUESTION.answeredAt, answeredBy: "Ada" }],
    spec: { revisions: [{ revision: 1, writtenAt: SPEC_V1.at, note: "From the answers.", approvedAt: null, approvedBy: null }], text: "# Spec\n" },
    split: { revisions: [], items: null },
  });
  const v = project(inControl(), [{ match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) }]).ctx;
  assert.equal(await viaRpc(v, "ticket.revision", { id: "T-1", file: "spec", revision: 1 }), 0);
  assert.deepEqual(JSON.parse(v.out_lines.at(-1)!), { ticket: "T-1", file: "spec", revision: 1, text: "# Spec\n", items: null,
    note: "From the answers.", at: SPEC_V1.at, approvedAt: null, approvedBy: null });
  const none = project(inControl(), [{ match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) }]).ctx;
  assert.equal(await viaRpc(none, "ticket.revision", { id: "T-1", file: "spec", revision: 2 }), 1);
  assert.match(none.err_lines.join("\n"), /T-1 has no spec revision 2/);
});

test("brief.read gives a set's files, or one file whose text is null when it is not text; ../x is refused", async () => {
  const store = join(home, ".local", "share", "agent-forge", "briefs");
  mkdirSync(join(store, "shop"), { recursive: true });
  writeFileSync(join(store, "shop", "story.md"), "a story\n");
  writeFileSync(join(store, "shop", "mock.pdf"), Buffer.from([0x25, 0x50, 0x00, 0x01]));
  const set = project().ctx;
  assert.equal(await viaRpc(set, "brief.read", { path: "shop" }), 0);
  assert.deepEqual(JSON.parse(set.out_lines.at(-1)!), { set: "shop", files: [
    { path: "mock.pdf", bytes: 4, text: false }, { path: "story.md", bytes: 8, text: true },
  ] });
  const text = project().ctx;
  assert.equal(await viaRpc(text, "brief.read", { path: "shop/story.md" }), 0);
  assert.deepEqual(JSON.parse(text.out_lines.at(-1)!), { path: "shop/story.md", bytes: 8, text: "a story\n" });
  const bin = project().ctx;
  assert.equal(await viaRpc(bin, "brief.read", { path: "shop/mock.pdf" }), 0);
  assert.equal(JSON.parse(bin.out_lines.at(-1)!).text, null);
  const bad = project().ctx;
  assert.equal(await viaRpc(bad, "brief.read", { path: "../x" }), 1);
  assert.match(bad.err_lines.join("\n"), /not a brief set nor a file of one/);
});

// Conflits et rafraîchissement, tâche 3 : forge team pr-states, lu par forge sync.
test("team pr-states sends the JSON list read on stdin through the reserved channel", async () => {
  const client: ExecRule = { match: "human-client.ts", stdout: '{"ok":true,"done":false}\n' };
  const { ctx } = project(inControl(), [...ORCH_IDS, client]);
  assert.equal(await cmdTeam(ctx, ["pr-states", "T-1"], { stdin: async () => JSON.stringify(["T-1.1"]) }), 0);
  const i = ctx.calls.findIndex((c) => c.join(" ").includes("human-client.ts"));
  assert.deepEqual(JSON.parse(ctx.execOptions[i]!.input!), { op: "pr-states", id: "T-1", merged: ["T-1.1"] });
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { done: false });
});

// Conflits et rafraîchissement, tâche 5 : l'état de la base de chaque ticket, et ses dépôts pour forge sync.
test("tickets.list says, from the host's mirrors, whether each ticket's stack is on its base's tip, behind it, or being rebased", async () => {
  const OLD = "1".repeat(40);
  const TIP = "2".repeat(40);
  const at = (id: string, over: object) => ({ id, title: id, status: "human-review", priority: 1, waiting: 0, held: false, lastQa: "ok", prs: [],
    subtasks: { ready: 0, inDev: 0, done: 1, cancelled: 0 }, ...over });
  const full = { tickets: [
    at("T-5", { stack: { repository: "web", branch: "agent/T-5.1", base: "main" }, rebasing: false }),
    at("T-6", { stack: { repository: "web", branch: "agent/T-6.1", base: "main" }, rebasing: false }),
    at("T-7", { stack: { repository: "web", branch: "agent/T-7.1", base: "main" }, rebasing: true }),
    at("T-8", { stack: { repository: "web", branch: "agent/T-8.1", base: "main" }, rebasing: false }),
  ], problems: [] };
  project();
  for (const [t, built] of [["T-5", OLD], ["T-6", TIP], ["T-7", OLD]] as const) {
    recordBranch({ branch: `agent/${t}.1`, repository: "web", ticket: t, subtask: `${t}.1`, base: "origin/main", executor: "agent-executor-1" });
    setBuiltOn("web", `agent/${t}.1`, built);
  }
  const { ctx } = project(inControl(), [{ match: "--json --full", stdout: JSON.stringify(full) },
    { match: "rev-parse --verify --quiet refs/heads/main", stdout: `${TIP}\n` }]);
  assert.equal(await viaRpc(ctx, "tickets.list"), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!) as { tickets: Record<string, unknown>[] };
  assert.deepEqual(out.tickets.map((t) => [t.id, t.base, t.baseBranch, t.repository]), [
    ["T-5", "behind", "main", "o/web"], ["T-6", "current", "main", "o/web"], ["T-7", "rebasing", "main", "o/web"], ["T-8", null, "main", "o/web"],
  ]);
  assert.ok(out.tickets.every((t) => !("stack" in t) && !("rebasing" in t)));
});

// #240, lot 2 : le détail d'un ticket dit où en est sa pile face à sa base, comme la liste.
test("ticket.read says whether the ticket's stack is on its base's tip, behind it, or being rebased, and its owner/repo", async () => {
  project();
  recordBranch({ branch: "agent/T-1.1", repository: "web", ticket: "T-1", subtask: "T-1.1", base: "origin/main", executor: "agent-executor-1" });
  setBuiltOn("web", "agent/T-1.1", "1".repeat(40));
  const read = async (reply: object) => {
    const { ctx } = project(inControl(), [
      { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
      { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
      { match: "rev-parse --verify --quiet refs/heads/main", stdout: `${"2".repeat(40)}\n` },
    ]);
    assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
    const out = JSON.parse(ctx.out_lines.at(-1)!);
    return [out.base, out.baseBranch, out.repository];
  };
  assert.deepEqual(await read(TICKET_REPLY), ["behind", "main", "o/web"]);
  const rebasing = { ...TICKET_REPLY, subtasks: [...TICKET_REPLY.subtasks,
    { id: "T-1.5", ticket: "T-1", repository: "web", position: 1, rank: 5, status: "ready", kind: "fix", fixes: "T-1.1", reason: "rebase", branch: null, pr: null, text: "Rebase" }] };
  assert.deepEqual(await read(rebasing), ["rebasing", "main", "o/web"]);
  assert.deepEqual(await read({ ...TICKET_REPLY, subtasks: [] }), [null, null, null]);
});

// #240, lot 3 : la sous-tâche d'un commentaire est celle que la base garde, jamais relue de son texte.
test("ticket.read gives each comment the sub-task the base keeps, or null", async () => {
  const comments = [
    { id: "000001", ticket: "T-1", author: "agent-executor-1", kind: "note", subtask: null, at: "2026-12-02T10:00:00Z", text: "[forge report] T-1.2\n\nDone." },
    { id: "000002", ticket: "T-1", author: "agent-executor-1", kind: "note", subtask: "T-1.3", at: "2026-12-02T10:01:00Z", text: "[forge report] T-1.2\n\nSaid otherwise." },
    // A control from before lot 3: no sub-task at all.
    { id: "000003", ticket: "T-1", author: "pilot", kind: "note", at: "2026-12-02T10:02:00Z", text: "A word." },
  ];
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify({ ...TICKET_REPLY, comments }) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual(out.comments.map((c: { id: string; subtask: string | null }) => [c.id, c.subtask]), [["000001", null], ["000002", "T-1.3"], ["000003", null]]);
  assert.deepEqual(Object.keys(out.comments[0]), ["id", "author", "kind", "subtask", "at", "text", "gesture", "by"]);
});

// #240, lot 3 : depuis quand le ticket a changé et attend, et chaque sous-tâche avec son titre et ses passages.
test("ticket.read gives updatedAt, awaits, waitingSince, and each sub-task's title and runs", async () => {
  const run = (id: string, subtask: string, executor: string, endedAt: string | null, outcome: string | null) =>
    ({ id, ticket: "T-1", subtask, executor, kind: "dev", startedAt: "2026-12-02T09:00:00Z", endedAt, outcome });
  const verdict = { id: "000001", ticket: "T-1", author: "orchestrator", kind: "note", subtask: "T-1.2", at: "2026-12-02T11:00:00Z",
    text: "[forge qa] ok event 3: to human review\nSub-tasks done when decided: 2.\n" };
  const reply = {
    ...TICKET_REPLY, ticket: { ...TICKET_REPLY.ticket, updatedAt: "2026-12-02T12:00:00Z" },
    subtasks: TICKET_REPLY.subtasks.map((s) => ({ ...s, title: s.id === "T-1.1" ? "The API" : null })),
    comments: [verdict],
    runs: [run("1", "T-1.1", "agent-executor-1", "2026-12-02T10:00:00Z", "released"), run("2", "T-1.1", "agent-executor-2", "2026-12-02T10:30:00Z", "done"), run("3", "T-1.2", "agent-executor-1", null, null)],
  };
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual([out.ticket.updatedAt, out.awaits, out.waitingSince], ["2026-12-02T12:00:00Z", "review", "2026-12-02T11:00:00Z"]);
  const of = (id: string) => out.subtasks.find((s: { id: string }) => s.id === id);
  assert.equal(of("T-1.1").title, "The API");
  assert.equal(of("T-1.2").title, null);
  assert.deepEqual(of("T-1.1").runs, [
    { id: "1", executor: "agent-executor-1", kind: "dev", startedAt: "2026-12-02T09:00:00Z", endedAt: "2026-12-02T10:00:00Z", outcome: "released" },
    { id: "2", executor: "agent-executor-2", kind: "dev", startedAt: "2026-12-02T09:00:00Z", endedAt: "2026-12-02T10:30:00Z", outcome: "done" },
  ]);
  assert.deepEqual(of("T-1.2").runs.map((r: { id: string }) => r.id), ["3"]);
  assert.deepEqual(of("T-1.3").runs, []);
});

test("ticket.read of a control from before lot 3: updatedAt, titles and waitingSince null, no runs", async () => {
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(TICKET_REPLY) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual([out.ticket.updatedAt, out.awaits, out.waitingSince], [null, "review", null]);
  assert.ok(out.subtasks.every((s: { title: unknown; runs: unknown[] }) => s.title === null && s.runs.length === 0));
});

test("team repositories lists the project's repositories and which ones have a deploy key, never the key's path", async () => {
  const { ctx } = project();
  writeFileSync(join(home, "agent-forge", "config.json"), JSON.stringify({ project: {
    repositories: { web: { repo: "o/web", deployKey: "~/.ssh/web-deploy" }, api: { repo: "o/api" } }, executors: { count: 1 },
  } }));
  assert.equal(await cmdTeam(ctx, ["repositories"]), 0);
  assert.deepEqual(JSON.parse(ctx.out_lines.at(-1)!), { version: 1, repositories: [
    { name: "web", repo: "o/web", deployKey: true, base: null }, { name: "api", repo: "o/api", deployKey: false, base: null },
  ] });
  assert.ok(!ctx.out_lines.join("\n").includes("web-deploy"));
});

// Relecture finale, 3 : converge crée le miroir et en tire les objets LFS avec la clé du dépôt.
test("converge creates the origin mirror of a repository with a deploy key, and fetches its LFS objects, with that key", async () => {
  const key = join(home, "web-deploy");
  writeFileSync(key, "k", { mode: 0o600 });
  const { ctx } = project(undefined, [...NO_CLONE, { match: "git-lfs/", stdout: "git-lfs/3.4.0\n" }]);
  writeFileSync(join(home, "agent-forge", "config.json"), JSON.stringify({ project: {
    repositories: { web: { repo: "o/web", lfs: true, deployKey: key } }, executors: { count: 1 },
  } }));
  await cmdTeam(ctx, ["converge"]).catch(() => 1);
  for (const what of ["clone --bare", "lfs fetch"]) {
    const i = ctx.calls.findIndex((c) => c.join(" ").includes(what));
    assert.ok(i >= 0, `${what}: ${ctx.calls.map((c) => c.join(" ")).join("\n")}`);
    assert.match(ctx.execOptions[i]?.env?.GIT_SSH_COMMAND ?? "", new RegExp(`^ssh -F /dev/null -i '${key}' `), what);
  }
});

// Relecture finale, 5 : forge team status dit aussi où en est un ticket face à sa base.
test("status says when a ticket's base moved", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  project();
  recordBranch({ branch: "agent/T-5.1", repository: "web", ticket: "T-5", subtask: "T-5.1", base: "origin/main", executor: "agent-executor-1" });
  setBuiltOn("web", "agent/T-5.1", "1".repeat(40));
  const list = [{ id: "T-5", title: "Old", status: "human-review", priority: 1, waiting: 0,
    stack: { repository: "web", branch: "agent/T-5.1", base: "main" }, rebasing: false }];
  const json = project(fake, [LIVE_IDLE, { match: "forge-team tickets --json", stdout: JSON.stringify(list) },
    { match: "forge-team problems --json", stdout: "[]" }, { match: "rev-parse --verify --quiet refs/heads/main", stdout: `${"2".repeat(40)}\n` }]).ctx;
  await cmdTeam(json, ["status"], { json: true });
  const t = JSON.parse(json.out_lines[0]).tickets[0];
  assert.deepEqual([t.base, t.baseBranch, "stack" in t, "rebasing" in t], ["behind", "main", false, false]);
});

// Première installation, plan 1, tâche 1 : un dépôt vide est dit, les autres convergent.
test("converge warns of a repository with no commit, and still creates the other's mirrors", async () => {
  const { ctx } = project(undefined, [...NO_CLONE, { match: "repo-web.git for-each-ref --count=1", stdout: "" }]);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  assert.ok(ctx.err_lines.some((l) => l.startsWith("WARNING: web (o/web) has no commit yet")), ctx.err_lines.join("\n"));
  const calls = ctx.calls.map((c) => c.join(" "));
  assert.ok(calls.some((c) => c.includes("clone --bare") && c.endsWith("/repo-api.git")), calls.join("\n"));
  assert.ok(calls.some((c) => c.includes("init --bare") && c.endsWith("/repo-api.agents.git")));
});

test("team repositories says each repository's base: the remote's default branch, or null for an empty one", async () => {
  const { ctx } = project(undefined, [...NO_CLONE, { match: "ls-remote --symref git@github.com:o/web.git", stdout: "ref: refs/heads/develop\tHEAD\nabc\tHEAD\n" },
    { match: "repo-api.git for-each-ref --count=1", stdout: "" }]);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  const r = project().ctx;
  assert.equal(await cmdTeam(r, ["repositories"]), 0);
  const out = JSON.parse(r.out_lines.at(-1)!) as { repositories: { name: string; base: string | null }[] };
  assert.deepEqual(out.repositories.map((x) => [x.name, x.base]), [["web", "develop"], ["api", null]]);
});

test("team sync of an empty repository warns, and exits 0", async () => {
  const { ctx } = project(undefined, [{ match: "for-each-ref --count=1", stdout: "" }]);
  mkdirSync(join(home, "mirrors", "repo-web.git"), { recursive: true });
  assert.equal(await cmdTeam(ctx, ["sync", "web"]), 0);
  assert.ok(ctx.err_lines.some((l) => l.startsWith("WARNING: web (o/web) has no commit yet")), ctx.err_lines.join("\n"));
});

// Un distant qu'on ne peut pas lire (pas d'agent transmis) n'arrête pas converge : un avertissement, et la base d'avant.
test("converge with a remote it cannot read warns and goes on, keeping the base it knew", async () => {
  const { ctx } = project(undefined, [...NO_CLONE, { match: "ls-remote --symref git@github.com:o/web.git", code: 128, stderr: "Permission denied (publickey)" }]);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  assert.ok(ctx.err_lines.some((l) => l.startsWith("WARNING: cannot read the default branch of o/web: Permission denied (publickey)")), ctx.err_lines.join("\n"));
});

// Relecture finale : la main de l'humain part de la base du dépôt, pas de `main`.
test("assign without --base starts from the repository's base: master here; an empty repository is said", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running" });
  const { ctx } = project(fake, FRESH);
  recordBase("api", "master");
  assert.equal(await cmdTeam(ctx, ["assign", "agent-executor-1", "T-3.1"], { repository: "api", stdin: instruction("x") }), 0);
  assert.equal(JSON.parse(fake.instances.get("agent-forge")!.get("agent-executor-1")!.config["user.forge.mission"]).base, "origin/master");
  recordBase("api", null);
  const empty = project(fake, FRESH).ctx;
  await assert.rejects(cmdTeam(empty, ["assign", "agent-executor-1", "T-3.2"], { repository: "api", stdin: instruction("x") }),
    /api \(o\/API\) has no commit yet/);
});

// Relecture de la PR 226, point 1 : un converge sur des miroirs qui ont leur base n'ouvre aucune connexion à GitHub.
test("converge with a recorded base still in the mirror does not read the remote's default branch", async () => {
  recordBase("web", "main");
  recordBase("api", "main");
  const { ctx } = project(undefined, NO_CLONE);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  assert.deepEqual(ctx.calls.filter((c) => c.includes("ls-remote")).map((c) => c.join(" ")), []);
});

// #240, lot 1 : chaque passage de QA, lu par l'hôte dans les commentaires du
// ticket ; un verdict d'avant ces lignes donne ce qu'il porte.
test("ticket.read lists each QA pass, from the new verdict lines and from an older one", async () => {
  const verdict = (id: string, text: string, author = "orchestrator") => ({ id, ticket: "T-1", author, kind: "note", at: `2026-12-02T10:0${id}:00Z`, text });
  const reply = { ...TICKET_REPLY, comments: [
    verdict("1", "[forge qa] ko event 3: fixes\nSub-tasks done when decided: 1.\n"),
    verdict("2", "[forge qa] ko event 7: fixes\nSub-tasks done when decided: 2.\nTested: T-1.2.\nFixes: T-1.3.\nRan:\n- npm test\n- the page\n\n" +
      "Defects:\n- T-1.1: empty\n  on two lines\n- (transverse): slow\n"),
    verdict("3", "[forge qa] ok event 9: to human review\n", "someone"),
  ] };
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual(out.qa, [
    { verdict: "ko", event: 3, outcome: "fixes", at: "2026-12-02T10:01:00Z", subtask: null, ran: [], defects: [], fixes: [], reportId: null },
    { verdict: "ko", event: 7, outcome: "fixes", at: "2026-12-02T10:02:00Z", subtask: "T-1.2", ran: ["npm test", "the page"],
      defects: [{ subtask: "T-1.1", text: "empty\non two lines" }, { subtask: null, text: "slow" }], fixes: ["T-1.3"], reportId: null },
  ]);
  // Le dernier verdict n'a pas retenu le ticket.
  assert.equal(out.heldReason, null);
});

// Complément de la relecture de la #241 : pourquoi un ticket est retenu.
test("ticket.read says why a ticket is held: a ko without a named defect", async () => {
  const reply = { ...TICKET_REPLY, comments: [{ id: "000002", ticket: "T-1", author: "orchestrator", kind: "note", at: "2026-12-02T10:00:00Z",
    text: "[forge qa] ko event 3: held for the human\nSub-tasks done when decided: 2.\n\nThe QA said ko without naming a defect: no fix was created, the human decides with the Pilot.\n" }] };
  const { ctx } = project(inControl(), [
    { match: "forge-team ticket T-1 --json", stdout: JSON.stringify(reply) },
    { match: "forge-team mission T-1 --json", stdout: JSON.stringify(MISSION_REPLY) },
  ]);
  assert.equal(await viaRpc(ctx, "ticket.read", { id: "T-1" }), 0);
  const out = JSON.parse(ctx.out_lines.at(-1)!);
  assert.deepEqual([out.held, out.heldReason], [true, "no-defect"]);
});

test("converge says when the instructions of an executor that holds a mission change: its session keeps the old ones (#190, point 9)", async () => {
  const fake = FakeIncus.withRuntime();
  fake.addInstance("agent-forge", "agent-control", { status: "Running", config: { "user.forge.role": "control" } });
  fake.addInstance("agent-forge", "agent-executor-1", { status: "Running", config: { "user.forge.role": "executor", "user.forge.mission": JSON.stringify(HELD) } });
  fake.addInstance("agent-forge", "agent-executor-2", { status: "Running", config: { "user.forge.role": "executor" } });
  const { ctx } = project(fake, [LIVE_IDLE]);
  assert.equal(await cmdTeam(ctx, ["converge"]), 0);
  const notes = ctx.out_lines.filter((l) => l.startsWith("NOTE: agent-executor"));
  assert.deepEqual(notes.map((l) => l.split(":")[1]!.trim().split(" ")[0]), ["agent-executor-1"], ctx.out_lines.join("\n"));
  assert.match(notes[0]!, /T-1\.2/);
});
