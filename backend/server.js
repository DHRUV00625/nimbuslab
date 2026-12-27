require('dotenv').config();
const express = require('express');
const cors = require('cors');
const config = require('./config');
const { connectToDatabase } = require('./db');
const { router: apiRouter } = require('./routes');

const app = express();
const PORT = process.env.PORT || 3000;

// Allow requests from FRONTEND_URL in production, or local dev origins when unset
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map((origin) => origin.trim())
  : ['http://localhost:5500', 'http://127.0.0.1:5500', 'http://localhost:3000'];

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser clients (curl, Render health checks) with no Origin header
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
  })
);

app.use(express.json());

/**
 * Mandatory hackathon health check endpoint.
 * Returns roll number, problem number, and first 7 chars of RENDER_GIT_COMMIT (or "local").
 */
app.get('/health', (req, res) => {
  const commit = process.env.RENDER_GIT_COMMIT
    ? process.env.RENDER_GIT_COMMIT.slice(0, 7)
    : 'local';

  res.json({
    roll_no: config.ROLL_NO,
    problem: config.PROBLEM,
    commit,
  });
});

app.use('/api', apiRouter);

// Global error handler returning clean JSON responses
app.use((err, req, res, next) => {
  console.error(err);
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  return res.status(500).json({ error: err.message || 'Internal server error' });
});

async function startServer() {
  try {
    await connectToDatabase();
    app.listen(PORT, () => {
      console.log(`NimbusLab backend listening on port ${PORT}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  }
}

startServer();
