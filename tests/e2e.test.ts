// Bout-en-bout : le VRAI binaire, avec un faux incus sur le PATH. Prouve le
// câblage que les tests unitaires ne voient pas — parsing d'argv, dispatch,
// codes de sortie, et la séparation stdout/stderr.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let bin: string;
const ENTRY = resolve("host/src/forge-host.ts");
const LAPTOP_ENTRY = resolve("workstation/src/forge.ts");

before(() => {
  bin = mkdtempSync(join(tmpdir(), "forge-e2e-bin-"));
  const stub = resolve("tests/lib/fake-incus-bin.ts");
  writeFileSync(join(bin, "incus"), `#!/bin/sh\nexec node '${stub}' "$@"\n`);
  chmodSync(join(bin, "incus"), 0o755);
});

after(() => {
  rmSync(bin, { recursive: true, force: true });
});

function forge(args: string[], input = "", extraEnv: Record<string, string> = {}, entry = ENTRY) {
  // Never inherit the herdr session of the shell running the tests.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  return spawnSync("node", [entry, ...args], {
    encoding: "utf8",
    input,
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
  });
}

test("no argument prints the usage and exits 0", () => {
  const r = forge([]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: forge <command>/);
});

test("an unknown command exits 1 with Error: on stderr", () => {
  const r = forge(["frobnicate"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: unknown command 'frobnicate'/m);
  assert.equal(r.stdout, "");
});

test("list renders the table on stdout", () => {
  const r = forge(["list"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /alice\/project/);
});

test("completion repos is machine-readable, one per line", () => {
  const r = forge(["completion", "repos"]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.trim().split("\n"), ["alice/project", "acme/widgets"]);
});

test("--force is accepted in any position", () => {
  const first = forge(["stop", "--force", "alice/project"]);
  const last = forge(["stop", "alice/project", "--force"]);
  assert.equal(first.status, 0);
  assert.equal(last.status, 0);
});

test("a missing argument with no TTY prints the usage instead of hanging", () => {
  const r = forge(["stop"], "1\n");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: forge stop/);
});

test("an unknown option fails cleanly rather than crashing", () => {
  const r = forge(["list", "--nope"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: /m);
});

// forge install appelle forge-host image commit --vm et image build --vm par
// SSH (#347) : l'option passe l'analyse de la ligne de commande de l'hôte.
test("image takes --vm, and no other command does", () => {
  const r = forge(["image", "commit", "--vm"]);
  assert.equal(r.status, 0, r.stderr);
  const other = forge(["list", "--vm"]);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /--vm only goes with image/);
});

test("the bash shim runs the TypeScript entry", () => {
  const r = spawnSync(resolve("host/forge-host"), ["list"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /alice\/project/);
});

test("upload-pack refuses a hostile container name and keeps stdout empty", () => {
  const r = forge(["upload-pack", "agent-x;id"]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^Error: container must be/m);
});
