/**
 * Central configuration for NimbusLab (Problem 1).
 * All system parameters live here so they are easy to inspect and modify.
 */

const HOST_COUNT = 4;
const PHYSICAL_CORES_PER_HOST = 16;
const RAM_GB_PER_HOST = 32;
const CPU_OVERCOMMIT_RATIO = 1.5;
const VCPU_PER_HOST = Math.floor(PHYSICAL_CORES_PER_HOST * CPU_OVERCOMMIT_RATIO); // 24 vCPU

const DEFAULT_PLACEMENT_POLICY = 'bestfit';
const VALID_POLICIES = ['bestfit', 'firstfit'];

// Billing rates in INR (Rs)
const RATE_VCPU_PER_HOUR = 3;
const RATE_RAM_GB_PER_HOUR = 0.5;

// Assumed idle power draw per host (used to estimate energy saved by consolidation)
const ASSUMED_IDLE_HOST_WATTS = 200;

// Catalogue of supported OS images (at least 4)
const OS_IMAGES = [
  { id: 'ubuntu-24.04', label: 'Ubuntu 24.04 LTS' },
  { id: 'debian-12', label: 'Debian 12 (Bookworm)' },
  { id: 'alpine-3.20', label: 'Alpine Linux 3.20' },
  { id: 'rocky-9', label: 'Rocky Linux 9' },
];

const OS_IMAGE_IDS = OS_IMAGES.map((img) => img.id);

const ROLL_NO = '2500321540058';
const PROBLEM = 1;

/**
 * Generates the initial physical host definitions from the parameters above.
 */
function buildDefaultHosts() {
  const hosts = [];
  for (let i = 1; i <= HOST_COUNT; i += 1) {
    hosts.push({
      _id: `host-${i}`,
      number: i,
      name: `Host ${i}`,
      physicalCores: PHYSICAL_CORES_PER_HOST,
      vcpuCapacity: VCPU_PER_HOST,
      ramCapacityGb: RAM_GB_PER_HOST,
      powerState: 'ON',
    });
  }
  return hosts;
}

module.exports = {
  HOST_COUNT,
  PHYSICAL_CORES_PER_HOST,
  RAM_GB_PER_HOST,
  CPU_OVERCOMMIT_RATIO,
  VCPU_PER_HOST,
  DEFAULT_PLACEMENT_POLICY,
  VALID_POLICIES,
  RATE_VCPU_PER_HOUR,
  RATE_RAM_GB_PER_HOUR,
  ASSUMED_IDLE_HOST_WATTS,
  OS_IMAGES,
  OS_IMAGE_IDS,
  ROLL_NO,
  PROBLEM,
  buildDefaultHosts,
};
