const express = require('express');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');
const config = require('./config');
const { getDb, runInClusterTransaction } = require('./db');
const { signToken, requireAuth, requireAdmin } = require('./auth');
const {
  computeHostStates,
  selectHost,
  planRestart,
  validateMigration,
  planConsolidation,
} = require('./placement');
const { calculateTenantBill } = require('./billing');
const { buildHostUtilizationHeatmap } = require('./heatmap');

const router = express.Router();

/**
 * Validates POST /api/vms input:
 * - non-empty name
 * - positive whole numbers for vcpu and ram
 * - known OS image from config.OS_IMAGE_IDS
 */
function validateCreateVmInput(body) {
  const { name, vcpu, ram, osImage } = body || {};

  if (typeof name !== 'string' || name.trim().length === 0) {
    return { valid: false, error: 'name must be a non-empty string' };
  }
  if (typeof vcpu !== 'number' || !Number.isInteger(vcpu) || vcpu <= 0) {
    return { valid: false, error: 'vcpu must be a positive whole number' };
  }
  if (typeof ram !== 'number' || !Number.isInteger(ram) || ram <= 0) {
    return { valid: false, error: 'ram must be a positive whole number' };
  }
  if (typeof osImage !== 'string' || !config.OS_IMAGE_IDS.includes(osImage)) {
    return {
      valid: false,
      error: `osImage must be one of: ${config.OS_IMAGE_IDS.join(', ')}`,
    };
  }

  return {
    valid: true,
    value: { name: name.trim(), vcpu, ram, osImage },
  };
}

/**
 * Helper to ensure DB is connected before handling API requests.
 */
function requireDb(req, res, next) {
  if (!getDb()) {
    return res.status(503).json({ error: 'Database is not connected' });
  }
  return next();
}

router.use(requireDb);

/**
 * POST /api/login
 */
router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'username and password are required' });
    }

    const db = getDb();
    const user = await db.collection('users').findOne({ username: username.trim() });
    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = signToken(user);
    return res.json({
      token,
      user: {
        id: String(user._id),
        username: user.username,
        role: user.role,
        tenantId: user.tenantId,
      },
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/settings
 */
router.get('/settings', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const policyDoc = await db.collection('settings').findOne({ _id: 'policy' });
    return res.json({
      placementPolicy: policyDoc?.placementPolicy || config.DEFAULT_PLACEMENT_POLICY,
      osImages: config.OS_IMAGES,
      parameters: {
        hostCount: config.HOST_COUNT,
        physicalCoresPerHost: config.PHYSICAL_CORES_PER_HOST,
        vcpuPerHost: config.VCPU_PER_HOST,
        ramGbPerHost: config.RAM_GB_PER_HOST,
        cpuOvercommitRatio: config.CPU_OVERCOMMIT_RATIO,
        rateVcpuPerHour: config.RATE_VCPU_PER_HOUR,
        rateRamGbPerHour: config.RATE_RAM_GB_PER_HOUR,
      },
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * PUT /api/settings (admin only)
 */
router.put('/settings', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { placementPolicy } = req.body || {};
    if (!config.VALID_POLICIES.includes(placementPolicy)) {
      return res.status(400).json({
        error: `placementPolicy must be one of: ${config.VALID_POLICIES.join(', ')}`,
      });
    }

    const db = getDb();
    const updatedAt = new Date();
    await db.collection('settings').updateOne(
      { _id: 'policy' },
      { $set: { placementPolicy, updatedAt } },
      { upsert: true }
    );

    return res.json({ placementPolicy, updatedAt });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/hosts
 * Admin sees all Running VMs per host; tenants see aggregate host stats + own Running VMs only.
 */
router.get('/hosts', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const [hosts, runningVms] = await Promise.all([
      db.collection('hosts').find({}).toArray(),
      db.collection('vms').find({ status: 'Running' }).toArray(),
    ]);

    const states = computeHostStates(hosts, runningVms);
    const isAdmin = req.user.role === 'admin';

    const result = states.map((host) => {
      const hostVms = runningVms
        .filter((vm) => vm.hostId === host._id)
        .filter((vm) => isAdmin || vm.tenantId === req.user.tenantId)
        .map((vm) => ({
          _id: String(vm._id),
          name: vm.name,
          tenantId: vm.tenantId,
          vcpu: vm.vcpu,
          ram: vm.ram,
          osImage: vm.osImage,
          status: vm.status,
        }));

      return { ...host, powerState: host.powerState || 'ON', vms: hostVms };
    });

    return res.json({ hosts: result });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/vms
 */
router.get('/vms', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const filter = req.user.role === 'admin' ? {} : { tenantId: req.user.tenantId };
    const vms = await db
      .collection('vms')
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({ vms });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/vms
 * Places a new VM using the active placement policy inside a cluster transaction.
 */
router.post('/vms', requireAuth, async (req, res, next) => {
  try {
    const check = validateCreateVmInput(req.body);
    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }

    const { name, vcpu, ram, osImage } = check.value;
    // Always derive tenantId from verified JWT, never from req.body
    const tenantId = req.user.tenantId;

    const outcome = await runInClusterTransaction(async (db, session) => {
      const [hosts, runningVms, policyDoc] = await Promise.all([
        db.collection('hosts').find({}, { session }).toArray(),
        db.collection('vms').find({ status: 'Running' }, { session }).toArray(),
        db.collection('settings').findOne({ _id: 'policy' }, { session }),
      ]);

      const policy = policyDoc?.placementPolicy || config.DEFAULT_PLACEMENT_POLICY;
      const hostStates = computeHostStates(hosts, runningVms);
      const placement = selectHost(hostStates, { vcpu, ram }, policy);

      if (!placement.host) {
        return { status: 409, body: { error: placement.reason } };
      }

      const now = new Date();
      const vmDoc = {
        name,
        tenantId,
        vcpu,
        ram,
        osImage,
        hostId: placement.host._id,
        status: 'Running',
        createdAt: now,
        updatedAt: now,
      };

      const insertRes = await db.collection('vms').insertOne(vmDoc, { session });
      const vmId = String(insertRes.insertedId);

      // Wake powered-off host if placement selected it
      await db.collection('hosts').updateOne(
        { _id: placement.host._id },
        { $set: { powerState: 'ON' } },
        { session }
      );

      await db.collection('events').insertOne(
        {
          vmId,
          tenantId,
          action: 'CREATE',
          vcpu,
          ram,
          fromHost: null,
          toHost: placement.host._id,
          timestamp: now,
        },
        { session }
      );

      return {
        status: 201,
        body: { vm: { _id: insertRes.insertedId, ...vmDoc } },
      };
    });

    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    return next(err);
  }
});

/**
 * PATCH /api/vms/:id
 * Supports { action: 'start' | 'stop' | 'terminate' | 'migrate', targetHostId? }
 */
router.patch('/vms/:id', requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid VM id' });
    }

    const { action, targetHostId } = req.body || {};
    const validActions = ['start', 'stop', 'terminate', 'migrate'];
    if (!validActions.includes(action)) {
      return res.status(400).json({
        error: `action must be one of: ${validActions.join(', ')}`,
      });
    }

    if (action === 'migrate' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admin can migrate VMs' });
    }

    const vmObjectId = new ObjectId(id);

    const outcome = await runInClusterTransaction(async (db, session) => {
      const vm = await db.collection('vms').findOne({ _id: vmObjectId }, { session });
      if (!vm) {
        return { status: 404, body: { error: 'VM not found' } };
      }

      if (req.user.role !== 'admin' && vm.tenantId !== req.user.tenantId) {
        return { status: 403, body: { error: 'Access denied for this VM' } };
      }

      const now = new Date();
      const vmIdStr = String(vm._id);

      if (action === 'stop') {
        if (vm.status !== 'Running') {
          return { status: 400, body: { error: 'Only Running VMs can be stopped' } };
        }
        await db.collection('vms').updateOne(
          { _id: vmObjectId },
          { $set: { status: 'Stopped', updatedAt: now } },
          { session }
        );
        await db.collection('events').insertOne(
          {
            vmId: vmIdStr,
            tenantId: vm.tenantId,
            action: 'STOP',
            vcpu: vm.vcpu,
            ram: vm.ram,
            fromHost: vm.hostId,
            toHost: null,
            timestamp: now,
          },
          { session }
        );
        return { status: 200, body: { vm: { ...vm, status: 'Stopped', updatedAt: now } } };
      }

      if (action === 'terminate') {
        if (vm.status === 'Terminated') {
          return { status: 400, body: { error: 'VM is already Terminated' } };
        }
        await db.collection('vms').updateOne(
          { _id: vmObjectId },
          { $set: { status: 'Terminated', updatedAt: now } },
          { session }
        );
        await db.collection('events').insertOne(
          {
            vmId: vmIdStr,
            tenantId: vm.tenantId,
            action: 'TERMINATE',
            vcpu: vm.vcpu,
            ram: vm.ram,
            fromHost: vm.hostId,
            toHost: null,
            timestamp: now,
          },
          { session }
        );
        return { status: 200, body: { vm: { ...vm, status: 'Terminated', updatedAt: now } } };
      }

      // Actions that require host capacity: 'start' and 'migrate'
      const [hosts, runningVms, policyDoc] = await Promise.all([
        db.collection('hosts').find({}, { session }).toArray(),
        db.collection('vms').find({ status: 'Running' }, { session }).toArray(),
        db.collection('settings').findOne({ _id: 'policy' }, { session }),
      ]);
      const hostStates = computeHostStates(hosts, runningVms);

      if (action === 'start') {
        if (vm.status !== 'Stopped') {
          return { status: 400, body: { error: 'Only Stopped VMs can be started' } };
        }

        const policy = policyDoc?.placementPolicy || config.DEFAULT_PLACEMENT_POLICY;
        const plan = planRestart(hostStates, vm, policy);
        if (!plan.host) {
          return { status: 409, body: { error: plan.reason } };
        }

        await db.collection('vms').updateOne(
          { _id: vmObjectId },
          { $set: { status: 'Running', hostId: plan.host._id, updatedAt: now } },
          { session }
        );
        await db.collection('hosts').updateOne(
          { _id: plan.host._id },
          { $set: { powerState: 'ON' } },
          { session }
        );
        await db.collection('events').insertOne(
          {
            vmId: vmIdStr,
            tenantId: vm.tenantId,
            action: 'START',
            vcpu: vm.vcpu,
            ram: vm.ram,
            fromHost: vm.hostId,
            toHost: plan.host._id,
            timestamp: now,
          },
          { session }
        );
        return {
          status: 200,
          body: {
            vm: { ...vm, status: 'Running', hostId: plan.host._id, updatedAt: now },
            migrated: plan.migrated,
          },
        };
      }

      // action === 'migrate'
      if (typeof targetHostId !== 'string' || !targetHostId) {
        return { status: 400, body: { error: 'targetHostId is required for migrate' } };
      }

      const check = validateMigration(hostStates, vm, targetHostId);
      if (!check.ok) {
        const statusCode = vm.status !== 'Running' ? 400 : 409;
        return { status: statusCode, body: { error: check.reason } };
      }

      await db.collection('vms').updateOne(
        { _id: vmObjectId },
        { $set: { hostId: targetHostId, updatedAt: now } },
        { session }
      );
      await db.collection('hosts').updateOne(
        { _id: targetHostId },
        { $set: { powerState: 'ON' } },
        { session }
      );
      await db.collection('events').insertOne(
        {
          vmId: vmIdStr,
          tenantId: vm.tenantId,
          action: 'MIGRATE',
          vcpu: vm.vcpu,
          ram: vm.ram,
          fromHost: vm.hostId,
          toHost: targetHostId,
          timestamp: now,
        },
        { session }
      );

      return {
        status: 200,
        body: { vm: { ...vm, hostId: targetHostId, updatedAt: now } },
      };
    });

    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/events
 */
router.get('/events', requireAuth, async (req, res, next) => {
  try {
    const db = getDb();
    const filter = req.user.role === 'admin' ? {} : { tenantId: req.user.tenantId };
    const events = await db
      .collection('events')
      .find(filter)
      .sort({ timestamp: -1 })
      .limit(200)
      .toArray();

    return res.json({ events });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/tenants/:id/bill
 * Computes itemized per-VM and total bill strictly from the event log.
 */
router.get('/tenants/:id/bill', requireAuth, async (req, res, next) => {
  try {
    const targetTenantId = req.params.id;
    if (req.user.role !== 'admin' && req.user.tenantId !== targetTenantId) {
      return res.status(403).json({ error: 'Access denied for this tenant bill' });
    }

    const db = getDb();
    const [events, tenantVms] = await Promise.all([
      db.collection('events').find({ tenantId: targetTenantId }).toArray(),
      db.collection('vms').find({ tenantId: targetTenantId }).toArray(),
    ]);

    const vmNameById = new Map(tenantVms.map((v) => [String(v._id), v.name]));
    const bill = calculateTenantBill(events, { now: new Date() });

    bill.tenantId = targetTenantId;
    bill.vms = bill.vms.map((item) => ({
      ...item,
      vmName: vmNameById.get(item.vmId) || item.vmId,
    }));

    return res.json(bill);
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/admin/consolidate (admin only)
 * Packs Running VMs off the least-used hosts when all VMs on a host fit elsewhere,
 * powers off empty hosts, logs every migration, and reports estimated energy saved.
 */
router.post('/admin/consolidate', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const outcome = await runInClusterTransaction(async (db, session) => {
      const [hosts, runningVms] = await Promise.all([
        db.collection('hosts').find({}, { session }).toArray(),
        db.collection('vms').find({ status: 'Running' }, { session }).toArray(),
      ]);

      const plan = planConsolidation(hosts, runningVms);
      const now = new Date();

      for (const m of plan.migrations) {
        await db.collection('vms').updateOne(
          { _id: new ObjectId(m.vmId) },
          { $set: { hostId: m.toHost, updatedAt: now } },
          { session }
        );
        await db.collection('events').insertOne(
          {
            vmId: m.vmId,
            tenantId: m.tenantId,
            action: 'MIGRATE',
            vcpu: m.vcpu,
            ram: m.ram,
            fromHost: m.fromHost,
            toHost: m.toHost,
            timestamp: now,
          },
          { session }
        );
      }

      if (plan.poweredOffHosts.length > 0) {
        await db.collection('hosts').updateMany(
          { _id: { $in: plan.poweredOffHosts } },
          { $set: { powerState: 'OFF' } },
          { session }
        );
      }
      if (plan.activeHosts.length > 0) {
        await db.collection('hosts').updateMany(
          { _id: { $in: plan.activeHosts } },
          { $set: { powerState: 'ON' } },
          { session }
        );
      }

      const wattsSaved = plan.poweredOffHosts.length * config.ASSUMED_IDLE_HOST_WATTS;
      const kwhPerDaySaved = Math.round(((wattsSaved * 24) / 1000) * 100) / 100;

      return {
        migrationsCount: plan.migrations.length,
        migrations: plan.migrations,
        poweredOffHosts: plan.poweredOffHosts,
        activeHosts: plan.activeHosts,
        wattsSaved,
        kwhPerDaySaved,
        assumedIdleHostWatts: config.ASSUMED_IDLE_HOST_WATTS,
        assumptionNote: `Assumed ${config.ASSUMED_IDLE_HOST_WATTS} W per idle host`,
      };
    });

    return res.json(outcome);
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/admin/heatmap (admin only)
 * Computes 6-hour host utilisation heatmap from the event log.
 */
router.get('/admin/heatmap', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const db = getDb();
    const [hosts, events] = await Promise.all([
      db.collection('hosts').find({}).toArray(),
      db.collection('events').find({}).sort({ timestamp: 1 }).toArray(),
    ]);

    const heatmap = buildHostUtilizationHeatmap(hosts, events, {
      now: new Date(),
      hours: 6,
    });

    return res.json(heatmap);
  } catch (err) {
    return next(err);
  }
});

module.exports = {
  router,
  validateCreateVmInput,
};
