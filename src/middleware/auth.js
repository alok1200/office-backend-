import { query } from '../db/index.js';
import { getSession, sessionExpiryForRole } from '../utils/security.js';

/**
 * Authentication Middleware: Verifies signed JWT Bearer token and loads active user
 */
export async function authenticateUser(req, res, next) {
  try {
    let session = null;

    // 1. Check Bearer JWT Token
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      session = getSession(token);
    }
    if (!session?.userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Invalid or expired JWT token. Please sign in.'
      });
    }
    let user = null;
    const result = await query(`
      SELECT * FROM employees
      WHERE id = $1 AND is_active = true AND auth_version = $2
        AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE token_id = $3)
    `, [session.userId, session.authVersion, session.jti]);
    if (result.rows.length > 0) {
      user = result.rows[0];
    }
    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: This session is no longer valid. Please sign in.'
      });
    }
    const expiresAt = sessionExpiryForRole(session, user.role);
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      return res.status(401).json({
        success: false,
        error: 'Your session has expired. Please sign in again.'
      });
    }
    req.auth = { ...session, expiresAt };
    req.user = user;
    next();
  } catch (err) {
    console.error('Authentication error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Authentication service unavailable. Please try again.'
    });
  }
}

/**
 * RBAC Middleware: Require one of allowed roles
 */
export function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required'
      });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden: Access restricted. Role '${req.user.role}' lacks permission for this action.`
      });
    }
    next();
  };
}

/**
 * RBAC Enforcement: Explicitly block HR Admin and Employee from performing privileged decisions or edits
 */
export function disallowHRDecisions(req, res, next) {
  if (req.user && req.user.role === 'HR_ADMIN') {
    return res.status(403).json({
      success: false,
      error: 'Forbidden: HR Admin is strictly a read-only role for company-wide management. Request approval/rejection is reserved for Super Admin (later phase).'
    });
  }
  next();
}
