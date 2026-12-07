import { query, transaction } from '../db/index.js';
import { sendWebPush } from './webPushService.js';

export const REMINDER_TIMEZONE = 'Asia/Kolkata';

export const REMINDER_DEFINITIONS = Object.freeze({
  CHECK_IN_REMINDER: {
    type: 'CHECK_IN_REMINDER',
    hour: 11,
    minute: 0,
    prefColumn: 'check_in_reminder',
    title: 'KNOOVIQ — Check-In Reminder',
    message: 'Good morning! Your office shift has started. Please check in and mark your attendance.',
    targetUrl: '/?tab=dashboard&action=check-in',
  },
  BREAK_REMINDER: {
    type: 'BREAK_REMINDER',
    hour: 14,
    minute: 0,
    prefColumn: 'break_reminder',
    title: 'KNOOVIQ — Break Reminder',
    message: "It's time for your break! Please start your break and update your break status.",
    targetUrl: '/?tab=dashboard&action=break',
  },
  CHECK_OUT_REMINDER: {
    type: 'CHECK_OUT_REMINDER',
    hour: 20,
    minute: 0,
    prefColumn: 'check_out_reminder',
    title: 'KNOOVIQ — Check-Out Reminder',
    message: 'Your office shift is ending. Please complete your office check-out.',
    targetUrl: '/?tab=dashboard&action=check-out',
  },
});

const REMINDER_ADVISORY_LOCK_KEY = 884201;

/**
 * Extract date/time parts strictly in Asia/Kolkata timezone.
 */
export function getIstParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: REMINDER_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour === '24' ? 0 : parts.hour);
  const minute = Number(parts.minute);
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    workDate: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    dayOfWeek: weekdayMap[parts.weekday] ?? 0,
  };
}

/**
 * Returns the reminder type due at the given IST timestamp (11:00–11:59, 14:00–14:59, 20:00–20:59),
 * or null on Sundays or outside scheduled reminder hours.
 * Duplicate delivery is prevented atomically by UNIQUE(employee_id, work_date, reminder_type).
 */
export function getDueReminderType(date = new Date()) {
  const { hour, dayOfWeek } = getIstParts(date);
  if (dayOfWeek === 0) return null; // Sunday weekly off
  if (hour === 11) return 'CHECK_IN_REMINDER';
  if (hour === 14) return 'BREAK_REMINDER';
  if (hour === 20) return 'CHECK_OUT_REMINDER';
  return null;
}

/**
 * Pure eligibility evaluator: enforces strict EMPLOYEE-only role restriction,
 * preference toggles, and live attendance status checks.
 */
export function evaluateEmployeeReminderEligibility({
  role,
  isActive = true,
  canRecordAttendance = true,
  attendanceEnabled = true,
  preferenceEnabled = true,
  reminderTypeEnabled = true,
  onApprovedLeaveOrHoliday = false,
  alreadySentToday = false,
  attendance = null,
  hasStartedBreak = false,
  reminderType,
}) {
  // STRICT ROLE RESTRICTION: Exclusively Employee accounts
  if (role !== 'EMPLOYEE') {
    return { eligible: false, reason: 'ROLE_EXCLUDED' };
  }
  if (!isActive || !canRecordAttendance || !attendanceEnabled) {
    return { eligible: false, reason: 'ACCOUNT_NOT_ELIGIBLE' };
  }
  if (!preferenceEnabled || !reminderTypeEnabled) {
    return { eligible: false, reason: 'PREFERENCE_DISABLED' };
  }
  if (onApprovedLeaveOrHoliday) {
    return { eligible: false, reason: 'ON_APPROVED_LEAVE_OR_HOLIDAY' };
  }
  if (alreadySentToday) {
    return { eligible: false, reason: 'ALREADY_SENT' };
  }

  const state = attendance?.current_state || 'NOT_CHECKED_IN';

  if (reminderType === 'CHECK_IN_REMINDER') {
    const hasCheckedIn = Boolean(attendance?.check_in) || ['CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT'].includes(state);
    return hasCheckedIn
      ? { eligible: false, reason: 'ALREADY_CHECKED_IN' }
      : { eligible: true, reason: 'DUE' };
  }

  if (reminderType === 'BREAK_REMINDER') {
    const breakAlreadyStarted = Boolean(hasStartedBreak) || state === 'ON_BREAK' || state === 'CHECKED_OUT';
    return breakAlreadyStarted
      ? { eligible: false, reason: 'BREAK_ALREADY_STARTED_OR_ENDED' }
      : { eligible: true, reason: 'DUE' };
  }

  if (reminderType === 'CHECK_OUT_REMINDER') {
    const hasCheckedOut = Boolean(attendance?.check_out) || state === 'CHECKED_OUT';
    return hasCheckedOut
      ? { eligible: false, reason: 'ALREADY_CHECKED_OUT' }
      : { eligible: true, reason: 'DUE' };
  }

  return { eligible: false, reason: 'UNKNOWN_REMINDER_TYPE' };
}

/**
 * Runs a scheduled reminder batch for a specific reminderType (CHECK_IN_REMINDER | BREAK_REMINDER | CHECK_OUT_REMINDER).
 * Safe to invoke repeatedly: uses advisory lock + UNIQUE(employee_id, work_date, reminder_type) to prevent duplicates.
 */
export async function runEmployeeReminderBatch(reminderType, { now = new Date(), pushSender = sendWebPush } = {}) {
  const spec = REMINDER_DEFINITIONS[reminderType];
  if (!spec) throw new Error(`Unknown reminder type: ${reminderType}`);

  const { workDate, dayOfWeek } = getIstParts(now);
  const summary = { workDate, reminderType, sent: 0, skipped: 0, failed: 0 };

  if (dayOfWeek === 0) {
    return { ...summary, skippedReason: 'SUNDAY' };
  }

  // Skip configured company holidays
  const holidayRes = await query('SELECT 1 FROM holidays WHERE holiday_date = $1 LIMIT 1', [workDate]);
  if (holidayRes.rows.length > 0) {
    return { ...summary, skippedReason: 'COMPANY_HOLIDAY' };
  }

  // Acquire session-level advisory lock so concurrent instances do not overlap
  const lockRes = await query('SELECT pg_try_advisory_lock($1) AS locked', [REMINDER_ADVISORY_LOCK_KEY]);
  if (!lockRes.rows[0]?.locked) {
    return { ...summary, skippedReason: 'LOCK_BUSY' };
  }

  try {
    // Query ONLY active EMPLOYEE accounts (never HR_ADMIN or SUPER_ADMIN)
    const candidates = (await query(
      `SELECT
         e.id,
         e.role,
         e.is_active,
         e.can_record_attendance,
         e.attendance_enabled,
         COALESCE(p.enabled, TRUE) AS pref_enabled,
         COALESCE(p.${spec.prefColumn}, TRUE) AS pref_type_enabled,
         a.id AS attendance_id,
         a.current_state,
         a.check_in,
         a.check_out,
         EXISTS (
           SELECT 1 FROM attendance_breaks ab WHERE ab.attendance_id = a.id
         ) AS has_started_break,
         EXISTS (
           SELECT 1 FROM requests r
           WHERE r.employee_id = e.id
             AND r.status = 'APPROVED'
             AND r.request_type IN ('LEAVE', 'HOLIDAY')
             AND $1::date BETWEEN r.start_date AND r.end_date
         ) AS on_approved_leave,
         EXISTS (
           SELECT 1 FROM employee_notification_logs l
           WHERE l.employee_id = e.id AND l.work_date = $1::date AND l.reminder_type = $2
         ) AS already_logged
       FROM employees e
       LEFT JOIN employee_notification_preferences p ON p.employee_id = e.id
       LEFT JOIN attendances a ON a.employee_id = e.id AND a.work_date = $1::date
       WHERE e.role = 'EMPLOYEE' AND e.is_active = TRUE`,
      [workDate, reminderType]
    )).rows;

    for (const row of candidates) {
      const check = evaluateEmployeeReminderEligibility({
        role: row.role,
        isActive: row.is_active,
        canRecordAttendance: row.can_record_attendance,
        attendanceEnabled: row.attendance_enabled,
        preferenceEnabled: row.pref_enabled,
        reminderTypeEnabled: row.pref_type_enabled,
        onApprovedLeaveOrHoliday: row.on_approved_leave,
        alreadySentToday: row.already_logged,
        attendance: row.attendance_id
          ? { current_state: row.current_state, check_in: row.check_in, check_out: row.check_out }
          : null,
        hasStartedBreak: row.has_started_break,
        reminderType,
      });

      if (!check.eligible) {
        summary.skipped += 1;
        continue;
      }

      // Reserve unique delivery log row atomically (DB-level duplicate prevention)
      const logInsert = await query(
        `INSERT INTO employee_notification_logs
           (employee_id, work_date, reminder_type, status, attempts, channel, title, message, target_url)
         VALUES ($1, $2::date, $3, 'PENDING', 0, 'WEB_PUSH', $4, $5, $6)
         ON CONFLICT (employee_id, work_date, reminder_type) DO NOTHING
         RETURNING id`,
        [row.id, workDate, reminderType, spec.title, spec.message, spec.targetUrl]
      );

      if (!logInsert.rows.length) {
        summary.skipped += 1;
        continue;
      }
      const logId = logInsert.rows[0].id;

      // Always deliver in-app notification record for the employee
      await query(
        `INSERT INTO notifications (recipient_id, title, message, category)
         VALUES ($1, $2, $3, 'ATTENDANCE')`,
        [row.id, spec.title, spec.message]
      );

      // Deliver native Web Push to all active subscribed devices for this employee
      const subs = (await query(
        `SELECT id, endpoint, p256dh, auth
         FROM push_subscriptions
         WHERE employee_id = $1 AND is_active = TRUE`,
        [row.id]
      )).rows;

      let pushSucceeded = false;
      let totalAttempts = 0;
      let lastError = null;

      if (subs.length > 0) {
        const pushPayload = {
          title: spec.title,
          body: spec.message,
          url: spec.targetUrl,
          tag: `knooviq-${reminderType.toLowerCase()}-${workDate}`,
          reminderType,
        };

        for (const sub of subs) {
          const delivery = await pushSender(sub, pushPayload);
          totalAttempts += delivery.attempts || 1;
          if (delivery.ok) {
            pushSucceeded = true;
            await query('UPDATE push_subscriptions SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1', [sub.id]);
          } else {
            lastError = delivery.error || 'Push delivery failed';
            if (delivery.expired) {
              await query('UPDATE push_subscriptions SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [sub.id]);
            }
          }
        }
      }

      const finalStatus = subs.length === 0 || pushSucceeded ? 'SENT' : 'FAILED';
      const channel = pushSucceeded ? 'WEB_PUSH' : 'IN_APP';
      await query(
        `UPDATE employee_notification_logs
         SET status = $1,
             attempts = $2,
             channel = $3,
             last_error = $4,
             sent_at = CASE WHEN $1 = 'SENT' THEN CURRENT_TIMESTAMP ELSE NULL END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5`,
        [finalStatus, Math.max(1, totalAttempts), channel, finalStatus === 'SENT' ? null : lastError, logId]
      );

      if (finalStatus === 'SENT') summary.sent += 1;
      else summary.failed += 1;
    }

    return summary;
  } finally {
    await query('SELECT pg_advisory_unlock($1)', [REMINDER_ADVISORY_LOCK_KEY]).catch(() => {});
  }
}

let schedulerTimer = null;

/**
 * Starts the backend Asia/Kolkata reminder scheduler (runs immediately on boot, then every 30 seconds).
 */
export function startEmployeeReminderScheduler() {
  if (schedulerTimer) return schedulerTimer;
  const tick = async () => {
    try {
      const dueType = getDueReminderType(new Date());
      if (!dueType) return;
      const result = await runEmployeeReminderBatch(dueType);
      if (result.sent > 0 || result.failed > 0) {
        console.log(`[EmployeeReminderScheduler] ${dueType} (${result.workDate}): sent=${result.sent}, skipped=${result.skipped}, failed=${result.failed}`);
      }
    } catch (err) {
      console.error('[EmployeeReminderScheduler] Tick failed:', err.message);
    }
  };

  void tick();
  schedulerTimer = setInterval(tick, 30_000);
  schedulerTimer.unref?.();
  return schedulerTimer;
}

export function stopEmployeeReminderScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
