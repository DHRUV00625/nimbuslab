const config = require('./config');

function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Computes a tenant's bill strictly from their VM lifecycle event log.
 * - CREATE or START opens a Running period.
 * - MIGRATE does not break an open Running period.
 * - STOP or TERMINATE closes the open Running period.
 * - An open period runs until `now`.
 * - Stopped time is free.
 */
function calculateTenantBill(events, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const nowMs = now.getTime();
  const vcpuRate = options.vcpuRate ?? config.RATE_VCPU_PER_HOUR;
  const ramRate = options.ramRate ?? config.RATE_RAM_GB_PER_HOUR;

  // Group events by vmId
  const eventsByVm = new Map();
  for (const ev of events) {
    const list = eventsByVm.get(ev.vmId) || [];
    list.push(ev);
    eventsByVm.set(ev.vmId, list);
  }

  const vmBreakdowns = [];
  let rawTotalVcpuHours = 0;
  let rawTotalRamGbHours = 0;
  let rawTotalCost = 0;

  for (const [vmId, vmEvents] of eventsByVm.entries()) {
    const sorted = [...vmEvents].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    const periods = [];
    let openPeriod = null;

    for (const ev of sorted) {
      const ts = new Date(ev.timestamp).getTime();

      if (ev.action === 'CREATE' || ev.action === 'START') {
        if (!openPeriod) {
          openPeriod = { start: ts, vcpu: ev.vcpu, ram: ev.ram };
        }
      } else if (ev.action === 'STOP' || ev.action === 'TERMINATE') {
        if (openPeriod) {
          periods.push({
            start: openPeriod.start,
            end: ts,
            vcpu: openPeriod.vcpu,
            ram: openPeriod.ram,
          });
          openPeriod = null;
        }
      }
      // MIGRATE does not close or break the open Running period
    }

    if (openPeriod) {
      periods.push({
        start: openPeriod.start,
        end: Math.max(openPeriod.start, nowMs),
        vcpu: openPeriod.vcpu,
        ram: openPeriod.ram,
      });
    }

    let vmRunningHours = 0;
    let vmVcpuHours = 0;
    let vmRamGbHours = 0;
    let vmCost = 0;

    for (const p of periods) {
      const hours = Math.max(0, p.end - p.start) / (1000 * 60 * 60);
      const vcpuH = hours * p.vcpu;
      const ramH = hours * p.ram;
      const cost = vcpuH * vcpuRate + ramH * ramRate;

      vmRunningHours += hours;
      vmVcpuHours += vcpuH;
      vmRamGbHours += ramH;
      vmCost += cost;
    }

    rawTotalVcpuHours += vmVcpuHours;
    rawTotalRamGbHours += vmRamGbHours;
    rawTotalCost += vmCost;

    vmBreakdowns.push({
      vmId,
      runningHours: round(vmRunningHours, 4),
      vcpuHours: round(vmVcpuHours, 4),
      ramGbHours: round(vmRamGbHours, 4),
      cost: round(vmCost, 2),
      periodsCount: periods.length,
    });
  }

  return {
    vms: vmBreakdowns,
    totalVcpuHours: round(rawTotalVcpuHours, 4),
    totalRamGbHours: round(rawTotalRamGbHours, 4),
    totalCost: round(rawTotalCost, 2),
    currency: 'INR',
    rates: {
      vcpuPerHour: vcpuRate,
      ramGbPerHour: ramRate,
    },
    generatedAt: now.toISOString(),
  };
}

module.exports = {
  calculateTenantBill,
};
