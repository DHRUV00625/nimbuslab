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

/**
 * Plans cluster consolidation:
 * Moves Running VMs off the least-used hosts onto other active hosts ONLY when
 * ALL Running VMs on that source host fit elsewhere. Empty hosts are marked OFF.
 */
function planConsolidation(hosts, runningVms) {
  const states = computeHostStates(hosts, runningVms).map((h) => ({
    ...h,
    vms: runningVms.filter((vm) => vm.hostId === h._id && vm.status === 'Running'),
    markedOff: false,
  }));

  // Sort non-empty hosts from least used RAM (then vCPU) to most used
  const candidates = states
    .filter((h) => h.vms.length > 0)
    .sort((a, b) => {
      if (a.usedRamGb !== b.usedRamGb) return a.usedRamGb - b.usedRamGb;
      if (a.usedVcpu !== b.usedVcpu) return a.usedVcpu - b.usedVcpu;
      return b.number - a.number;
    });

  const migrations = [];

  for (const src of candidates) {
    if (src.vms.length === 0) continue;

    // Try placing all VMs from src onto other non-off hosts (best-fit)
    const activeTargets = states.filter(
      (h) => h._id !== src._id && !h.markedOff && h.vms.length > 0
    );

    const tentativeMoves = [];
    let allFit = true;

    for (const vm of src.vms) {
      const { host: target } = selectHost(
        activeTargets,
        { vcpu: vm.vcpu, ram: vm.ram },
        'bestfit'
      );

      if (!target) {
        allFit = false;
        break;
      }

      // Apply tentatively so subsequent VMs from src see updated free capacity
      target.usedVcpu += vm.vcpu;
      target.freeVcpu -= vm.vcpu;
      target.usedRamGb += vm.ram;
      target.freeRamGb -= vm.ram;
      tentativeMoves.push({ vm, fromHost: src._id, toHost: target._id, target });
    }

    if (allFit) {
      for (const move of tentativeMoves) {
        move.target.vms.push({ ...move.vm, hostId: move.toHost });
        migrations.push({
          vmId: String(move.vm._id),
          vmName: move.vm.name,
          tenantId: move.vm.tenantId,
          vcpu: move.vm.vcpu,
          ram: move.vm.ram,
          fromHost: move.fromHost,
          toHost: move.toHost,
        });
      }
      src.vms = [];
      src.usedVcpu = 0;
      src.freeVcpu = src.vcpuCapacity;
      src.usedRamGb = 0;
      src.freeRamGb = src.ramCapacityGb;
      src.markedOff = true;
    } else {
      // Roll back tentative capacity changes on targets
      for (const move of tentativeMoves) {
        move.target.usedVcpu -= move.vm.vcpu;
        move.target.freeVcpu += move.vm.vcpu;
        move.target.usedRamGb -= move.vm.ram;
        move.target.freeRamGb += move.vm.ram;
      }
    }
  }

  const poweredOffHosts = states
    .filter((h) => h.vms.length === 0)
    .map((h) => h._id);
  const activeHosts = states
    .filter((h) => h.vms.length > 0)
    .map((h) => h._id);

  return {
    migrations,
    poweredOffHosts,
    activeHosts,
  };
}

module.exports = {
  computeHostStates,
  selectHost,
  planRestart,
  validateMigration,
  planConsolidation,
};
