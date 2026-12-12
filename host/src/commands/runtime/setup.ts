// forge setup (spec "forge setup"): converges everything forge owns inside
// Incus. Idempotent: run it once per host, and again after changing the
// config. Every mode runs it (a VM provisioned by Ansible, remote or Lima); a
// bare-metal run outside Ansible warns that no VM protects this machine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { Context } from "../../../../shared/src/system/context.ts";
import { loadConfig } from "../../services/config/config.ts";
import { converge, ensureProject, type Outcome } from "../../services/incus/converge.ts";
import { loadAllowlist } from "../../services/egress/allowlist.ts";
import { ForgeError } from "../../../../shared/src/system/context.ts";
import {
  checkHost, checkIpForward, checkStoragePool, detectVirt, exposedHostAddresses, gateOverrideWarning,
  runsOnBareMetalOutsideAnsible, strictGateOverridden, strictModeSupported, type ProcPaths,
} from "../../services/incus/host-contract.ts";
import { forgeProject, listInstances, serverInfo, vmSupport } from "../../services/incus/incus.ts";
import { parseCidr, formatAddress, proxyPlan } from "../../../../shared/src/system/ipv4.ts";
import {
  ACL, BRIDGE, PROFILE, PROXY_PROFILE, desiredAcl, desiredBridge, desiredProfile, desiredProject,
  desiredProxyAcl, desiredProxyProfile, desiredStrictAcl, effectiveEgress, egressNames, proxyInstance, lowLevelAllowed,
  VM_ACL, VM_PROFILE, desiredVmAcl, desiredVmProfile,
} from "../../services/incus/objects.ts";
import { allowlistPath, configPath, herdrConfigPath, repoRoot } from "../../services/config/paths.ts";
import { convergeProxy } from "../../services/egress/proxy.ts";

export type SetupOptions = {
  proc?: ProcPaths;
  ids?: { uid: number; gid: number };
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  // Retry budget for the proxy's first apt-get update (tests set aptDelayMs: 0),
  // and the pause between probes of squid's port after a reload.
  aptAttempts?: number;
  aptDelayMs?: number;
  waitDelayMs?: number;
  virt?: () => string | null;
  releaseRoot?: string;
  // The device vmSupport looks for (tests point it at a file of their own).
  kvm?: string;
};

export async function cmdSetup(ctx: Context, opts: SetupOptions = {}): Promise<number> {
  const ids = opts.ids ?? { uid: process.getuid!(), gid: process.getgid!() };
  const project = forgeProject();
  const report = (kind: string, name: string, outcome: Outcome) => ctx.out(`${kind} ${name}: ${outcome}`);

  // 0. No VM between the containers and this machine (spec sub-project 5,
  // "forge setup on bare metal"): only the Lima VM is documented locally. Said
  // first, before the host contract asks for changes that weaken the machine.
  if (runsOnBareMetalOutsideAnsible(opts.releaseRoot ?? repoRoot(), (opts.virt ?? detectVirt)())) {
    ctx.err("WARNING: forge runs directly on this machine, not in a VM: an agent that escapes its container " +
      "lands here, with this machine's keys and sessions. The supported local mode is a Lima VM (see docs/install.md).");
  }

  // 1-2. The host contract, then the config. The pool comes from the config,
  // so it is checked right after it; IPv4 forwarding comes last (step 4).
  await checkHost(ctx, { proc: opts.proc, uid: ids.uid });
  const file = configPath();
  const config = loadConfig(file);
  await checkStoragePool(ctx, config.storagePool, file);

  // 3. The objects, in order: the profile uses the bridge and the ACL.
  const projectState = await ensureProject(ctx, project, desiredProject());
  report("project", project, projectState.outcome);

  const bridge = await converge(ctx, "network", BRIDGE, desiredBridge(config));
  report("network", BRIDGE, bridge.outcome);
  if (bridge.outcome === "updated" && bridge.previous?.config?.["ipv4.address"] !== config.network.ipv4Address) {
    const running = (await listInstances(ctx)).filter((i) => i.status === "Running").map((i) => i.name);
    if (running.length > 0) {
      ctx.err(`WARNING: ${BRIDGE}'s address changed while ${running.join(", ")} run on it: ` +
        "they have no network until restarted (forge stop, then forge team converge).");
    }
  }

  report("network acl", ACL, (await converge(ctx, "network acl", ACL, desiredAcl())).outcome);

  const lowLevel = lowLevelAllowed(projectState.config);
  if (!lowLevel) {
    ctx.err(`NOTICE: project ${project} is restricted without restricted.containers.lowlevel=allow, so the ` +
      "profile goes without raw.lxc and v1's capability drops are lost there (defense in depth only: the " +
      "agent's user holds no capabilities), and without limits.memory.swap=false: a container may swap at its " +
      "memory limit, which prolongs the slowdown before the memory watchdog acts.");
  }
  report("profile", PROFILE, (await converge(ctx, "profile", PROFILE, desiredProfile(config, ids, { lowLevel }))).outcome);

  // 3b. VM executors (#347): their ACL and profile, only on a host that can
  // start a VM. Elsewhere they are neither created nor touched.
  if ((await vmSupport(ctx, { kvm: opts.kvm })).ok) {
    const bridgeAddress = formatAddress(parseCidr(config.network.ipv4Address)!.address);
    report("network acl", VM_ACL, (await converge(ctx, "network acl", VM_ACL, desiredVmAcl(bridgeAddress))).outcome);
    report("profile", VM_PROFILE, (await converge(ctx, "profile", VM_PROFILE, desiredVmProfile(config, ids))).outcome);
  }

  // 4. IPv4 forwarding, now that the bridge exists.
  checkIpForward(opts.proc);

  // 4b. Strict mode: the two ACLs, the proxy profile, the allowlist and the
  // proxy itself. Older Incus releases can leave a NIC unfiltered when a filter
  // update fails, so they get the open mode only.
  const server = await serverInfo(ctx);
  const version = server.ok ? server.info.environment?.server_version ?? "unknown" : "unknown";
  const lifted = !strictModeSupported(version) && strictGateOverridden();
  if (lifted) ctx.err(gateOverrideWarning(version));
  if (!strictModeSupported(version) && !lifted) {
    // Said with its effect and the way out: a host provisioned before Zabbly
    // published 7.0.2 in lts-7.0 (October 2026) and not updated since.
    ctx.err(`NOTICE: Incus ${version} is too old for strict mode, which needs 7.0.2 or later on the 7.0 LTS line ` +
      "(or 7.5.0 or later). Nothing to fix now: containers get the default open egress (private ranges stay " +
      "blocked), forge-proxy is not created and a strict role (or `forge egress … strict`) is refused. To update Incus, re-run " +
      "the host playbook (host/ansible/site.yml) from your machine, then `forge setup`.");
  } else {
    const names = egressNames(project);
    const plan = proxyPlan(config.network.ipv4Address, names.slot);
    report("network acl", names.proxyAcl, (await converge(ctx, "network acl", names.proxyAcl, desiredProxyAcl(plan))).outcome);
    report("network acl", names.strictAcl, (await converge(ctx, "network acl", names.strictAcl, desiredStrictAcl(plan))).outcome);
    const proxyProfile = desiredProxyProfile(config, names, { lowLevel });
    report("profile", PROXY_PROFILE, (await converge(ctx, "profile", PROXY_PROFILE, proxyProfile)).outcome);

    // The allowlist is validated before anything touches the proxy.
    const { entries, created } = loadAllowlist(allowlistPath());
    if (created) ctx.out(`allowlist: created (default list, ${entries.length} entries)`);
    else if (entries.length === 0) ctx.out("allowlist: empty (strict containers reach nothing)");
    else ctx.out(`allowlist: ${entries.length} entries`);

    // Another container sitting on the proxy's fixed address would shadow it.
    const instances = await listInstances(ctx);
    const holder = instances.find((i) => i.name !== proxyInstance() && i.ipv4.includes(plan.proxyAddress));
    if (holder) {
      throw new ForgeError(`${holder.name} holds ${plan.proxyAddress}, the address reserved for ${proxyInstance()}. ` +
        `Stop it, then restart it (forge stop, forge team converge) so it takes a DHCP address, and run forge setup again.`);
    }

    const nic = { ...proxyProfile.devices.eth0, "ipv4.address": plan.proxyAddress };
    const proxy = await convergeProxy(ctx, { plan, entries, nic },
      { aptAttempts: opts.aptAttempts, aptDelayMs: opts.aptDelayMs, waitDelayMs: opts.waitDelayMs });
    report("instance", proxyInstance(), proxy.outcome);

    if (proxy.previousAddress !== null) {
      const strict = instances
        .filter((i) => i.name !== proxyInstance() && effectiveEgress(i.expandedDevices, names) === "strict")
        .map((i) => i.name);
      if (strict.length > 0) {
        ctx.err(`NOTICE: ${proxyInstance()} moved from ${proxy.previousAddress} to ${plan.proxyAddress}: ` +
          `${strict.join(", ")} still point at the old address and pick up the new one at their next start ` +
          "(forge stop, then forge team converge).");
      }
    }
  }

  // 5. Host addresses the ACL does not cover (spike, point 5).
  for (const address of exposedHostAddresses((opts.interfaces ?? networkInterfaces)(), config.network.ipv4Address)) {
    ctx.err(`WARNING: host address ${address} is outside the ranges ${ACL} rejects: containers can reach host ` +
      `services listening on it, unless a host firewall drops traffic from ${BRIDGE}.`);
  }

  removeHerdrBindings(ctx);
  return 0;
}

// forge no longer binds keys in herdr (teams replaced the herdr tabs, DX 5 part 1c):
// a host set up before still holds the block `forge setup` wrote, between these
// markers. Removed once, then nothing to do. This can go after a release.
function removeHerdrBindings(ctx: Context): void {
  const path = herdrConfigPath();
  try {
    if (!existsSync(path)) return;
    const text = readFileSync(path, "utf8");
    const block = /^# >>> agent-forge >>>[ \t]*\r?\n[\s\S]*?^# <<< agent-forge <<<[ \t]*(?:\r?\n|$)/m.exec(text);
    if (!block) return;
    writeFileSync(path, text.slice(0, block.index).replace(/\n+$/, "\n") + text.slice(block.index + block[0].length));
    ctx.out(`Removed forge's old key bindings from ${path}.`);
  } catch (e) {
    ctx.err(`WARNING: could not remove forge's old key bindings from ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
