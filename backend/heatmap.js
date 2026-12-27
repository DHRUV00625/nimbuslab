/**
 * Calculates per-host CPU and RAM utilisation over the last N hours (default 6)
 * strictly by replaying the lifecycle event log.
 */

function round1(val) {
  return Math.round((val + Number.EPSILON) * 10) / 10;
}

function buildHostUtilizationHeatmap(hosts, events, options = {}) {
  const hours = options.hours || 6;
  const now = options.now ? new Date(options.now) : new Date();
  const nowMs = now.getTime();
  const bucketMs = 60 * 60 * 1000;
  const windowStartMs = nowMs - hours * bucketMs;

  const sortedHosts = [...hosts].sort((a, b) => a.number - b.number);
  const sortedEvents = [...events].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  // Build N hourly buckets
  const buckets = [];
  for (let i = 0; i < hours; i += 1) {
    const start = windowStartMs + i * bucketMs;
    const end = start + bucketMs;
    buckets.push({
      index: i,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      label: new Date(start).toISOString().slice(11, 16) + 'Z',
    });
  }

  // Track current running VMs state as we replay events chronologically
  const runningVms = new Map(); // vmId -> { hostId, vcpu, ram }
  let eventIdx = 0;

  function applyEvent(ev) {
    if (ev.action === 'CREATE' || ev.action === 'START') {
      runningVms.set(ev.vmId, {
        hostId: ev.toHost,
        vcpu: ev.vcpu,
        ram: ev.ram,
      });
    } else if (ev.action === 'MIGRATE') {
      const existing = runningVms.get(ev.vmId);
      if (existing) {
        existing.hostId = ev.toHost;
      } else {
        runningVms.set(ev.vmId, {
          hostId: ev.toHost,
          vcpu: ev.vcpu,
          ram: ev.ram,
        });
      }
    } else if (ev.action === 'STOP' || ev.action === 'TERMINATE') {
      runningVms.delete(ev.vmId);
    }
  }

  // Replay all events before the 6-hour window
  while (
    eventIdx < sortedEvents.length &&
    new Date(sortedEvents[eventIdx].timestamp).getTime() <= windowStartMs
  ) {
    applyEvent(sortedEvents[eventIdx]);
    eventIdx += 1;
  }

  const hostRows = sortedHosts.map((h) => ({
    hostId: h._id,
    hostName: h.name,
    vcpuCapacity: h.vcpuCapacity,
    ramCapacityGb: h.ramCapacityGb,
    cells: [],
  }));

  const rowByHostId = new Map(hostRows.map((r) => [r.hostId, r]));

  function snapshotUsageByHost() {
    const usage = new Map();
    for (const vm of runningVms.values()) {
      const cur = usage.get(vm.hostId) || { vcpu: 0, ram: 0 };
      cur.vcpu += vm.vcpu;
      cur.ram += vm.ram;
      usage.set(vm.hostId, cur);
    }
    return usage;
  }

  // For each hourly bucket, integrate time-weighted usage across events inside the bucket
  for (let i = 0; i < hours; i += 1) {
    const bStart = windowStartMs + i * bucketMs;
    const bEnd = bStart + bucketMs;

    const totalsByHost = new Map(
      sortedHosts.map((h) => [h._id, { vcpuMs: 0, ramMs: 0 }])
    );

    let cursor = bStart;
    while (
      eventIdx < sortedEvents.length &&
      new Date(sortedEvents[eventIdx].timestamp).getTime() <= bEnd
    ) {
      const ev = sortedEvents[eventIdx];
      const evTime = Math.max(bStart, new Date(ev.timestamp).getTime());
      const dt = evTime - cursor;

      if (dt > 0) {
        const usage = snapshotUsageByHost();
        for (const [hid, u] of usage.entries()) {
          const acc = totalsByHost.get(hid);
          if (acc) {
            acc.vcpuMs += u.vcpu * dt;
            acc.ramMs += u.ram * dt;
          }
        }
      }

      applyEvent(ev);
      cursor = evTime;
      eventIdx += 1;
    }

    const tailDt = bEnd - cursor;
    if (tailDt > 0) {
      const usage = snapshotUsageByHost();
      for (const [hid, u] of usage.entries()) {
        const acc = totalsByHost.get(hid);
        if (acc) {
          acc.vcpuMs += u.vcpu * tailDt;
          acc.ramMs += u.ram * tailDt;
        }
      }
    }

    for (const h of sortedHosts) {
      const acc = totalsByHost.get(h._id);
      const avgVcpu = acc.vcpuMs / bucketMs;
      const avgRam = acc.ramMs / bucketMs;
      const cpuPct = round1((avgVcpu / h.vcpuCapacity) * 100);
      const ramPct = round1((avgRam / h.ramCapacityGb) * 100);

      rowByHostId.get(h._id).cells.push({
        bucketIndex: i,
        cpuPct,
        ramPct,
        maxPct: Math.max(cpuPct, ramPct),
      });
    }
  }

  return {
    hours,
    generatedAt: now.toISOString(),
    buckets,
    hosts: hostRows,
  };
}

module.exports = {
  buildHostUtilizationHeatmap,
};
