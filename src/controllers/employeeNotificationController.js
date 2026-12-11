import { query } from '../db/index.js';
import { getVapidConfig, validatePushSubscriptionInput } from '../services/webPushService.js';

function assertEmployeeRole(req, res) {
  if (!req.user || req.user.role !== 'EMPLOYEE') {
    res.status(403).json({
      success: false,
      error: 'Automated attendance reminders are available exclusively for Employee accounts.',
    });
    return false;
  }
  return true;
}

export async function getVapidPublicKey(req, res) {
  if (!assertEmployeeRole(req, res)) return;
  try {
    const { publicKey } = await getVapidConfig();
    res.json({ success: true, data: { publicKey } });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Could not load push configuration.' });
  }
}

export async function getMyNotificationPreferences(req, res) {
  if (!assertEmployeeRole(req, res)) return;
  try {
    const [prefRes, subRes] = await Promise.all([
      query(
        `SELECT enabled, check_in_reminder, break_reminder, break_complete_reminder, check_out_reminder, updated_at
         FROM employee_notification_preferences
         WHERE employee_id = $1`,
        [req.user.id]
      ),
      query(
        `SELECT COUNT(*)::int AS active_subscriptions
         FROM push_subscriptions
         WHERE employee_id = $1 AND is_active = TRUE`,
        [req.user.id]
      ),
    ]);

    const pref = prefRes.rows[0] || {
      enabled: true,
      check_in_reminder: true,
      break_reminder: true,
      break_complete_reminder: true,
      check_out_reminder: true,
      updated_at: null,
    };

    res.json({
      success: true,
      data: {
        ...pref,
        active_subscriptions: subRes.rows[0]?.active_subscriptions || 0,
      },
    });
  } catch {
    res.status(500).json({ success: false, error: 'Could not load notification preferences.' });
  }
}

export async function updateMyNotificationPreferences(req, res) {
  if (!assertEmployeeRole(req, res)) return;
  try {
    const body = req.body || {};
    const existing = (await query(
      `SELECT enabled, check_in_reminder, break_reminder, break_complete_reminder, check_out_reminder
       FROM employee_notification_preferences
       WHERE employee_id = $1`,
      [req.user.id]
    )).rows[0] || {
      enabled: true,
      check_in_reminder: true,
      break_reminder: true,
      break_complete_reminder: true,
      check_out_reminder: true,
    };

    const next = {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
      check_in_reminder: typeof body.check_in_reminder === 'boolean' ? body.check_in_reminder : existing.check_in_reminder,
      break_reminder: typeof body.break_reminder === 'boolean' ? body.break_reminder : existing.break_reminder,
      break_complete_reminder: typeof body.break_complete_reminder === 'boolean' ? body.break_complete_reminder : existing.break_complete_reminder,
      check_out_reminder: typeof body.check_out_reminder === 'boolean' ? body.check_out_reminder : existing.check_out_reminder,
    };

    const saved = (await query(
      `INSERT INTO employee_notification_preferences
         (employee_id, enabled, check_in_reminder, break_reminder, break_complete_reminder, check_out_reminder, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (employee_id)
       DO UPDATE SET
         enabled = EXCLUDED.enabled,
         check_in_reminder = EXCLUDED.check_in_reminder,
         break_reminder = EXCLUDED.break_reminder,
         break_complete_reminder = EXCLUDED.break_complete_reminder,
         check_out_reminder = EXCLUDED.check_out_reminder,
         updated_at = CURRENT_TIMESTAMP
       RETURNING enabled, check_in_reminder, break_reminder, break_complete_reminder, check_out_reminder, updated_at`,
      [req.user.id, next.enabled, next.check_in_reminder, next.break_reminder, next.break_complete_reminder, next.check_out_reminder]
    )).rows[0];

    res.json({
      success: true,
      message: saved.enabled ? 'Daily attendance reminders enabled.' : 'Daily attendance reminders paused.',
      data: saved,
    });
  } catch {
    res.status(500).json({ success: false, error: 'Could not update notification preferences.' });
  }
}

export async function saveMyPushSubscription(req, res) {
  if (!assertEmployeeRole(req, res)) return;
  try {
    const check = validatePushSubscriptionInput(req.body?.subscription || req.body);
    if (!check.valid) {
      return res.status(400).json({ success: false, error: check.error });
    }
    const userAgent = String(req.get('user-agent') || '').slice(0, 300) || null;

    const saved = await query(
      `INSERT INTO push_subscriptions (employee_id, endpoint, p256dh, auth, user_agent, is_active, updated_at)
       VALUES ($1, $2, $3, $4, $5, TRUE, CURRENT_TIMESTAMP)
       ON CONFLICT (endpoint)
       DO UPDATE SET
         employee_id = EXCLUDED.employee_id,
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         user_agent = EXCLUDED.user_agent,
         is_active = TRUE,
         updated_at = CURRENT_TIMESTAMP
       WHERE push_subscriptions.employee_id = EXCLUDED.employee_id
          OR (push_subscriptions.p256dh = EXCLUDED.p256dh AND push_subscriptions.auth = EXCLUDED.auth)
       RETURNING id`,
      [req.user.id, check.endpoint, check.p256dh, check.auth, userAgent]
    );
    if (!saved.rowCount) return res.status(409).json({ success: false, error: 'This device subscription could not be verified.' });

    const countRes = await query(
      'SELECT COUNT(*)::int AS active_subscriptions FROM push_subscriptions WHERE employee_id = $1 AND is_active = TRUE',
      [req.user.id]
    );

    return res.status(201).json({
      success: true,
      message: 'Push notifications activated for this device.',
      data: { active_subscriptions: countRes.rows[0]?.active_subscriptions || 1 },
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Could not save push subscription.' });
  }
}

export async function removeMyPushSubscription(req, res) {
  if (!assertEmployeeRole(req, res)) return;
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    if (!endpoint || endpoint.length > 2048) return res.status(400).json({ success: false, error: 'A device endpoint is required.' });
    await query(
      'UPDATE push_subscriptions SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE employee_id = $1 AND endpoint = $2',
      [req.user.id, endpoint]
    );
    return res.json({ success: true, message: 'Push subscription removed.' });
  } catch {
    return res.status(500).json({ success: false, error: 'Could not remove push subscription.' });
  }
}

export async function getMyPushSubscriptionStatus(req, res) {
  try {
    const endpoint = req.body?.endpoint;
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 2048) {
      return res.json({ success: true, data: { active: false } });
    }
    const result = await query(
      `SELECT 1 FROM push_subscriptions WHERE employee_id = $1 AND endpoint = $2 AND is_active = TRUE`,
      [req.user.id, endpoint]
    );
    return res.json({ success: true, data: { active: result.rowCount > 0 } });
  } catch {
    return res.status(500).json({ success: false, error: 'Could not check this device’s push registration.' });
  }
}
