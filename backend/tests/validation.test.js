const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validateCreateVmInput } = require('../routes');

describe('VM input validation', () => {
  it('accepts valid VM creation input', () => {
    const res = validateCreateVmInput({
      name: '  web-lab-1  ',
      vcpu: 4,
      ram: 8,
      osImage: 'ubuntu-24.04',
    });
    assert.equal(res.valid, true);
    assert.deepEqual(res.value, {
      name: 'web-lab-1',
      vcpu: 4,
      ram: 8,
      osImage: 'ubuntu-24.04',
    });
  });

  it('rejects empty name, non-positive or fractional numbers, and unknown OS images', () => {
    assert.equal(
      validateCreateVmInput({ name: '   ', vcpu: 2, ram: 4, osImage: 'ubuntu-24.04' }).valid,
      false
    );
    assert.equal(
      validateCreateVmInput({ name: 'vm1', vcpu: 0, ram: 4, osImage: 'ubuntu-24.04' }).valid,
      false
    );
    assert.equal(
      validateCreateVmInput({ name: 'vm1', vcpu: 1.5, ram: 4, osImage: 'ubuntu-24.04' }).valid,
      false
    );
    assert.equal(
      validateCreateVmInput({ name: 'vm1', vcpu: 2, ram: -4, osImage: 'ubuntu-24.04' }).valid,
      false
    );
    assert.equal(
      validateCreateVmInput({ name: 'vm1', vcpu: 2, ram: 4, osImage: 'windows-95' }).valid,
      false
    );
  });
});
