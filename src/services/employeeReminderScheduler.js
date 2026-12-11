import { query } from '../db/index.js';
import { sendWebPush } from './webPushService.js';

export const REMINDER_TIMEZONE = 'Asia/Kolkata';
export const REMINDER_GRACE_MINUTES = 5;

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
  BREAK_COMPLETE_REMINDER: {
    type: 'BREAK_COMPLETE_REMINDER',
    hour: 14,
    minute: 30,
    prefColumn: 'break_complete_reminder',
    title: 'KNOOVIQ — Break Complete Reminder',
    message: 'Your break is over! Please end your break and resume work.',
    targetUrl: '/?tab=dashboard&action=break-complete',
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

export const MAX_DELIVERY_BATCH_ATTEMPTS = 3;
export const RETRY_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Decides whether an existing delivery log is already handled.
 * SENT/SKIPPED are final. FAILED (or a PENDING row left by a crash) is retried
 * with a 5-minute backoff, up to 3 delivery batches in total.
 */
export function isLogHandled(log, now = new Date()) {
  if (!log || !log.status) return false;
  if (log.status === 'SENT' || log.status === 'SKIPPED') return true;
  if ((log.attempts || 0) >= MAX_DELIVERY_BATCH_ATTEMPTS) return true;
  const updatedMs = log.updated_at ? new Date(log.updated_at).getTime() : 0;
  return now.getTime() - updatedMs < RETRY_BACKOFF_MS;
}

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
 * Returns the reminder type due at the given IST timestamp, or null.
 * Accurate match: scheduled minute within a small grace window (default 5 min) so
 * reminders fire on time and survive brief restarts, but never late. Sundays skipped.
 * Duplicate delivery is prevented atomically by UNIQUE(employee_id, work_date, reminder_type).
 */
export function getDueReminderType(date = new Date(), graceMinutes = REMINDER_GRACE_MINUTES) {
  const { hour, minute, dayOfWeek } = getIstParts(date);
  if (dayOfWeek === 0) return null; // Sunday weekly off
  for (const spec of Object.values(REMINDER_DEFINITIONS)) {
    if (hour === spec.hour && minute >= spec.minute && minute < spec.minute + graceMinutes) {
      return spec.type;
    }
  }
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

  if (reminderType === 'BREAK_COMPLETE_REMINDER') {
    if (state === 'ON_BREAK') return { eligible: true, reason: 'DUE' };
    return { eligible: false, reason: 'BREAK_ALREADY_ENDED_OR_NOT_ON_BREAK' };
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
 * Safe to invoke repeatedly: the UNIQUE(employee_id, work_date, reminder_type) log row is claimed atomically,
 * so overlapping instances can never double-send. FAILED deliveries are retried (backoff + max attempts).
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

  // No session advisory lock: it is unsafe with pooled connections (lock and unlock can land on
  // different sessions). Concurrent instances are made safe by the UNIQUE log row + atomic claim below.
  {
    // Query ONLY active EMPLOYEE accounts (never HR_ADMIN or SUPER_ADMIN)
    const candidates = (await query(
      `SELECT
         e.id,
         e.role,
         e.is_active,
         e.can_record_attendance,
         e.attendance_enabled,
         COALESCE(p.enabled, TRUE) AS pref_enabled,
         CASE $2
           WHEN 'CHECK_IN_REMINDER' THEN COALESCE(p.check_in_reminder, TRUE)
           WHEN 'BREAK_REMINDER' THEN COALESCE(p.break_reminder, TRUE)
           WHEN 'BREAK_COMPLETE_REMINDER' THEN COALESCE(p.break_complete_reminder, TRUE)
           WHEN 'CHECK_OUT_REMINDER' THEN COALESCE(p.check_out_reminder, TRUE)
           ELSE TRUE
         END AS pref_type_enabled,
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
         lg.id AS log_id,
         lg.status AS log_status,
         lg.attempts AS log_attempts,
         lg.updated_at AS log_updated_at
       FROM employees e
       LEFT JOIN employee_notification_preferences p ON p.employee_id = e.id
       LEFT JOIN attendances a ON a.employee_id = e.id AND a.work_date = $1::date
       LEFT JOIN employee_notification_logs lg
         ON lg.employee_id = e.id AND lg.work_date = $1::date AND lg.reminder_type = $2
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
        alreadySentToday: isLogHandled(
          row.log_id ? { status: row.log_status, attempts: row.log_attempts, updated_at: row.log_updated_at } : null,
          now
        ),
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

      // Atomically claim the delivery log row (DB-level duplicate prevention across instances)
      const isRetry = Boolean(row.log_id);
      let claim;
      if (isRetry) {
        // Retry of a FAILED / stale PENDING row: only one instance can win this conditional update
        claim = await query(
          `UPDATE employee_notification_logs
           SET status = 'PENDING', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND status IN ('FAILED', 'PENDING') AND attempts < $2
             AND updated_at < CURRENT_TIMESTAMP - ($3 || ' milliseconds')::interval
           RETURNING id`,
          [row.log_id, MAX_DELIVERY_BATCH_ATTEMPTS, String(RETRY_BACKOFF_MS)]
        );
      } else {
        claim = await query(
          `INSERT INTO employee_notification_logs
             (employee_id, work_date, reminder_type, status, attempts, channel, title, message, target_url)
           VALUES ($1, $2::date, $3, 'PENDING', 1, 'WEB_PUSH', $4, $5, $6)
           ON CONFLICT (employee_id, work_date, reminder_type) DO NOTHING
           RETURNING id`,
          [row.id, workDate, reminderType, spec.title, spec.message, spec.targetUrl]
        );
      }

      if (!claim.rows.length) {
        summary.skipped += 1;
        continue;
      }
      const logId = claim.rows[0].id;

      // In-app notification is created once (first attempt only) so retries never duplicate it
      if (!isRetry) {
        await query(
          `INSERT INTO notifications (recipient_id, title, message, category)
           VALUES ($1, $2, $3, 'ATTENDANCE')`,
          [row.id, spec.title, spec.message]
        );
      }

      // Deliver native Web Push to all active subscribed devices for this employee
      const subs = (await query(
        `SELECT id, endpoint, p256dh, auth
         FROM push_subscriptions
         WHERE employee_id = $1 AND is_active = TRUE`,
        [row.id]
      )).rows;

      let pushSucceeded = false;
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

      // No subscribed device -> the in-app notification already delivered it (SENT, channel IN_APP).
      const finalStatus = subs.length === 0 || pushSucceeded ? 'SENT' : 'FAILED';
      const channel = pushSucceeded ? 'WEB_PUSH' : 'IN_APP';
      await query(
        `UPDATE employee_notification_logs
         SET status = $1::varchar,
             channel = $2,
             last_error = $3,
             sent_at = CASE WHEN $1::varchar = 'SENT' THEN CURRENT_TIMESTAMP ELSE NULL END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [finalStatus, channel, finalStatus === 'SENT' ? null : lastError, logId]
      );

      if (finalStatus === 'SENT') summary.sent += 1;
      else summary.failed += 1;
    }

    return summary;
  }
}

let schedulerTimer = null;
let tickRunning = false;

/**
 * Starts the backend Asia/Kolkata reminder scheduler (runs immediately on boot, then every 30 seconds).
 * Accurate IST match (scheduled minute + grace window) with in-process overlap guard.
 */
export function startEmployeeReminderScheduler() {
  if (schedulerTimer) return schedulerTimer;
  const tick = async () => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const now = new Date();
      const dueType = getDueReminderType(now);
      if (!dueType) return;
      const result = await runEmployeeReminderBatch(dueType, { now });
      if (result.sent > 0 || result.failed > 0) {
        console.log(`[EmployeeReminderScheduler] ${dueType} (${result.workDate} IST): sent=${result.sent}, skipped=${result.skipped}, failed=${result.failed}`);
      }
    } catch (err) {
      console.error('[EmployeeReminderScheduler] Tick failed:', err.message);
    } finally {
      tickRunning = false;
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
