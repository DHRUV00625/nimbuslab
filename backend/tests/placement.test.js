const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildDefaultHosts } = require('../config');
const {
  computeHostStates,
  selectHost,
  planRestart,
  validateMigration,
} = require('../placement');

describe('placement pure functions', () => {
  it('computes live host usage from Running VMs only', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      { _id: '1', hostId: 'host-1', vcpu: 4, ram: 8, status: 'Running' },
      { _id: '2', hostId: 'host-1', vcpu: 6, ram: 16, status: 'Stopped' },
      { _id: '3', hostId: 'host-1', vcpu: 8, ram: 16, status: 'Terminated' },
    ];

    const states = computeHostStates(hosts, vms);
    assert.equal(states[0].usedVcpu, 4);
    assert.equal(states[0].freeVcpu, 20);
    assert.equal(states[0].usedRamGb, 8);
    assert.equal(states[0].freeRamGb, 24);
  });

  it('First-Fit picks the lowest numbered host that fits', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      { _id: '1', hostId: 'host-1', vcpu: 2, ram: 4, status: 'Running' },
      { _id: '2', hostId: 'host-2', vcpu: 10, ram: 20, status: 'Running' },
    ];
    const states = computeHostStates(hosts, vms);

    const result = selectHost(states, { vcpu: 4, ram: 8 }, 'firstfit');
    assert.equal(result.host._id, 'host-1');
    assert.equal(result.reason, null);
  });

  it('Best-Fit picks the host with least free RAM left, tie-broken by least free vCPU', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      // host-1: 24 free vCPU, 32 free RAM -> after 8 GB: 24 GB left
      // host-2: 14 free vCPU, 12 free RAM -> after 8 GB: 4 GB left (tightest RAM)
      { _id: '1', hostId: 'host-2', vcpu: 10, ram: 20, status: 'Running' },
      // host-3: 10 free vCPU, 12 free RAM -> after 8 GB: 4 GB left, tighter vCPU (6 vs 10)
      { _id: '2', hostId: 'host-3', vcpu: 14, ram: 20, status: 'Running' },
    ];
    const states = computeHostStates(hosts, vms);

    const result = selectHost(states, { vcpu: 4, ram: 8 }, 'bestfit');
    assert.equal(result.host._id, 'host-3');
    assert.equal(result.reason, null);
  });

  it('after four 24 GB VMs, a 12 GB request is rejected with exact RAM message', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      { _id: '1', hostId: 'host-1', vcpu: 4, ram: 24, status: 'Running' },
      { _id: '2', hostId: 'host-2', vcpu: 4, ram: 24, status: 'Running' },
      { _id: '3', hostId: 'host-3', vcpu: 4, ram: 24, status: 'Running' },
      { _id: '4', hostId: 'host-4', vcpu: 4, ram: 24, status: 'Running' },
    ];
    const states = computeHostStates(hosts, vms);

    const result = selectHost(states, { vcpu: 4, ram: 12 }, 'bestfit');
    assert.equal(result.host, null);
    assert.equal(result.reason, 'no host has 12 GB free RAM');
  });

  it('rejects with exact vCPU message when no host has enough free vCPU', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      { _id: '1', hostId: 'host-1', vcpu: 20, ram: 4, status: 'Running' },
      { _id: '2', hostId: 'host-2', vcpu: 20, ram: 4, status: 'Running' },
      { _id: '3', hostId: 'host-3', vcpu: 20, ram: 4, status: 'Running' },
      { _id: '4', hostId: 'host-4', vcpu: 20, ram: 4, status: 'Running' },
    ];
    const states = computeHostStates(hosts, vms);

    const result = selectHost(states, { vcpu: 8, ram: 4 }, 'firstfit');
    assert.equal(result.host, null);
    assert.equal(result.reason, 'no host has 8 free vCPU');
  });

  it('rejects with "no single host has both" when RAM and vCPU exist on different hosts', () => {
    const hosts = buildDefaultHosts();
    const vms = [
      // host-1 has 20 free vCPU, 4 free RAM
      { _id: '1', hostId: 'host-1', vcpu: 4, ram: 28, status: 'Running' },
      // host-2,3,4 have 2 free vCPU, 28 free RAM
      { _id: '2', hostId: 'host-2', vcpu: 22, ram: 4, status: 'Running' },
      { _id: '3', hostId: 'host-3', vcpu: 22, ram: 4, status: 'Running' },
      { _id: '4', hostId: 'host-4', vcpu: 22, ram: 4, status: 'Running' },
    ];
    const states = computeHostStates(hosts, vms);

    const result = selectHost(states, { vcpu: 8, ram: 16 }, 'bestfit');
    assert.equal(result.host, null);
    assert.equal(result.reason, 'no single host has both');
  });

  it('restarts a Stopped VM on its own host if it fits', () => {
    const hosts = buildDefaultHosts();
    const stoppedVm = { _id: 'vm-1', hostId: 'host-1', vcpu: 4, ram: 8, status: 'Stopped' };
    const runningVms = [
      { _id: 'vm-2', hostId: 'host-2', vcpu: 8, ram: 16, status: 'Running' },
    ];
    const states = computeHostStates(hosts, runningVms);

    const plan = planRestart(states, stoppedVm, 'bestfit');
    assert.equal(plan.host._id, 'host-1');
    assert.equal(plan.migrated, false);
    assert.equal(plan.reason, null);
  });

  it('auto-migrates a Stopped VM on restart when its own host is full', () => {
    const hosts = buildDefaultHosts();
    const stoppedVm = { _id: 'vm-1', hostId: 'host-1', vcpu: 4, ram: 12, status: 'Stopped' };
    const runningVms = [
      // host-1 only has 8 GB free RAM left
      { _id: 'vm-2', hostId: 'host-1', vcpu: 4, ram: 24, status: 'Running' },
      // host-2 has 16 GB free RAM left -> Best-Fit target
      { _id: 'vm-3', hostId: 'host-2', vcpu: 4, ram: 16, status: 'Running' },
    ];
    const states = computeHostStates(hosts, runningVms);

    const plan = planRestart(states, stoppedVm, 'bestfit');
    assert.equal(plan.host._id, 'host-2');
    assert.equal(plan.migrated, true);
    assert.equal(plan.reason, null);
  });

  it('rejects restart when own host is full and no other host fits', () => {
    const hosts = buildDefaultHosts();
    const stoppedVm = { _id: 'vm-1', hostId: 'host-1', vcpu: 4, ram: 12, status: 'Stopped' };
    const runningVms = [
      { _id: 'vm-2', hostId: 'host-1', vcpu: 4, ram: 24, status: 'Running' },
      { _id: 'vm-3', hostId: 'host-2', vcpu: 4, ram: 24, status: 'Running' },
      { _id: 'vm-4', hostId: 'host-3', vcpu: 4, ram: 24, status: 'Running' },
      { _id: 'vm-5', hostId: 'host-4', vcpu: 4, ram: 24, status: 'Running' },
    ];
    const states = computeHostStates(hosts, runningVms);

    const plan = planRestart(states, stoppedVm, 'bestfit');
    assert.equal(plan.host, null);
    assert.equal(plan.reason, 'no host has 12 GB free RAM');
  });

  it('validates live migration for Running VMs only and checks target room', () => {
    const hosts = buildDefaultHosts();
    const runningVm = { _id: 'vm-1', hostId: 'host-1', vcpu: 4, ram: 16, status: 'Running' };
    const stoppedVm = { _id: 'vm-2', hostId: 'host-1', vcpu: 4, ram: 8, status: 'Stopped' };
    const allVms = [
      runningVm,
      { _id: 'vm-3', hostId: 'host-2', vcpu: 4, ram: 20, status: 'Running' },
    ];
    const states = computeHostStates(hosts, allVms);

    assert.equal(validateMigration(states, stoppedVm, 'host-3').ok, false);
    assert.equal(validateMigration(states, runningVm, 'host-2').ok, false);
    assert.equal(validateMigration(states, runningVm, 'host-3').ok, true);
  });
});
