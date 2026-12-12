// forge image build | commit (spec "Image → forge image build"). forge drives the
// lifecycle (launch, publish, stamp); host/ansible/image.yml only configures the
// one instance it is given. Ansible's output streams live, as v1's
// v1's image script did.
import { join } from "node:path";
import type { Context } from "../../../../shared/src/system/context.ts";
import { ForgeError, mustSucceed } from "../../../../shared/src/system/context.ts";
import { loadConfig } from "../../services/config/config.ts";
import { buildCommit, imageOf, type InstanceKind } from "../../services/incus/containers.ts";
import { checkHost, checkIpForward, checkStoragePool, type ProcPaths } from "../../services/incus/host-contract.ts";
import {
  deleteInstance, forgeProject, imageExists, imageFingerprint, incus, instanceExists, listObjects, vmSupport, waitReady,
} from "../../services/incus/incus.ts";
import { PROFILE, VM_PROFILE } from "../../services/incus/objects.ts";
import { configPath, repoRoot } from "../../services/config/paths.ts";
import { imageCommit } from "./image-commit.ts";

// Not "agent-…": `forge list` never shows it.
// Appended to every failure after the launch: the instance stays for debugging.
const keptHint = (project: string, image: string): string =>
  `${BUILD_INSTANCE} is left for debugging (incus --project ${project} exec ${BUILD_INSTANCE} -- bash); ` +
  `the next build removes it. ${image} is unchanged.`;

export const BUILD_INSTANCE = "forge-image-build";
// No cloud-init: with it, every instance would recreate the ubuntu account and
// its passwordless sudo (spec "Decisions").
export const SOURCE_IMAGE = "images:ubuntu/26.04";
const USAGE = "Usage: forge image build [--vm] | commit [--vm]";
// A VM's agent answers `exec` only once the VM has booted: 16 to 40 s on a
// cloud VM, minutes one level of nesting deeper (#347, spike).
const VM_READY_ATTEMPTS = 300;

// `kvm`: the device vmSupport looks for (tests point it at a file of their own).
export type ImageOptions = { proc?: ProcPaths; root?: string; kvm?: string };

export async function cmdImage(
  ctx: Context, sub: string | undefined, extra?: string, opts: ImageOptions = {},
): Promise<number> {
  if ((sub !== "build" && sub !== "commit") || (extra !== undefined && extra !== "--vm")) throw new ForgeError(USAGE);
  const kind: InstanceKind = extra === "--vm" ? "vm" : "container";
  if (sub === "commit") return imageCommit(ctx, kind);
  const image = imageOf(kind);
  const profile = kind === "vm" ? VM_PROFILE : PROFILE;
  const root = opts.root ?? repoRoot();
  const project = forgeProject();

  // 0. The VM image needs a host that can start a VM: refused before anything.
  if (kind === "vm") {
    const support = await vmSupport(ctx, { kvm: opts.kvm });
    if (!support.ok) throw new ForgeError(`cannot build ${image}: ${support.reason}`);
  }

  // 1. Preconditions, and the commit (step 7), before anything is created.
  await checkHost(ctx, { proc: opts.proc });
  const file = configPath();
  await checkStoragePool(ctx, loadConfig(file).storagePool, file);
  checkIpForward(opts.proc);
  const hasProject = (await listObjects(ctx, "project")).some((p) => p.name === project);
  if (!hasProject || !(await listObjects(ctx, "profile")).some((p) => p.name === profile)) {
    throw new ForgeError(`profile ${profile} not found in Incus project ${project}. Run 'forge setup' first.`);
  }
  if ((await ctx.exec(["ansible-playbook", "--version"])).code !== 0) {
    throw new ForgeError(
      "ansible-playbook not found. On an agent-forge VM the host playbook installs it; " +
      "in local Linux mode, install your distribution's ansible package.");
  }
  if ((await ctx.exec(["ansible-doc", "-t", "connection", "community.general.incus"])).code !== 0) {
    throw new ForgeError(
      "Ansible's community.general.incus connection plugin is missing. Ubuntu's ansible package ships it; " +
      "with ansible-core alone, run: ansible-galaxy collection install community.general");
  }
  const commit = await buildCommit(ctx, root);

  // 2. A leftover from a failed build: kept for debugging, removed now.
  if (await instanceExists(ctx, BUILD_INSTANCE)) {
    ctx.out(`Removing ${BUILD_INSTANCE}, left by a failed build...`);
    await mustSucceed(`delete ${BUILD_INSTANCE}`, deleteInstance(ctx, BUILD_INSTANCE));
  }

  // 3-4. The profile brings nesting (rootless Docker starts its daemon during
  // the build), the network and the ACL. A VM gets its own profile, and root's
  // HOME: the profile's /home/aiuser does not exist yet in a VM, where the
  // build's first commands fail without it (spike #347).
  ctx.out(`Launching ${BUILD_INSTANCE} from ${SOURCE_IMAGE}${kind === "vm" ? " as a VM" : ""}...`);
  const launch = kind === "vm"
    ? incus("launch", SOURCE_IMAGE, BUILD_INSTANCE, "--vm", "--profile", profile, "-c", "environment.HOME=/root")
    : incus("launch", SOURCE_IMAGE, BUILD_INSTANCE, "--profile", profile);
  await mustSucceed(`launch ${BUILD_INSTANCE}`, ctx.exec(launch));
  try {
    await waitReady(ctx, BUILD_INSTANCE, kind === "vm" ? { attempts: VM_READY_ATTEMPTS } : {});
  } catch (e) {
    if (!(e instanceof ForgeError)) throw e;
    throw new ForgeError(`${e.message} ${keptHint(project, image)}`);
  }

  // 5. Configure. Nothing is written in the repo directory, which is
  // read-only on an Ansible host.
  const code = await ctx.attach(ansibleArgv(project, root, kind));
  if (code !== 0) {
    throw new ForgeError(
      `ansible-playbook failed (exit code ${code}). ${keptHint(project, image)}`);
  }

  // 6. Publish. On Incus 7.0, publish --reuse already removes the image that
  // held the alias; the probe below covers an Incus that keeps it. Either way
  // the previous image goes only once the new one carries the alias and the
  // stamp, so an agent-base exists at every moment.
  // The publish lasts minutes: attached, not captured, Incus shows on a
  // terminal the packed size and the throughput, where exec would leave the
  // screen silent after the PLAY RECAP.
  const previous = await imageFingerprint(ctx, image);
  ctx.out(`Publishing ${image}: Incus stops ${BUILD_INSTANCE}, then packs and compresses ` +
    "its filesystem (several minutes)...");
  await mustSucceed(`stop ${BUILD_INSTANCE}`, ctx.exec(incus("stop", BUILD_INSTANCE)));
  const published = await ctx.attach(incus("publish", BUILD_INSTANCE, "--alias", image, "--reuse"));
  if (published !== 0) {
    throw new ForgeError(`publish ${image} failed (exit code ${published}). ${keptHint(project, image)}`);
  }
  await mustSucceed(`stamp ${image}`,
    ctx.exec(incus("image", "set-property", image, "user.forge.commit", commit)));
  const current = await imageFingerprint(ctx, image);
  if (previous && previous !== current && (await imageExists(ctx, previous))) {
    await mustSucceed(`delete the previous ${image}`, ctx.exec(incus("image", "delete", previous)));
  }
  await mustSucceed(`delete ${BUILD_INSTANCE}`, deleteInstance(ctx, BUILD_INSTANCE));
  ctx.out(`Image ${image} published (build ${commit}).`);
  return 0;
}

export function ansibleArgv(project: string, root: string, kind: InstanceKind = "container"): string[] {
  return [
    "ansible-playbook",
    "-i", `${BUILD_INSTANCE},`,
    "-e", "ansible_connection=community.general.incus",
    "-e", `ansible_incus_project=${project}`,
    "-e", "ansible_pipelining=true",
    ...(kind === "vm" ? ["-e", "forge_image_vm=true"] : []),
    join(root, "host", "ansible", "image.yml"),
  ];
}

