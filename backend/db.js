const { MongoClient } = require('mongodb');
const bcrypt = require('bcryptjs');
const config = require('./config');

let client = null;
let db = null;

/**
 * Connects to MongoDB Atlas using MONGODB_URI and seeds initial data.
 * If MONGODB_URI is not set, logs a warning and leaves db as null.
 */
async function connectToDatabase() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn('MONGODB_URI is not set. Running without a database connection.');
    return null;
  }

  client = new MongoClient(uri);
  await client.connect();

  db = client.db();
  await db.command({ ping: 1 });
  console.log(`Connected to MongoDB database: ${db.databaseName}`);

  await ensureSeedData(db);
  return db;
}

/**
 * Seeds hosts, settings (policy + cluster_lock), users, and indexes idempotently.
 */
async function ensureSeedData(database) {
  const hostsCol = database.collection('hosts');
  const settingsCol = database.collection('settings');
  const usersCol = database.collection('users');
  const vmsCol = database.collection('vms');
  const eventsCol = database.collection('events');

  // Seed the 4 physical hosts from config.js if not already present
  for (const host of config.buildDefaultHosts()) {
    await hostsCol.updateOne(
      { _id: host._id },
      { $setOnInsert: host },
      { upsert: true }
    );
  }

  // Seed placement policy and single cluster lock document
  await settingsCol.updateOne(
    { _id: 'policy' },
    {
      $setOnInsert: {
        placementPolicy: config.DEFAULT_PLACEMENT_POLICY,
        updatedAt: new Date(),
      },
    },
    { upsert: true }
  );

  await settingsCol.updateOne(
    { _id: 'cluster_lock' },
    { $setOnInsert: { version: 0 } },
    { upsert: true }
  );

  // Seed 1 admin and 2 tenants using passwords from environment variables
  await usersCol.createIndex({ username: 1 }, { unique: true });

  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminPassword) {
    const passwordHash = await bcrypt.hash(adminPassword, 10);
    await usersCol.updateOne(
      { username: 'admin' },
      {
        $setOnInsert: {
          username: 'admin',
          role: 'admin',
          tenantId: 'admin',
          passwordHash,
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
  } else {
    console.warn('ADMIN_PASSWORD is not set; admin user was not seeded.');
  }

  const tenantPassword = process.env.TENANT_PASSWORD;
  if (tenantPassword) {
    const passwordHash = await bcrypt.hash(tenantPassword, 10);
    const tenants = [
      { username: 'tenant1', tenantId: 'tenant-1' },
      { username: 'tenant2', tenantId: 'tenant-2' },
    ];
    for (const t of tenants) {
      await usersCol.updateOne(
        { username: t.username },
        {
          $setOnInsert: {
            username: t.username,
            role: 'tenant',
            tenantId: t.tenantId,
            passwordHash,
            createdAt: new Date(),
          },
        },
        { upsert: true }
      );
    }
  } else {
    console.warn('TENANT_PASSWORD is not set; tenant users were not seeded.');
  }

  // Useful query indexes
  await vmsCol.createIndex({ tenantId: 1, createdAt: -1 });
  await vmsCol.createIndex({ status: 1, hostId: 1 });
  await eventsCol.createIndex({ tenantId: 1, timestamp: -1 });
  await eventsCol.createIndex({ vmId: 1, timestamp: 1 });
}

/**
 * Runs a capacity-mutating operation inside a MongoDB transaction.
 * First increments `version` on settings._id = 'cluster_lock' so concurrent
 * requests serialize and can never overfill a host.
 */
async function runInClusterTransaction(workFn) {
  if (!client || !db) {
    throw new Error('Database is not connected');
  }

  const session = client.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      await db.collection('settings').updateOne(
        { _id: 'cluster_lock' },
        { $inc: { version: 1 } },
        { session }
      );
      result = await workFn(db, session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

function getDb() {
  return db;
}

function getClient() {
  return client;
}

async function closeDatabase() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = {
  connectToDatabase,
  ensureSeedData,
  runInClusterTransaction,
  getDb,
  getClient,
  closeDatabase,
};
