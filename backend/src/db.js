// Data layer — Microsoft SQL Server (mssql/tedious).
// Tables + stored procedures are defined in db/schema_updated.sql (WN_HIK_*).
// Dates are stored as DATETIME2 and normalized back to local
// 'YYYY-MM-DDTHH:mm:ss' strings so the rest of the app is format-agnostic.
import sql from 'mssql';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRestricted, isHiddenDevice } from './access.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Connection comes exclusively from environment variables (.env locally,
// project env vars on Vercel). No credentials are hardcoded here.
for (const k of ['DB_SERVER', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) {
  if (!process.env[k]) throw new Error(`Missing required environment variable ${k} — see backend/.env.example`);
}
const config = {
  server: process.env.DB_SERVER,
  port: Number(process.env.DB_PORT) || 1433,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  // useUTC:false — DATETIME columns hold local wall-clock times (booking
  // windows, validity periods). Reading them as UTC shifted every time +5h.
  options: { encrypt: false, trustServerCertificate: true, useUTC: false },
  pool: { max: 10, min: 1, idleTimeoutMillis: 30000 },
  connectionTimeout: 15000,
  requestTimeout: 30000,
};

let pool = null;
let initPromise = null;
let _lastPoolError = 0;
let _lastPoolErrorMsg = '';

export async function initDb() {
  if (pool) return pool;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const p = await new sql.ConnectionPool(config).connect();
      p.on('error', (e) => {
        const now = Date.now();
        const msg = e.message || String(e);
        if (msg !== _lastPoolErrorMsg || now - _lastPoolError > 30000) {
          _lastPoolError = now;
          _lastPoolErrorMsg = msg;
          console.error('[db] pool error:', msg);
        }
      });
      pool = p;
      // second WAN link for failover (same port, different public IP)
      await run(`IF COL_LENGTH('dbo.WN_HIK_Devices','host2') IS NULL ALTER TABLE dbo.WN_HIK_Devices ADD host2 NVARCHAR(64) NULL`).catch(() => {});
      await ensurePendingOps();
      await ensureFpVault();
      await ensureEventsTable();
      await ensureDevCache();
      await ensureFaceVault();
      await ensureUsersTable();
      await ensureTags();
      await ensureDashUserLocation();
      await migrateFromSqliteIfEmpty();
      return pool;
    } catch (err) {
      initPromise = null;
      pool = null;
      throw err;
    }
  })();

  return initPromise;
}

// Operations aimed at a machine that was offline are queued here and replayed
// automatically when the machine comes back — so a rename/grant/delete can
// never be half-applied across the fleet again.
async function ensurePendingOps() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_PendingOps','U') IS NULL
      CREATE TABLE dbo.WN_HIK_PendingOps (
        id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_PendingOps PRIMARY KEY,
        device_id INT NOT NULL,
        op NVARCHAR(32) NOT NULL,
        employee_no NVARCHAR(32) NULL,
        payload NVARCHAR(MAX) NULL,
        attempts INT NOT NULL CONSTRAINT DF_WN_HIK_PendingOps_att DEFAULT (0),
        last_error NVARCHAR(MAX) NULL,
        created_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_PendingOps_created DEFAULT (SYSDATETIME())
      )`);
  } catch (e) {
    console.error('[db] ensurePendingOps:', e.message);
  }
}

// Shared machine-data snapshots. Serverless instances each start with an
// empty in-memory cache, so without this every page load re-scanned all
// machines over the WAN (~10-25s). One instance scans, everyone reuses.
async function ensureDevCache() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_DevCache','U') IS NULL
      CREATE TABLE dbo.WN_HIK_DevCache (
        Device_id INT NOT NULL CONSTRAINT PK_WN_HIK_DevCache PRIMARY KEY,
        Users_snapshot NVARCHAR(MAX) NULL,
        Users_UpdatedOn DATETIME2(0) NULL,
        Cards_snapshot NVARCHAR(MAX) NULL,
        Cards_UpdatedOn DATETIME2(0) NULL,
        Status INT NOT NULL CONSTRAINT DF_WN_HIK_DevCache_Status DEFAULT (1)
      )`);
  } catch (e) {
    console.error('[db] ensureDevCache:', e.message);
  }
}

// Permanent archive of door events. The machines keep only a limited event
// memory that rolls over — this table is what makes attendance history,
// date-range analytics and per-user reports possible.
async function ensureEventsTable() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_Events','U') IS NULL
      BEGIN
        CREATE TABLE dbo.WN_HIK_Events (
          id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_Events PRIMARY KEY,
          device_id INT NOT NULL,
          device_name NVARCHAR(100) NULL,
          employee_no NVARCHAR(32) NULL,
          name NVARCHAR(128) NULL,
          card_no NVARCHAR(32) NULL,
          access_event INT NULL, -- Hikvision 'minor' event-type code
          access_event_details NVARCHAR(64) NULL, -- label from WN_HIK_EventCategories
          machine_event_no BIGINT NULL,
          event_time DATETIME2(0) NOT NULL,
          created_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_Events_created DEFAULT (SYSDATETIME())
        );
        CREATE INDEX IX_WN_HIK_Events_time ON dbo.WN_HIK_Events (event_time);
        CREATE INDEX IX_WN_HIK_Events_emp ON dbo.WN_HIK_Events (employee_no, event_time);
        CREATE UNIQUE INDEX UX_WN_HIK_Events_dev_serial ON dbo.WN_HIK_Events (device_id, machine_event_no, event_time) WHERE machine_event_no IS NOT NULL;
      END`);
    // existing installs: widen the dedupe key so a factory-reset machine
    // (serials restart at 1) can't have its fresh events silently swallowed
    await run(`IF EXISTS (SELECT 1 FROM sys.indexes i
        WHERE i.name='UX_WN_HIK_Events_dev_serial' AND i.object_id=OBJECT_ID('dbo.WN_HIK_Events')
          AND (SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id=i.object_id AND ic.index_id=i.index_id)=2)
      BEGIN
        DROP INDEX UX_WN_HIK_Events_dev_serial ON dbo.WN_HIK_Events;
        CREATE UNIQUE INDEX UX_WN_HIK_Events_dev_serial ON dbo.WN_HIK_Events (device_id, machine_event_no, event_time) WHERE machine_event_no IS NOT NULL;
      END`);
    // card records mirror who actually holds the card on the machines
    await run(`IF COL_LENGTH('dbo.WN_HIK_Cards','employee_name') IS NULL ALTER TABLE dbo.WN_HIK_Cards ADD employee_name NVARCHAR(128) NULL`);

    // existing installs: 'minor' -> 'access_event_category' -> 'access_event'
    await run(`IF COL_LENGTH('dbo.WN_HIK_Events','minor') IS NOT NULL EXEC sp_rename 'dbo.WN_HIK_Events.minor', 'access_event', 'COLUMN'`);
    await run(`IF COL_LENGTH('dbo.WN_HIK_Events','access_event_category') IS NOT NULL EXEC sp_rename 'dbo.WN_HIK_Events.access_event_category', 'access_event', 'COLUMN'`);
    await run(`IF COL_LENGTH('dbo.WN_HIK_Events','access_event_details') IS NULL ALTER TABLE dbo.WN_HIK_Events ADD access_event_details NVARCHAR(64) NULL`);
    // machine_event_no rename (the filtered index must step aside first)
    await run(`IF COL_LENGTH('dbo.WN_HIK_Events','serial_no') IS NOT NULL
      BEGIN
        IF EXISTS (SELECT 1 FROM sys.indexes WHERE name='UX_WN_HIK_Events_dev_serial' AND object_id=OBJECT_ID('dbo.WN_HIK_Events'))
          DROP INDEX UX_WN_HIK_Events_dev_serial ON dbo.WN_HIK_Events;
        EXEC sp_rename 'dbo.WN_HIK_Events.serial_no', 'machine_event_no', 'COLUMN';
        CREATE UNIQUE INDEX UX_WN_HIK_Events_dev_serial ON dbo.WN_HIK_Events (device_id, machine_event_no, event_time) WHERE machine_event_no IS NOT NULL;
      END`);
    await ensureEventCategories();
  } catch (e) {
    console.error('[db] ensureEventsTable:', e.message);
  }
}

// Readable lookup for access_event codes — labels/denied flags mirror
// ACCESS_EVENT_CATEGORY_MAPPING on every start; the manually-managed
// Status column (1=active, 0=disabled — informational) is PRESERVED.
async function ensureEventCategories() {
  try {
    const { ACCESS_EVENT_CATEGORY_MAPPING } = await import('./eventCategories.js');
    await run(`IF OBJECT_ID('dbo.WN_HIK_EventCategories','U') IS NULL
      CREATE TABLE dbo.WN_HIK_EventCategories (
        Id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_EventCategories PRIMARY KEY,
        Code INT NOT NULL CONSTRAINT UQ_WN_HIK_EventCategories_Code UNIQUE,
        Label NVARCHAR(64) NOT NULL,
        Is_denied BIT NOT NULL CONSTRAINT DF_WN_HIK_EvCat_denied DEFAULT (0),
        Status INT NOT NULL CONSTRAINT DF_WN_HIK_EvCat_Status DEFAULT (1)
      )`);
    for (const [code, m] of Object.entries(ACCESS_EVENT_CATEGORY_MAPPING)) {
      await run(`MERGE dbo.WN_HIK_EventCategories AS t USING (SELECT ? AS code) s ON t.Code = s.code
        WHEN MATCHED THEN UPDATE SET Label = ?, Is_denied = ?
        WHEN NOT MATCHED THEN INSERT (Code, Label, Is_denied) VALUES (s.code, ?, ?);`,
        [Number(code), m.label, m.denied ? 1 : 0, m.label, m.denied ? 1 : 0]);
    }
    // keep the denormalized details column in step with the mapping — in
    // batches, so relabelling a common code can't hit the request timeout
    await run(`WHILE 1 = 1 BEGIN
      UPDATE TOP (10000) e SET e.access_event_details = c.Label
      FROM dbo.WN_HIK_Events e JOIN dbo.WN_HIK_EventCategories c ON c.Code = e.access_event
      WHERE e.access_event_details IS NULL OR e.access_event_details <> c.Label;
      IF @@ROWCOUNT = 0 BREAK;
    END`);
  } catch (e) {
    console.error('[db] ensureEventCategories:', e.message);
  }
}

// Fingerprint templates cannot be read back from the machines, so every
// captured template is vaulted here — that's what lets a machine that comes
// online later (or a brand-new machine) receive the person's fingerprint
// automatically, matched by employee # AND name.
async function ensureFpVault() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_FpVault','U') IS NULL
      CREATE TABLE dbo.WN_HIK_FpVault (
        id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_FpVault PRIMARY KEY,
        employee_no NVARCHAR(32) NOT NULL,
        name NVARCHAR(128) NOT NULL,
        finger_no INT NOT NULL CONSTRAINT DF_WN_HIK_FpVault_no DEFAULT (1),
        template NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_FpVault_upd DEFAULT (SYSDATETIME()),
        CONSTRAINT UQ_WN_HIK_FpVault UNIQUE (employee_no, name, finger_no)
      )`);
  } catch (e) {
    console.error('[db] ensureFpVault:', e.message);
  }
}

// Face templates ARE exportable, so the vault can be back-filled from the
// machines — after one sweep every enrolled face survives a dead machine.
async function ensureFaceVault() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_FaceVault','U') IS NULL
      CREATE TABLE dbo.WN_HIK_FaceVault (
        id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_FaceVault PRIMARY KEY,
        employee_no NVARCHAR(32) NOT NULL,
        name NVARCHAR(128) NOT NULL,
        model_data NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_FaceVault_upd DEFAULT (SYSDATETIME()),
        CONSTRAINT UQ_WN_HIK_FaceVault UNIQUE (employee_no, name)
      )`);
  } catch (e) {
    console.error('[db] ensureFaceVault:', e.message);
  }
}

// Members backup table — one row per person as seen on the machines:
// employee #, name, room(s), role and the machines they can access.
// Rebuilt automatically from the roster snapshots; the machines stay the
// live truth, this is the always-current copy.
async function ensureUsersTable() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_Users','U') IS NULL
      CREATE TABLE dbo.WN_HIK_Users (
        id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_Users PRIMARY KEY,
        employee_no NVARCHAR(32) NOT NULL,
        name NVARCHAR(128) NOT NULL,
        room NVARCHAR(256) NULL,
        role NVARCHAR(16) NOT NULL CONSTRAINT DF_WN_HIK_Users_role DEFAULT ('user'),
        machines NVARCHAR(MAX) NULL,
        machine_count INT NOT NULL CONSTRAINT DF_WN_HIK_Users_mc DEFAULT (0),
        cnic NVARCHAR(20) NULL,
        updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_Users_upd DEFAULT (SYSDATETIME()),
        CONSTRAINT UQ_WN_HIK_Users UNIQUE (employee_no, name)
      )`);
    // existing installs: add the column in place
    await run(`IF COL_LENGTH('dbo.WN_HIK_Users','cnic') IS NULL ALTER TABLE dbo.WN_HIK_Users ADD cnic NVARCHAR(20) NULL`);
    await run(`IF COL_LENGTH('dbo.WN_HIK_Users','tag_id') IS NULL ALTER TABLE dbo.WN_HIK_Users ADD tag_id INT NULL`);
  } catch (e) {
    console.error('[db] ensureUsersTable:', e.message);
  }
}

// The location a non-admin dashboard login works for (see access.js).
async function ensureDashUserLocation() {
  try {
    await run(`IF COL_LENGTH('dbo.WN_HIK_DashboardUsers','LocationId') IS NULL
      ALTER TABLE dbo.WN_HIK_DashboardUsers ADD LocationId INT NULL
        CONSTRAINT FK_WN_HIK_DashboardUsers_Location REFERENCES dbo.WN_Locations (Id)`);
  } catch (e) {
    console.error('[db] ensureDashUserLocation:', e.message);
  }
}

// Managed list of job tags (Office Boy, Janitor, Admin…) applied to members.
async function ensureTags() {
  try {
    await run(`IF OBJECT_ID('dbo.WN_HIK_Tags','U') IS NULL
      CREATE TABLE dbo.WN_HIK_Tags (
        Id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_WN_HIK_Tags PRIMARY KEY,
        Name NVARCHAR(48) NOT NULL CONSTRAINT UQ_WN_HIK_Tags_Name UNIQUE,
        Status INT NOT NULL CONSTRAINT DF_WN_HIK_Tags_Status DEFAULT (1),
        Created_at DATETIME2(0) NOT NULL CONSTRAINT DF_WN_HIK_Tags_ca DEFAULT (SYSDATETIME())
      )`);
    // seed a sensible starter set only when the table is empty
    const n = await getRow('SELECT COUNT(*) AS n FROM dbo.WN_HIK_Tags');
    if (!Number(n?.n)) {
      for (const t of ['Admin', 'Manager', 'Member', 'Office Boy', 'Janitor', 'Guard', 'Receptionist', 'Guest'])
        await run('INSERT INTO dbo.WN_HIK_Tags (Name) VALUES (?)', [t]).catch(() => {});
    }
  } catch (e) {
    console.error('[db] ensureTags:', e.message);
  }
}

export async function saveFaceTemplate(employee_no, name, model_data) {
  const emp = String(employee_no);
  const nm = String(name || '').trim();
  // single atomic MERGE — a DELETE+INSERT pair had a crash window that
  // could lose the template and a race window under concurrent writers
  await run(`MERGE dbo.WN_HIK_FaceVault WITH (HOLDLOCK) AS t
    USING (SELECT ? AS emp, ? AS nm) s ON t.employee_no = s.emp AND t.name = s.nm
    WHEN MATCHED THEN UPDATE SET model_data = ?, updated_at = SYSDATETIME()
    WHEN NOT MATCHED THEN INSERT (employee_no, name, model_data) VALUES (s.emp, s.nm, ?);`,
    [emp, nm, String(model_data), String(model_data)]);
}

export async function getFaceTemplate(employee_no, name) {
  const r = await getRow('SELECT model_data FROM dbo.WN_HIK_FaceVault WHERE employee_no=? AND name=?',
    [String(employee_no), String(name || '').trim()]);
  return r?.model_data || null;
}

export async function saveFpTemplate(employee_no, name, finger_no, template) {
  const emp = String(employee_no);
  const nm = String(name || '').trim();
  const fno = Number(finger_no) || 1;
  await run(`MERGE dbo.WN_HIK_FpVault WITH (HOLDLOCK) AS t
    USING (SELECT ? AS emp, ? AS nm, ? AS fno) s ON t.employee_no = s.emp AND t.name = s.nm AND t.finger_no = s.fno
    WHEN MATCHED THEN UPDATE SET template = ?, updated_at = SYSDATETIME()
    WHEN NOT MATCHED THEN INSERT (employee_no, name, finger_no, template) VALUES (s.emp, s.nm, s.fno, ?);`,
    [emp, nm, fno, String(template), String(template)]);
}

export async function getFpTemplates(employee_no, name) {
  return getRows('SELECT finger_no, template FROM dbo.WN_HIK_FpVault WHERE employee_no=? AND name=?',
    [String(employee_no), String(name || '').trim()]);
}

// Queue (or replace) a pending op for an offline machine.
export async function queueOp(device_id, op, employee_no, payload) {
  await run('DELETE FROM dbo.WN_HIK_PendingOps WHERE device_id=? AND op=? AND ISNULL(employee_no,\'\')=ISNULL(?,\'\')',
    [Number(device_id), op, employee_no ?? null]);
  await run('INSERT INTO dbo.WN_HIK_PendingOps (device_id, op, employee_no, payload) VALUES (?,?,?,?)',
    [Number(device_id), op, employee_no ?? null, payload ? JSON.stringify(payload) : null]);
  logSync(null, device_id, `queued:${op}`, true, { employee_no });
}

export const isUnreachableErr = (e) =>
  /timed out|timeout|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|unreachable/i.test(String(e?.message || e));

const p2 = (n) => String(n).padStart(2, '0');
function toLocalString(d) {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
function normalizeRow(row) {
  if (!row) return row;
  for (const k of Object.keys(row)) {
    if (row[k] instanceof Date) row[k] = toLocalString(row[k]);
    else if (typeof row[k] === 'boolean') row[k] = row[k] ? 1 : 0;
  }
  return row;
}

// Run parameterized SQL. Accepts '?' placeholders with a params array —
// converted to @p0..@pn so existing query shapes keep working.
async function request(sqlText, params = []) {
  const req = pool.request();
  let i = 0;
  const text = sqlText.replace(/\?/g, () => `@p${i++}`);
  params.forEach((v, n) => req.input(`p${n}`, v === undefined ? null : v));
  return req.query(text);
}

// Run several statements as ONE all-or-nothing transaction. The pooled
// helpers each grab their own connection, so multi-statement atomicity
// needs this explicit wrapper: everything inside fn() commits together
// or rolls back together.
export async function withTransaction(fn) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const q = async (sqlText, params = []) => {
    const req = new sql.Request(tx);
    let i = 0;
    const text = sqlText.replace(/\?/g, () => { const k = 'p' + i++; return '@' + k; });
    params.forEach((v, idx) => req.input('p' + idx, v));
    const r = await req.query(text);
    return r.recordset || [];
  };
  try {
    const out = await fn(q);
    await tx.commit();
    return out;
  } catch (e) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw e;
  }
}

export async function getRow(sqlText, params = []) {
  const r = await request(sqlText, params);
  return normalizeRow(r.recordset?.[0]) || undefined;
}
export async function getRows(sqlText, params = []) {
  const r = await request(sqlText, params);
  return (r.recordset || []).map(normalizeRow);
}
export async function run(sqlText, params = []) {
  const r = await request(sqlText, params);
  return { changes: r.rowsAffected?.[0] ?? 0 };
}
// INSERT that returns the new identity id.
export async function insert(sqlText, params = []) {
  const r = await request(`${sqlText}; SELECT SCOPE_IDENTITY() AS id;`, params);
  const rs = Array.isArray(r.recordsets) ? r.recordsets[r.recordsets.length - 1] : r.recordset;
  return { lastInsertRowid: Number(rs?.[0]?.id) };
}
// Execute a stored procedure; returns normalized recordset rows.
export async function sp(name, params = {}) {
  const req = pool.request();
  for (const [k, v] of Object.entries(params)) req.input(k, v === undefined ? null : v);
  const r = await req.execute(name);
  return (r.recordset || []).map(normalizeRow);
}

// id of a dashboard account by username — for Created_by / Updated_by stamps
export async function dashUserIdByUsername(username) {
  try {
    const r = await getRow('SELECT Id FROM dbo.WN_HIK_DashboardUsers WHERE Username = ?', [String(username || '')]);
    return r?.Id ?? null;
  } catch { return null; }
}

// ---- Common lookups used across routes ----
// Single choke point for reading devices: columns are Capitalized in the
// table and the group lives in WN_HIK_Groups (Group_id FK) — aliased back
// to the historical property names here so every consumer stays unchanged.
const DEVICE_SELECT = `SELECT d.Id AS id, d.Device_Name AS name, d.Host AS host, d.Host2 AS host2,
    d.Port AS port, d.Use_https AS use_https, d.Username AS username, d.Password AS password,
    d.Location AS location, g.Name AS grp, d.Group_id AS group_id, d.Model AS model,
    d.Serial AS serial, d.Last_seen AS last_seen, d.Online AS online, d.Created_at AS created_at,
    d.Code AS code, d.LocationId AS location_id, l.Name AS location_name
  FROM dbo.WN_HIK_Devices d
  LEFT JOIN dbo.WN_HIK_Groups g ON g.Id = d.Group_id
  LEFT JOIN dbo.WN_Locations l ON l.Id = d.LocationId`;
// Both lookups honour the request's location scope (see access.js): a
// non-admin login never receives another location's machines.
export async function getDeviceById(id) {
  const dev = await getRow(`${DEVICE_SELECT} WHERE d.Id=?`, [Number(id)]);
  return dev && isRestricted() && isHiddenDevice(dev) ? null : dev;
}
export async function getAllDevices() {
  // Everywhere machines are listed (Machines page, pickers, checklists):
  // entrances first, then meeting rooms, then rooms in number order.
  const rows = await getRows(
    `${DEVICE_SELECT}
     ORDER BY d.LocationId, CASE
       WHEN LOWER(g.Name) LIKE 'entrance%' THEN 0
       WHEN d.Device_Name LIKE 'Meeting%' THEN 1
       ELSE 2
     END, TRY_CAST(d.Code AS INT), d.Device_Name, d.Id`
  );
  return isRestricted() ? rows.filter((d) => !isHiddenDevice(d)) : rows;
}

let _logSyncSubscriber = null;
export function setLogSyncSubscriber(fn) {
  _logSyncSubscriber = fn;
}

// Log writes still on their way to the database. On Vercel the function can be
// frozen as soon as the response goes out, which would drop them, so responses
// wait for these (see settleLogWrites in server.js).
const _logWrites = new Set();
function trackLogWrite(p) {
  _logWrites.add(p);
  p.finally(() => _logWrites.delete(p));
}
export function hasLogWrites() {
  return _logWrites.size > 0;
}
// Resolves once the current log writes are done, or after maxMs. Never rejects.
export async function settleLogWrites(maxMs = 3000) {
  let timer;
  await Promise.race([
    Promise.allSettled([..._logWrites]),
    new Promise((resolve) => { timer = setTimeout(resolve, maxMs); }),
  ]);
  clearTimeout(timer);
}

// Activity log via the WN_HIK_Log_Write proc. Callers don't wait. Never throws.
export function logSync(employee_id, device_id, action, ok, detail) {
  const payload = typeof detail === 'string' ? detail : JSON.stringify(detail);
  trackLogWrite(sp('WN_HIK_Log_Write', {
    employee_id: employee_id ?? null,
    device_id: device_id ?? null,
    action,
    ok: ok ? 1 : 0,
    detail: payload ?? null,
  }).catch((e) => console.error('[db] logSync failed:', e.message)));

  if (_logSyncSubscriber) {
    try {
      _logSyncSubscriber({ employee_id, device_id, action, ok: !!ok, detail, ts: new Date().toISOString() });
    } catch {}
  }
}

// Admin audit log. Callers don't wait.
export function logAudit(actor, action, target, ip, detail) {
  const payload = typeof detail === 'string' ? detail : JSON.stringify(detail);
  const fullAction = `AUDIT:${action}`;
  trackLogWrite(sp('WN_HIK_Log_Write', {
    employee_id: null,
    device_id: null,
    action: fullAction,
    ok: 1,
    detail: JSON.stringify({ actor: actor || 'system', target: target || '', ip: ip || '', info: payload }),
  }).catch((e) => console.error('[db] logAudit failed:', e.message)));
}

// Machines are provisioned in the DB. On startup, upsert entries from
// data/machines.json (keyed by host) via the WN_HIK_Device_UpsertByHost proc.
export async function seedDevices() {
  const cfgPath = path.join(__dirname, '..', 'data', 'machines.json');
  if (!fs.existsSync(cfgPath)) return;
  let list;
  try {
    list = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    console.error('  machines.json: invalid JSON —', e.message);
    return;
  }
  if (!Array.isArray(list) || !list.length) return;
  let n = 0;
  for (const m of list) {
    if (!m || !m.host || !m.name || !m.username || !m.password) {
      console.error('  machines.json: skipping entry missing name/host/username/password');
      continue;
    }
    await sp('WN_HIK_Device_UpsertByHost', {
      name: m.name,
      host: m.host,
      port: m.port || (m.use_https ? 443 : 80),
      use_https: m.use_https ? 1 : 0,
      username: m.username,
      password: m.password,
      location: m.location || null,
      grp: m.group || m.grp || null,
    });
    n++;
  }
  if (n) console.log(`  seeded ${n} machine(s) from machines.json`);
}

// One-time migration: if the remote DB has no machines yet but the old local
// SQLite file exists, copy machines, people, grants and settings across.
async function migrateFromSqliteIfEmpty() {
  const dbFile = path.join(__dirname, '..', 'data', 'hik.db');
  if (!fs.existsSync(dbFile)) return;
  const count = await getRow('SELECT COUNT(*) AS n FROM dbo.WN_HIK_Devices');
  if (count.n > 0) return;
  let lite;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    lite = new DatabaseSync(dbFile, { readOnly: true });
  } catch (e) {
    console.error('[db] SQLite migration skipped:', e.message);
    return;
  }
  try {
    const devs = lite.prepare('SELECT * FROM devices ORDER BY id').all();
    const devIdMap = new Map(); // old id -> new id
    for (const d of devs) {
      const rows = await sp('WN_HIK_Device_UpsertByHost', {
        name: d.name, host: d.host, port: d.port || 80, use_https: d.use_https ? 1 : 0,
        username: d.username, password: d.password, location: d.location || null, grp: d.grp || null,
      });
      if (rows[0]?.id) devIdMap.set(d.id, Number(rows[0].id));
    }
    const emps = lite.prepare('SELECT * FROM employees ORDER BY id').all();
    const empIdMap = new Map();
    for (const e of emps) {
      // WN_HIK_Employees is a view over WN_HIK_Cards / WN_HIK_Visitors — route by kind.
      const targetTable = (e.kind || 'member') === 'card' ? 'WN_HIK_Cards' : 'WN_HIK_Visitors';
      const r = await insert(
        `INSERT INTO dbo.${targetTable} (employee_no, name, card_no, valid_begin, valid_end, auto_delete, status, notes, booking_ref)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [String(e.employee_no), e.name, e.card_no || null, e.valid_begin || null, e.valid_end || null,
         e.auto_delete ? 1 : 0, e.status || 'active', e.notes || null, e.booking_ref || null]
      );
      empIdMap.set(e.id, r.lastInsertRowid);
    }
    const grants = lite.prepare('SELECT * FROM access_grants').all();
    for (const g of grants) {
      const eid = empIdMap.get(g.employee_id);
      const did = devIdMap.get(g.device_id);
      if (!eid || !did) continue;
      await run(
        `INSERT INTO dbo.WN_HIK_AccessGrants (employee_id, device_id, sync_state, last_error) VALUES (?,?,?,?)`,
        [eid, did, g.sync_state || 'pending', g.last_error || null]
      );
    }
    try {
      const settings = lite.prepare('SELECT * FROM settings').all();
      for (const s of settings) await sp('WN_HIK_Settings_Set', { key: s.key, value: s.value });
    } catch { /* settings table may not exist */ }
    console.log(`[db] migrated from SQLite: ${devs.length} machines, ${emps.length} people, ${grants.length} grants`);
  } catch (e) {
    console.error('[db] SQLite migration failed:', e.message);
  } finally {
    lite.close();
  }
}
