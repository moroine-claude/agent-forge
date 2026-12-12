import { test } from "node:test";
import assert from "node:assert/strict";
import { ForgeError } from "../../shared/src/system/context.ts";
import { CONTROL, EXECUTOR_MIN, EXECUTOR_OFFERED, GIB, LAPTOP_KEEPS, VM_SYSTEM, checkControl, lineFor, sizeLines } from "../src/services/install/sizing.ts";

const RESERVE = 640 * 2 ** 20;
const local = (gib: number, cpus = 10) => ({ memoryBytes: gib * GIB, cpus, local: true });
const remote = (gib: number, cpus = 4) => ({ memoryBytes: gib * GIB, cpus, local: false });

test("the constants hold the spec's starting values", () => {
  assert.equal(EXECUTOR_OFFERED, 4 * GIB);
  assert.equal(EXECUTOR_MIN, 2 * GIB);
  assert.equal(CONTROL, 2 * GIB);
  assert.equal(LAPTOP_KEEPS, 6 * GIB);
});

test("a local machine of 32 GiB: one executor first, then one between, then the largest, all fitting", () => {
  const lines = sizeLines(local(32), VM_SYSTEM);
  assert.equal(lines[0].executors, 1);
  assert.equal(lines[0].executorBytes, 4 * GIB);
  assert.equal(lines[0].controlBytes, CONTROL);
  assert.ok(lines.length >= 2 && lines.length <= 3);
  const largest = lines.at(-1)!.executors;
  assert.ok(largest > 1);
  for (const l of lines) {
    assert.ok(l.vmBytes! <= 32 * GIB - LAPTOP_KEEPS, JSON.stringify(l));
    assert.ok(l.vmBytes! >= VM_SYSTEM + CONTROL + l.executors * l.executorBytes);
    assert.ok(l.vmCpus! >= 1 && l.vmCpus! <= 10);
  }
  // One more executor would not fit in what the machine gives.
  assert.ok(VM_SYSTEM + CONTROL + (largest + 1) * EXECUTOR_OFFERED > 32 * GIB - LAPTOP_KEEPS);
  if (lines.length === 3) assert.ok(lines[1].executors > 1 && lines[1].executors < largest);
});

test("a remote host of 8 GiB gives one executor at the offered size, no VM", () => {
  const lines = sizeLines(remote(8), RESERVE);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].executors, 1);
  assert.equal(lines[0].executorBytes, 4 * GIB);
  assert.equal(lines[0].vmBytes, null);
  assert.equal(lines[0].vmCpus, null);
});

test("a local machine of 6 GiB gives no line", () => {
  assert.deepEqual(sizeLines(local(6), VM_SYSTEM), []);
});

test("a host that holds one executor only below the offered size gets one line at what fits", () => {
  const lines = sizeLines(remote(6), RESERVE);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].executorBytes >= EXECUTOR_MIN && lines[0].executorBytes < EXECUTOR_OFFERED);
  assert.ok(RESERVE + CONTROL + lines[0].executorBytes <= 6 * GIB);
});

test("lineFor refuses an executor under the minimum, accepts the minimum", () => {
  assert.throws(() => lineFor(remote(16), RESERVE, 1 * GIB, 2), (e: Error) => e instanceof ForgeError && /an executor needs at least 2 GiB/.test(e.message));
  const l = lineFor(remote(16), RESERVE, 2 * GIB, 2);
  assert.equal(l.executors, 2);
  assert.equal(l.executorBytes, 2 * GIB);
});

test("lineFor refuses what the machine cannot hold, with the figures", () => {
  assert.throws(() => lineFor(remote(8), RESERVE, 4 * GIB, 3), (e: Error) => e instanceof ForgeError && /3 executors of 4 GiB/.test(e.message) && /8 GiB/.test(e.message));
});

test("lineFor refuses a size that is not a number", () => {
  assert.throws(() => lineFor(remote(16), RESERVE, Number("lots") * GIB, 1), /an executor needs at least 2 GiB/);
});

// #235 : le menu des tailles en ordre croissant.
test("the size lines go up: one executor, the one between, the largest", () => {
  const lines = sizeLines(remote(64), RESERVE);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => l.executors), [...lines.map((l) => l.executors)].sort((a, b) => a - b));
});

// #333: the control container's size, beside the executors as they are; the executors are sized beside it.
test("the control's size fits beside the executors or is refused, and the executors' room follows it", () => {
  // 16 GiB, 640 MiB for the system: two executors of 4 GiB leave 7.4 GiB, so a control of 7 GiB fits, 8 does not.
  assert.equal(checkControl(remote(16), RESERVE, 7 * GIB, 2, 4 * GIB), 7 * GIB);
  assert.throws(() => checkControl(remote(16), RESERVE, 8 * GIB, 2, 4 * GIB), (e) => e instanceof ForgeError && /does not fit/.test(e.message));
  assert.throws(() => checkControl(remote(16), RESERVE, GIB, 2, 4 * GIB), (e) => e instanceof ForgeError && /at least/.test(e.message));
  // Executors at the profile's limit are not counted.
  assert.equal(checkControl(remote(16), RESERVE, 12 * GIB, 2, null), 12 * GIB);
  // Even then, the control alone fits in the machine: never more than it has, never Infinity.
  for (const bytes of [16 * GIB, Infinity]) {
    assert.throws(() => checkControl(remote(16), RESERVE, bytes, 2, null), (e) => e instanceof ForgeError && /fit in the machine/.test(e.message));
  }
  // A larger control leaves less room: 16 GiB with a control of 8 GiB holds one executor of 4 GiB, not two.
  assert.deepEqual(sizeLines({ ...remote(16), controlBytes: 8 * GIB }, RESERVE).map((l) => [l.executors, l.controlBytes]), [[1, 8 * GIB]]);
});
