const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildDefaultHosts } = require('../config');
const { planConsolidation } = require('../placement');
const { buildHostUtilizationHeatmap } = require('../heatmap');

describe('admin consolidation', () => {
  it('moves Running VMs off least-used hosts when all VMs fit and powers off empty hosts', () => {
    const hosts = buildDefaultHosts();
    const runningVms = [
      // host-1 has 16 GB used
      { _id: 'vm-1', name: 'vm-1', tenantId: 'tenant-1', hostId: 'host-1', vcpu: 4, ram: 16, status: 'Running' },
      // host-2 has 8 GB used (least used) -> fits on host-1
      { _id: 'vm-2', name: 'vm-2', tenantId: 'tenant-2', hostId: 'host-2', vcpu: 4, ram: 8, status: 'Running' },
    ];

    const plan = planConsolidation(hosts, runningVms);
    assert.equal(plan.migrations.length, 1);
    assert.equal(plan.migrations[0].fromHost, 'host-2');
    assert.equal(plan.migrations[0].toHost, 'host-1');
    assert.deepEqual(plan.activeHosts, ['host-1']);
    assert.deepEqual(plan.poweredOffHosts, ['host-2', 'host-3', 'host-4']);
  });

  it('does not partially empty a host if not all of its VMs fit elsewhere', () => {
    const hosts = buildDefaultHosts();
    const runningVms = [
      // host-1 has 20 GB used (12 GB free)
      { _id: 'vm-1', name: 'vm-1', tenantId: 'tenant-1', hostId: 'host-1', vcpu: 4, ram: 20, status: 'Running' },
      // host-2 has two 8 GB VMs (16 GB total -> cannot both fit on host-1)
      { _id: 'vm-2', name: 'vm-2', tenantId: 'tenant-1', hostId: 'host-2', vcpu: 2, ram: 8, status: 'Running' },
      { _id: 'vm-3', name: 'vm-3', tenantId: 'tenant-1', hostId: 'host-2', vcpu: 2, ram: 8, status: 'Running' },
    ];

    const plan = planConsolidation(hosts, runningVms);
    assert.equal(plan.migrations.length, 0);
    assert.deepEqual(plan.activeHosts, ['host-1', 'host-2']);
    assert.deepEqual(plan.poweredOffHosts, ['host-3', 'host-4']);
  });
});

describe('host utilisation heatmap', () => {
  it('computes 6 hourly buckets from the event log', () => {
    const hosts = buildDefaultHosts();
    const now = new Date('2026-12-27T18:00:00.000Z');
    const events = [
      // Running for the full last 6 hours on host-1: 12 vCPU (50%), 16 GB RAM (50%)
      {
        vmId: 'vm-1',
        action: 'CREATE',
        vcpu: 12,
        ram: 16,
        fromHost: null,
        toHost: 'host-1',
        timestamp: new Date('2026-12-27T10:00:00.000Z'),
      },
    ];

    const heatmap = buildHostUtilizationHeatmap(hosts, events, { now, hours: 6 });
    assert.equal(heatmap.buckets.length, 6);
    assert.equal(heatmap.hosts.length, 4);
    assert.equal(heatmap.hosts[0].cells[0].cpuPct, 50);
    assert.equal(heatmap.hosts[0].cells[0].ramPct, 50);
    assert.equal(heatmap.hosts[1].cells[0].maxPct, 0);
  });
});
