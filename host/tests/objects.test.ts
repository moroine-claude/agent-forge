import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, type ForgeConfig, type Limits } from "../src/services/config/config.ts";
import {
  ACL, BRIDGE, PROFILE, RAW_LXC, desiredAcl, desiredBridge, desiredProfile, desiredProject, desiredProxyAcl,
  desiredProxyProfile, desiredStrictAcl, effectiveEgress, egressNames, proxyInstance, lowLevelAllowed,
  VM_ACL, VM_API_PORT, VM_PROFILE, desiredVmAcl, desiredVmProfile,
} from "../src/services/incus/objects.ts";
import { addressIn, parseAddress, parseCidr, proxyPlan } from "../../shared/src/system/ipv4.ts";

const IDS = { uid: 501, gid: 20 };
const cfg = (limits: Partial<Limits> = {}): ForgeConfig => {
  const c = structuredClone(DEFAULT_CONFIG);
  return { ...c, limits: { ...c.limits, ...limits } };
};

test("the names shared with the host and the other sub-projects", () => {
  assert.equal(BRIDGE, "forgebr0");
  assert.equal(ACL, "forge-egress");
  assert.equal(PROFILE, "agent-forge");
});

test("the default profile, key by key", () => {
  assert.deepEqual(desiredProfile(cfg(), IDS, { lowLevel: true }).config, {
    "environment.HOME": "/home/aiuser",
    "security.privileged": "false",
    "security.nesting": "true",
    "security.syscalls.deny_default": "true",
    "limits.memory": "75%",
    "limits.memory.swap": "false",
    "limits.processes": "10000",
    "raw.idmap": "uid 501 1001\ngid 20 1001",
    "raw.lxc": RAW_LXC,
  });
});

test("limits.cpu appears only when set, always as a string", () => {
  assert.equal(desiredProfile(cfg({ cpu: 4 }), IDS, { lowLevel: true }).config["limits.cpu"], "4");
  assert.equal(desiredProfile(cfg({ cpu: "0-3" }), IDS, { lowLevel: true }).config["limits.cpu"], "0-3");
});

test("the devices: a NIC on the bridge behind the ACL, a root disk from the config", () => {
  const c = { ...cfg({ rootDisk: "80GiB" }), storagePool: "fast" };
  assert.deepEqual(desiredProfile(c, IDS, { lowLevel: true }).devices, {
    eth0: {
      type: "nic", name: "eth0", network: "forgebr0",
      "security.acls": "forge-egress",
      "security.acls.default.egress.action": "allow",
      "security.acls.default.ingress.action": "reject",
    },
    root: { type: "disk", path: "/", pool: "fast", size: "80GiB" },
  });
});

// Un projet restreint sans restricted.containers.lowlevel=allow refuse les
// deux clés de bas niveau du profil : raw.lxc et limits.memory.swap.
test("without the low-level keys, raw.lxc and limits.memory.swap go, nothing else changes", () => {
  const withIt = desiredProfile(cfg(), IDS, { lowLevel: true }).config;
  const without = desiredProfile(cfg(), IDS, { lowLevel: false }).config;
  assert.equal("raw.lxc" in without, false);
  assert.equal("limits.memory.swap" in without, false);
  assert.deepEqual({ ...without, "raw.lxc": RAW_LXC, "limits.memory.swap": "false" }, withIt);
});

test("raw.lxc keeps v1's capability drops", () => {
  for (const line of [
    "lxc.cap.drop = sys_module sys_rawio sys_boot sys_ptrace sys_pacct",
    "lxc.cap.drop = mac_override mac_admin",
    "lxc.cap.drop = bpf perfmon",
  ]) assert.ok(RAW_LXC.split("\n").includes(line), line);
});

test("the bridge: address from the config, NAT on, IPv6 off", () => {
  const c = { ...cfg(), network: { ipv4Address: "10.88.0.1/24" } };
  assert.deepEqual(desiredBridge(c).config, {
    "ipv4.address": "10.88.0.1/24", "ipv4.nat": "true", "ipv6.address": "none", "ipv4.dhcp.ranges": "10.88.0.10-10.88.0.254",
  });
});

test("the ACL: one egress reject rule, no ingress rule", () => {
  const acl = desiredAcl();
  assert.deepEqual(acl.config, {});
  assert.deepEqual(acl.ingress, []);
  assert.deepEqual(acl.egress, [{
    action: "reject", state: "enabled",
    destination: "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10,224.0.0.0/4",
  }]);
});

test("the project's features", () => {
  assert.deepEqual(desiredProject().config, {
    "features.images": "true",
    "features.profiles": "true",
    "features.storage.volumes": "true",
    "features.networks": "false",
  });
});

test("raw.lxc is allowed unless the project is restricted without lowlevel", () => {
  assert.equal(lowLevelAllowed({}), true);
  assert.equal(lowLevelAllowed({ restricted: "false" }), true);
  assert.equal(lowLevelAllowed({ restricted: "true" }), false);
  assert.equal(lowLevelAllowed({ restricted: "true", "restricted.containers.lowlevel": "block" }), false);
  assert.equal(lowLevelAllowed({ restricted: "true", "restricted.containers.lowlevel": "allow" }), true);
});

test("agent-forge uses slot 0 and the spec's ACL names", () =>
  assert.deepEqual(egressNames("agent-forge"), { slot: 0, proxyAcl: "forge-proxy", strictAcl: "forge-egress-strict" }));

// Incus refuses two instances of the same name on one bridge, across projects.
test("the proxy instance is forge-proxy in agent-forge, suffixed with the project elsewhere", () => {
  assert.equal(proxyInstance("agent-forge"), "forge-proxy");
  assert.equal(proxyInstance("forge-selftest"), "forge-proxy-forge-selftest");
});

test("another project gets FORGE_PROXY_SLOT (default 1) and suffixed names", () => {
  const saved = process.env.FORGE_PROXY_SLOT;
  try {
    delete process.env.FORGE_PROXY_SLOT;
    assert.deepEqual(egressNames("forge-selftest"),
      { slot: 1, proxyAcl: "forge-proxy-forge-selftest", strictAcl: "forge-egress-strict-forge-selftest" });
    process.env.FORGE_PROXY_SLOT = "3";
    assert.equal(egressNames("forge-selftest").slot, 3);
    for (const bad of ["0", "8", "x", "1.5"]) {
      process.env.FORGE_PROXY_SLOT = bad;
      assert.throws(() => egressNames("forge-selftest"), /FORGE_PROXY_SLOT/);
    }
  } finally {
    if (saved === undefined) delete process.env.FORGE_PROXY_SLOT; else process.env.FORGE_PROXY_SLOT = saved;
  }
});

const plan = proxyPlan("10.77.0.1/24", 0);
test("the bridge keeps the reserved block out of DHCP", () =>
  assert.equal(desiredBridge(DEFAULT_CONFIG).config["ipv4.dhcp.ranges"], "10.77.0.10-10.77.0.254"));
test("the proxy ACL lets the bridge subnet in on TCP 3128 only", () =>
  assert.deepEqual([desiredProxyAcl(plan).ingress, desiredProxyAcl(plan).egress], [[
    { action: "allow", state: "enabled", protocol: "tcp", source: "10.77.0.0/24", destination_port: "3128" }], []]));
test("the strict ACL allows the proxy and DHCP renewals, nothing else", () =>
  assert.deepEqual([desiredStrictAcl(plan).egress, desiredStrictAcl(plan).ingress], [[
    { action: "allow", state: "enabled", protocol: "tcp", destination: "10.77.0.2", destination_port: "3128" },
    { action: "allow", state: "enabled", protocol: "udp", destination: "10.77.0.1", destination_port: "67" }], []]));
test("no ACL rule names another ACL", () => {
  for (const acl of [desiredProxyAcl(plan), desiredStrictAcl(plan)])
    for (const rule of [...acl.ingress, ...acl.egress])
      for (const k of ["source", "destination"])
        if (rule[k] !== undefined)
          assert.ok(parseAddress(rule[k]) !== null || parseCidr(rule[k]) !== null, `${k}: ${rule[k]}`);
});
test("the proxy profile: small, unnested, both ACLs on eth0, no idmap, no address", () => {
  const p = desiredProxyProfile(DEFAULT_CONFIG, egressNames("agent-forge"), { lowLevel: true });
  assert.equal(p.config["security.nesting"], "false");
  assert.equal(p.config["limits.memory"], "512MiB");
  assert.equal(p.config["limits.processes"], "1000");
  assert.equal(p.config["boot.autostart"], "true");
  assert.equal(p.config["raw.lxc"], RAW_LXC);
  assert.equal(p.config["raw.idmap"], undefined);
  assert.equal(p.devices.eth0["security.acls"], "forge-egress,forge-proxy");
  assert.equal(p.devices.eth0["ipv4.address"], undefined);
  assert.deepEqual(p.devices.root, { type: "disk", path: "/", pool: "default", size: "4GiB" });
});
test("in a restricted project the proxy profile goes without raw.lxc", () => {
  const p = desiredProxyProfile(DEFAULT_CONFIG, egressNames("agent-forge"), { lowLevel: false });
  assert.equal("raw.lxc" in p.config, false);
});
test("effectiveEgress reads the expanded NIC, not a label", () => {
  const n = egressNames("agent-forge");
  assert.equal(effectiveEgress({ eth0: { "security.acls": "forge-egress-strict", "security.acls.default.egress.action": "reject" } }, n), "strict");
  assert.equal(effectiveEgress({ eth0: { "security.acls": "forge-egress" } }, n), "open");
  assert.equal(effectiveEgress({ eth0: { "security.acls": "forge-egress-strict", "security.acls.default.egress.action": "allow" } }, n), "?");
  assert.equal(effectiveEgress({}, n), "?");
});

// L'ACL des exécuteurs en VM (#347, spec 5.4) : une VM où l'agent est root
// n'atteint de l'hôte que le port de l'API, et rien de ce que forge-egress
// refuse par ailleurs. Une règle reject l'emporte sur un allow : le verdict est
// « rejeté » dès qu'un reject couvre le paquet.
type Rule = Record<string, string>;
function ports(spec: string): [number, number][] {
  return spec.split(",").map((p) => {
    const [a, b] = p.split("-").map(Number);
    return [a, b ?? a];
  });
}
function rejected(egress: Rule[], dst: string, protocol: "tcp" | "udp" | "icmp4", port?: number): boolean {
  const address = parseAddress(dst)!;
  return egress.some((r) => {
    if (r.action !== "reject" || r.state !== "enabled") return false;
    if (!r.destination.split(",").some((range) => addressIn(address, range.includes("/") ? range : `${range}/32`))) return false;
    if (r.protocol !== undefined && r.protocol !== protocol) return false;
    if (r.destination_port !== undefined) return port !== undefined && ports(r.destination_port).some(([a, b]) => port >= a && port <= b);
    return true;
  });
}

test("the VM names", () => {
  assert.deepEqual([VM_PROFILE, VM_ACL, VM_API_PORT], ["agent-forge-vm", "forge-egress-vm", 7070]);
});

test("the VM ACL reaches the bridge on TCP 7070 only, and nothing else forge-egress refuses", () => {
  const acl = desiredVmAcl("10.77.0.1");
  assert.deepEqual(acl.ingress, desiredAcl().ingress);
  // The one hole: TCP 7070 on the bridge's address.
  assert.equal(rejected(acl.egress, "10.77.0.1", "tcp", VM_API_PORT), false);
  assert.ok(acl.egress.some((r) => r.action === "allow" && r.destination === "10.77.0.1" && r.protocol === "tcp" && r.destination_port === "7070"));
  // Every other port of the bridge, UDP and ICMP.
  for (const port of [1, 22, 53, 3128, 7069, 7071, 8443, 65535]) assert.ok(rejected(acl.egress, "10.77.0.1", "tcp", port), `tcp ${port}`);
  assert.ok(rejected(acl.egress, "10.77.0.1", "udp", 53));
  assert.ok(rejected(acl.egress, "10.77.0.1", "icmp4"));
  // Every private range forge-egress rejects, but that one address, on any port.
  const others = ["10.0.0.0", "10.77.0.0", "10.77.0.2", "10.77.0.255", "10.76.255.255", "10.255.255.255", "172.16.0.0",
    "172.31.255.255", "192.168.0.1", "192.168.255.255", "169.254.169.254", "100.64.0.1", "100.127.255.255", "224.0.0.1", "239.255.255.255"];
  for (const dst of others) {
    assert.ok(rejected(desiredAcl().egress, dst, "tcp", VM_API_PORT), `forge-egress ${dst}`);
    assert.ok(rejected(acl.egress, dst, "tcp", VM_API_PORT), `${dst}:7070`);
    assert.ok(rejected(acl.egress, dst, "udp", 53), `${dst} udp`);
  }
  // The internet stays open, as with forge-egress.
  assert.equal(rejected(acl.egress, "140.82.112.3", "tcp", 443), false);
});

test("the VM ACL follows the bridge's address", () => {
  const acl = desiredVmAcl("192.168.50.1");
  assert.equal(rejected(acl.egress, "192.168.50.1", "tcp", VM_API_PORT), false);
  assert.ok(rejected(acl.egress, "10.77.0.1", "tcp", VM_API_PORT));
  assert.ok(rejected(acl.egress, "192.168.50.2", "tcp", VM_API_PORT));
});

test("the VM profile: address filtering on its NIC, behind the VM ACL, and none of the container-only keys", () => {
  const p = desiredVmProfile({ ...cfg({ cpu: 4, rootDisk: "80GiB" }), storagePool: "fast" }, IDS);
  assert.deepEqual(p.config, {
    "environment.HOME": "/home/aiuser",
    "limits.memory": "75%",
    "limits.cpu": "4",
    "raw.idmap": "uid 501 1001\ngid 20 1001",
  });
  for (const key of ["security.nesting", "security.syscalls.deny_default", "raw.lxc", "limits.memory.swap"]) assert.equal(key in p.config, false, key);
  assert.deepEqual(p.devices, {
    eth0: {
      type: "nic", network: "forgebr0",
      "security.acls": "forge-egress-vm",
      "security.acls.default.egress.action": "allow",
      "security.acls.default.ingress.action": "reject",
      "security.mac_filtering": "true",
      "security.ipv4_filtering": "true",
      "security.ipv6_filtering": "true",
    },
    root: { type: "disk", path: "/", pool: "fast", size: "80GiB" },
  });
});
