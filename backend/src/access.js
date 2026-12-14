// Location-based machine visibility.
//
// Machines whose LocationId is in ADMIN_ONLY_LOCATION_IDS (default: 4, the
// F-7 2nd Floor site) exist only for dashboard ADMIN accounts. For any other
// signed-in account they are invisible and unusable: getAllDevices() leaves
// them out and getDeviceById() returns null (so routes answer 404), which
// covers every list, picker and machine action in one place.
//
// The scope is carried per request with AsyncLocalStorage. Code that runs
// with no request scope (the background scheduler, Vercel cron, the external
// booking API) is unrestricted, and request handlers that trigger fleet
// maintenance wrap it in asSystem() so a reception login never narrows it.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

export const ADMIN_ONLY_LOCATIONS = String(process.env.ADMIN_ONLY_LOCATION_IDS ?? '4')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0);

// Express middleware — mount after requireAuth.
export function scopeMiddleware(req, res, next) {
  als.run({ restricted: (req.auth?.role || 'user') !== 'admin' }, next);
}

export function isRestricted() {
  return !!als.getStore()?.restricted && ADMIN_ONLY_LOCATIONS.length > 0;
}

export function isHiddenDevice(dev) {
  return !!dev && ADMIN_ONLY_LOCATIONS.includes(Number(dev.location_id));
}

// Run fn with full fleet visibility (maintenance passes started by a request).
export function asSystem(fn) {
  return als.run({ restricted: false }, fn);
}

// SQL fragment excluding rows tied to admin-only machines, for queries that
// read device-linked tables directly. `col` is the device-id column, e.g.
// 'device_id' or 'l.Device_id'. Empty for admins / system scope.
export function hiddenDevSql(col) {
  if (!isRestricted()) return '';
  return ` AND NOT EXISTS (SELECT 1 FROM dbo.WN_HIK_Devices hd WHERE hd.Id = ${col} AND hd.LocationId IN (${ADMIN_ONLY_LOCATIONS.join(',')}))`;
}

// Drop rows tied to admin-only machines from an already-fetched list (for
// stored-procedure results that can't take a WHERE fragment). No-op for
// admins / system scope.
export async function dropHiddenRows(rows, key = 'device_id') {
  if (!isRestricted() || !Array.isArray(rows) || !rows.length) return rows;
  const { getRows } = await import('./db.js');
  const hidden = new Set((await getRows(
    `SELECT Id FROM dbo.WN_HIK_Devices WHERE LocationId IN (${ADMIN_ONLY_LOCATIONS.join(',')})`
  )).map((r) => Number(r.Id)));
  return rows.filter((r) => !hidden.has(Number(r?.[key])));
}
