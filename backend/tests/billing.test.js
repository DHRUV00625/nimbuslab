const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { calculateTenantBill } = require('../billing');

describe('billing pure functions', () => {
  it('2 vCPU + 4 GB running for 6 minutes costs Rs 0.80', () => {
    const t0 = new Date('2026-12-27T10:00:00.000Z');
    const t1 = new Date('2026-12-27T10:06:00.000Z'); // +6 minutes = 0.1 hours

    const events = [
      {
        vmId: 'vm-1',
        tenantId: 'tenant-1',
        action: 'CREATE',
        vcpu: 2,
        ram: 4,
        fromHost: null,
        toHost: 'host-1',
        timestamp: t0,
      },
    ];

    const bill = calculateTenantBill(events, { now: t1 });
    assert.equal(bill.totalCost, 0.8);
    assert.equal(bill.vms.length, 1);
    assert.equal(bill.vms[0].cost, 0.8);
    assert.equal(bill.vms[0].vcpuHours, 0.2);
    assert.equal(bill.vms[0].ramGbHours, 0.4);
  });

  it('stopped time costs nothing and multiple start/stop periods add up', () => {
    const t0 = new Date('2026-12-27T10:00:00.000Z');
    const t1 = new Date('2026-12-27T10:06:00.000Z'); // 6 min running -> Rs 0.80
    const t2 = new Date('2026-12-27T12:00:00.000Z'); // 1h 54m stopped -> Rs 0.00
    const t3 = new Date('2026-12-27T12:06:00.000Z'); // 6 min running -> Rs 0.80

    const events = [
      { vmId: 'vm-1', action: 'CREATE', vcpu: 2, ram: 4, timestamp: t0 },
      { vmId: 'vm-1', action: 'STOP', vcpu: 2, ram: 4, timestamp: t1 },
      { vmId: 'vm-1', action: 'START', vcpu: 2, ram: 4, timestamp: t2 },
      { vmId: 'vm-1', action: 'TERMINATE', vcpu: 2, ram: 4, timestamp: t3 },
    ];

    const bill = calculateTenantBill(events, {
      now: new Date('2026-12-27T15:00:00.000Z'),
    });
    assert.equal(bill.totalCost, 1.6);
    assert.equal(bill.vms[0].periodsCount, 2);
  });

  it('migration does not break a running period or change the total', () => {
    const t0 = new Date('2026-12-27T10:00:00.000Z');
    const tMigrate = new Date('2026-12-27T10:03:00.000Z');
    const tEnd = new Date('2026-12-27T10:06:00.000Z');

    const events = [
      { vmId: 'vm-1', action: 'CREATE', vcpu: 2, ram: 4, fromHost: null, toHost: 'host-1', timestamp: t0 },
      { vmId: 'vm-1', action: 'MIGRATE', vcpu: 2, ram: 4, fromHost: 'host-1', toHost: 'host-2', timestamp: tMigrate },
      { vmId: 'vm-1', action: 'STOP', vcpu: 2, ram: 4, fromHost: 'host-2', toHost: null, timestamp: tEnd },
    ];

    const bill = calculateTenantBill(events, { now: tEnd });
    assert.equal(bill.totalCost, 0.8);
    assert.equal(bill.vms[0].periodsCount, 1);
  });
});
