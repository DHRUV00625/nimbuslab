const jwt = require('jsonwebtoken');

/**
 * Reads JWT_SECRET from environment variables.
 */
function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is not set');
  }
  return secret;
}

/**
 * Signs a JWT containing user identity, role, and tenantId.
 */
function signToken(user) {
  return jwt.sign(
    {
      sub: String(user._id),
      username: user.username,
      role: user.role,
      tenantId: user.tenantId,
    },
    getJwtSecret(),
    { expiresIn: '12h' }
  );
}

/**
 * Express middleware: verifies Bearer JWT and populates req.user.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  const token = header.slice(7).trim();
  try {
    const payload = jwt.verify(token, getJwtSecret());
    req.user = {
      id: payload.sub,
      username: payload.username,
      role: payload.role,
      tenantId: payload.tenantId,
    };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/**
 * Express middleware: restricts route to admin role only.
 */
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  return next();
}

module.exports = {
  signToken,
  requireAuth,
  requireAdmin,
};
