const { MongoClient } = require('mongodb');

let client = null;
let db = null;

/**
 * Connects to MongoDB Atlas using MONGODB_URI.
 * If MONGODB_URI is not set (e.g., during initial local skeleton smoke test),
 * logs a warning and leaves db as null without crashing the server.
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

  // Uses the database name from the URI, or defaults to "nimbuslab"
  db = client.db();
  await db.command({ ping: 1 });
  console.log(`Connected to MongoDB database: ${db.databaseName}`);

  return db;
}

/**
 * Returns the active Db instance (or null if not connected).
 */
function getDb() {
  return db;
}

/**
 * Returns the active MongoClient instance (needed later for transactions).
 */
function getClient() {
  return client;
}

/**
 * Gracefully closes the MongoDB connection.
 */
async function closeDatabase() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = {
  connectToDatabase,
  getDb,
  getClient,
  closeDatabase,
};
