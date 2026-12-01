import dotenv from 'dotenv';
import { pathToFileURL } from 'node:url';
import { transaction, pool, query } from './index.js';

dotenv.config({ path: new URL('../../.env', import.meta.url) });

const CLEAR_TABLES_IN_ORDER = [
  'attendance_breaks',
  'attendances',
  'application_audit_log',
  'requests',
  'notification_reads',
  'notifications',
  'payment_transactions',
  'salary_payments',
  'payroll_approvals',
  'payroll_records',
  'payroll_periods',
  'payroll_audit_logs',
  'payment_webhook_logs',
  'employee_salary_history',
];

const KEEP_TABLES = [
  'employees',
  'departments',
  'office_locations',
  'holidays',
  'company_assets',
  'employee_salaries',
  'employee_bank_accounts',
  'payment_provider_settings',
];

export async function resetEmployeeActivityData() {
  const deleted = {};

  await transaction(async (client) => {
    for (const table of CLEAR_TABLES_IN_ORDER) {
      const res = await client.query(`DELETE FROM ${table}`);
      deleted[table] = res.rowCount;
    }

    // Clear activity audit logs while preserving internal schema migration markers
    const auditRes = await client.query(
      `DELETE FROM admin_audit_log WHERE action NOT IN ('MIGRATE_ACCURACY_75', 'MIGRATE_ACCURACY_OPT_IN')`
    );
    deleted.admin_audit_log = auditRes.rowCount;
  });

  const preserved = {};
  for (const table of KEEP_TABLES) {
    const res = await query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    preserved[table] = res.rows[0].count;
  }

  return { deleted, preserved };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  resetEmployeeActivityData()
    .then(({ deleted, preserved }) => {
      console.log('=== Cleared Activity & Excel Report Data ===');
      for (const [table, count] of Object.entries(deleted)) {
        console.log(`  ${table}: deleted ${count} row(s)`);
      }
      console.log('=== Preserved Accounts & Company Setup ===');
      for (const [table, count] of Object.entries(preserved)) {
        console.log(`  ${table}: ${count} row(s) kept`);
      }
    })
    .catch((err) => {
      console.error('Reset failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
