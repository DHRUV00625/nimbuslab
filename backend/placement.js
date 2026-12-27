const { DEFAULT_PLACEMENT_POLICY } = require('./config');

/**
 * Computes live used and free resources for each host from Running VMs only.
 * Stopped and Terminated VMs consume 0 vCPU and 0 RAM.
 */
function computeHostStates(hosts, vms) {
  const usageByHost = new Map();

  for (const vm of vms) {
    if (vm.status !== 'Running') continue;
    const current = usageByHost.get(vm.hostId) || { usedVcpu: 0, usedRamGb: 0 };
    current.usedVcpu += vm.vcpu;
    current.usedRamGb += vm.ram;
    usageByHost.set(vm.hostId, current);
  }

  return [...hosts]
    .sort((a, b) => a.number - b.number)
    .map((host) => {
      const usage = usageByHost.get(host._id) || { usedVcpu: 0, usedRamGb: 0 };
      return {
        ...host,
        usedVcpu: usage.usedVcpu,
        freeVcpu: host.vcpuCapacity - usage.usedVcpu,
        usedRamGb: usage.usedRamGb,
        freeRamGb: host.ramCapacityGb - usage.usedRamGb,
      };
    });
}

/**
 * Picks a host for { vcpu, ram } according to policy ('bestfit' or 'firstfit').
 * Returns { host, reason } where reason is an exact rejection message if none fit.
 */
function selectHost(hostStates, request, policy = DEFAULT_PLACEMENT_POLICY) {
  const { vcpu, ram } = request;

  const fitting = hostStates.filter(
    (h) => h.freeVcpu >= vcpu && h.freeRamGb >= ram
  );

  if (fitting.length === 0) {
    const anyHasRam = hostStates.some((h) => h.freeRamGb >= ram);
    const anyHasVcpu = hostStates.some((h) => h.freeVcpu >= vcpu);

    if (!anyHasRam) {
      return { host: null, reason: `no host has ${ram} GB free RAM` };
    }
    if (!anyHasVcpu) {
      return { host: null, reason: `no host has ${vcpu} free vCPU` };
    }
    return { host: null, reason: 'no single host has both' };
  }

  if (policy === 'firstfit') {
    const sorted = [...fitting].sort((a, b) => a.number - b.number);
    return { host: sorted[0], reason: null };
  }

  // Best-Fit: least free RAM left after placing, tie-broken by least free vCPU left, then lowest host number
  const sorted = [...fitting].sort((a, b) => {
    const ramDiff = (a.freeRamGb - ram) - (b.freeRamGb - ram);
    if (ramDiff !== 0) return ramDiff;
    const vcpuDiff = (a.freeVcpu - vcpu) - (b.freeVcpu - vcpu);
    if (vcpuDiff !== 0) return vcpuDiff;
    return a.number - b.number;
  });

  return { host: sorted[0], reason: null };
}

/**
 * Plans restarting a Stopped VM:
 * 1. Use its current hostId if it has enough free vCPU and RAM.
 * 2. Otherwise, auto-migrate to a fitting host using the active policy.
 * 3. Otherwise, reject with the exact placement reason.
 */
function planRestart(hostStates, vm, policy = DEFAULT_PLACEMENT_POLICY) {
  const ownHost = hostStates.find((h) => h._id === vm.hostId);
  if (ownHost && ownHost.freeVcpu >= vm.vcpu && ownHost.freeRamGb >= vm.ram) {
    return { host: ownHost, migrated: false, reason: null };
  }

  const { host, reason } = selectHost(
    hostStates,
    { vcpu: vm.vcpu, ram: vm.ram },
    policy
  );

  if (!host) {
    return { host: null, migrated: false, reason };
  }

  return { host, migrated: host._id !== vm.hostId, reason: null };
}

/**
 * Validates a live migration of a Running VM to targetHostId.
 */
function validateMigration(hostStates, vm, targetHostId) {
  if (vm.status !== 'Running') {
    return { ok: false, reason: 'only Running VMs can be migrated' };
  }

  const target = hostStates.find((h) => h._id === targetHostId);
  if (!target) {
    return { ok: false, reason: 'target host not found' };
  }

  if (target._id === vm.hostId) {
    return { ok: false, reason: 'VM is already on target host' };
  }

  if (target.freeRamGb < vm.ram) {
    return {
      ok: false,
      reason: `target host ${target._id} does not have ${vm.ram} GB free RAM`,
    };
  }

  if (target.freeVcpu < vm.vcpu) {
    return {
      ok: false,
      reason: `target host ${target._id} does not have ${vm.vcpu} free vCPU`,
    };
  }

  return { ok: true, targetHost: target, reason: null };
}

module.exports = {
  computeHostStates,
  selectHost,
  planRestart,
  validateMigration,
};
