// Location-based machine visibility.
//
// Every non-admin dashboard account works for ONE location, assigned on the
// Dashboard Users page (WN_HIK_DashboardUsers.LocationId): it sees and uses
// only that location's machines. An account with no location assigned falls
// back to every machine outside ADMIN_ONLY_LOCATION_IDS (default: 4, the F-7
// 2nd Floor site). Admin accounts are never limited.
//
// Hidden machines are invisible and unusable: getAllDevices() leaves them out
// and getDeviceById() returns null (so routes answer 404), which covers every
// list, picker and machine action in one place.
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

const EVERYTHING = { restricted: false, locationId: null };

// Location + status of a login, read from the DB (sessions are stateless, so
// a changed assignment must not wait for the next sign-in). Cached briefly.
const SCOPE_TTL = 15000;
const _accounts = new Map(); // username (lower case) -> { at, row }
export function forgetAccountScope(username) { _accounts.delete(String(username || '').toLowerCase()); }
async function accountRow(username) {
  const key = String(username || '').toLowerCase();
  const hit = _accounts.get(key);
  if (hit && Date.now() - hit.at < SCOPE_TTL) return hit.row;
  const { getRow } = await import('./db.js');
  const row = (await getRow('SELECT Status AS status, LocationId AS location_id FROM dbo.WN_HIK_DashboardUsers WHERE Username = ?', [String(username || '')])) || null;
  _accounts.set(key, { at: Date.now(), row });
  return row;
}

// Express middleware — mount after requireAuth. Fails closed: if the account
// cannot be read, the request is refused rather than run with wider access.
export async function scopeMiddleware(req, res, next) {
  if ((req.auth?.role || 'user') === 'admin') return als.run(EVERYTHING, next);
  let row;
  try { row = await accountRow(req.auth?.username); }
  catch { return res.status(503).json({ ok: false, error: 'Could not check your account’s location — please try again.' }); }
  if (!row || Number(row.status) === 0) return res.status(401).json({ error: 'This account is disabled or no longer exists.' });
  als.run({ restricted: true, locationId: row.location_id == null ? null : Number(row.location_id) }, next);
}

export function currentScope() { return als.getStore() || EVERYTHING; }

// May this scope use a machine at this location?
export function scopeAllows(scope, locationId) {
  if (!scope?.restricted) return true;
  if (scope.locationId != null) return Number(locationId) === scope.locationId;
  return !ADMIN_ONLY_LOCATIONS.includes(Number(locationId));
}

export function isRestricted() {
  const s = currentScope();
  return s.restricted && (s.locationId != null || ADMIN_ONLY_LOCATIONS.length > 0);
}

export function isHiddenDevice(dev) {
  return !!dev && !scopeAllows(currentScope(), dev.location_id);
}

// SQL condition matching the machines hidden from this scope (alias hd).
// Only integers are ever interpolated.
function hiddenCondition() {
  const { locationId } = currentScope();
  return locationId != null
    ? `(hd.LocationId IS NULL OR hd.LocationId <> ${Number(locationId)})`
    : `hd.LocationId IN (${ADMIN_ONLY_LOCATIONS.join(',')})`;
}

// Run fn with full fleet visibility (maintenance passes started by a request).
export function asSystem(fn) {
  return als.run(EVERYTHING, fn);
}

// SQL fragment excluding rows tied to hidden machines, for queries that read
// device-linked tables directly. `col` is the device-id column, e.g.
// 'device_id' or 'l.Device_id'. Empty for admins / system scope.
export function hiddenDevSql(col) {
  if (!isRestricted()) return '';
  return ` AND NOT EXISTS (SELECT 1 FROM dbo.WN_HIK_Devices hd WHERE hd.Id = ${col} AND ${hiddenCondition()})`;
}

// SQL fragment limiting a table that carries its own LocationId (bookings'
// spaces) to the account's location. Empty when no location is assigned.
export function ownLocationSql(col) {
  const { restricted, locationId } = currentScope();
  return restricted && locationId != null ? ` AND ${col} = ${Number(locationId)}` : '';
}

// Drop rows tied to hidden machines from an already-fetched list (for
// stored-procedure results that can't take a WHERE fragment). No-op for
// admins / system scope.
export async function dropHiddenRows(rows, key = 'device_id') {
  if (!isRestricted() || !Array.isArray(rows) || !rows.length) return rows;
  const hidden = await hiddenDeviceIds();
  return rows.filter((r) => !hidden.has(Number(r?.[key])));
}

// Ids of the machines this scope may not use (empty for admins).
export async function hiddenDeviceIds() {
  if (!isRestricted()) return new Set();
  const { getRows } = await import('./db.js');
  return new Set((await getRows(`SELECT hd.Id FROM dbo.WN_HIK_Devices hd WHERE ${hiddenCondition()}`)).map((r) => Number(r.Id)));
}

// Keep only the "<employee #>||<name>" entries of people on these rosters.
export function onlyPeopleOn(map, users) {
  if (!map || !isRestricted()) return map;
  const keys = new Set(users.map((u) => `${u.employeeNo}||${String(u.name || '').trim().toLowerCase()}`));
  return Object.fromEntries(Object.entries(map).filter(([k]) => keys.has(k)));
}
