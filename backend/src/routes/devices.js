import { Router } from 'express';
import { getAllDevices, getDeviceById, getRow, run, sp, logSync, logAudit, queueOp, isUnreachableErr, saveFpTemplate, saveFaceTemplate } from '../db.js';
import * as isapi from '../isapi.js';
import { getRoster, getCardTable, invalidateRoster } from '../machineCache.js';
import { duplicateMessage, holderName } from '../duplicates.js';
import { syncCredentialGroup } from '../scheduler.js';
import { asSystem, onlyPeopleOn } from '../access.js';

export const devicesRouter = Router();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || req.ip || '127.0.0.1');
}

// Non-admin dashboard accounts may give an employee at most the FULL Entrance
// group + ONE room. Admin accounts are unrestricted. Returns an error string
// when the chosen machine set breaks the rule.
async function roleLimitError(req, deviceIds) {
  if ((req.auth?.role || 'user') === 'admin') return null;
  const devs = await getAllDevices();
  const entranceIds = devs
    .filter((d) => String(d.grp || '').trim().toLowerCase().startsWith('entrance'))
    .map((d) => d.id);
  const chosen = new Set((deviceIds || []).map(Number));
  const rooms = [...chosen].filter((id) => !entranceIds.includes(id));
  if (rooms.length > 1) {
    return `Your account can grant the Entrance group plus ONE room per employee (you picked ${rooms.length} rooms) — ask an admin for more.`;
  }
  if (chosen.size && entranceIds.some((id) => !chosen.has(id))) {
    return 'Your account must include the FULL Entrance group when granting access — use the Entrance chip.';
  }
  return null;
}

// Non-admin dashboard accounts cannot see or change machine-admin users.
async function adminTargetError(req, dev, employeeNo) {
  if ((req.auth?.role || 'user') === 'admin') return null;
  try {
    const p = await isapi.getPerson(dev, String(employeeNo));
    if (p?.localUIRight) return 'This is a machine admin — only dashboard admins can manage them.';
  } catch { /* unreachable — the operation itself will report it */ }
  return null;
}
const hideAdmins = (req, users) =>
  (req.auth?.role || 'user') === 'admin' ? users : users.filter((u) => !u.localUIRight);

// When the cloud deployment's path to the site is known-blocked (the office
// router drops traffic from cloud providers), live machine actions would just
// hang through timeouts. Fail fast with an honest explanation instead. The
// flag is written by the online check and clears itself when machines answer.
let _blockedCache = { at: 0, val: 0 };
async function pathBlockedAt() {
  if (Date.now() - _blockedCache.at < 30000) return _blockedCache.val;
  let v = 0;
  try { const r = await sp('WN_HIK_Settings_Get', { key: 'path_blocked_at' }); v = Number(r[0]?.value) || 0; } catch { /* fail open */ }
  _blockedCache = { at: Date.now(), val: v };
  return v;
}
const liveOnly = async (req, res, next) => {
  const t = await pathBlockedAt();
  if (t && Date.now() - t < 600000) {
    // Might have recovered since the flag was set — one cheap witness probe
    // decides, so a restored link never stays locked out.
    try {
      const witness = (await getAllDevices()).find((d) => d.online);
      if (witness) {
        await isapi.getDeviceInfo(witness, { timeout: 2500, attempts: 1 });
        _blockedCache = { at: Date.now(), val: 0 };
        sp('WN_HIK_Settings_Set', { key: 'path_blocked_at', value: '0' }).catch(() => {});
        return next();
      }
    } catch { /* still unreachable */ }
    return res.status(503).json({ ok: false, blocked: true, error: 'The site is unreachable from the dashboard server right now (site internet down, or the router is blocking this server). The action was not performed — try again shortly.' });
  }
  next();
};

devicesRouter.get('/', async (req, res) => {
  const t = await pathBlockedAt();
  const blocked = !!(t && Date.now() - t < 600000);
  const rows = await getAllDevices();
  const isAdmin = (req.auth?.role || 'user') === 'admin';
  // never leak passwords to the UI; if site is currently unreachable from this deployment, online is 0.
  // User-level dashboard accounts also never receive connection details
  // (host, port, model, serial, username) — those are admin-only.
  res.json(rows.map(({ password, username, online, ...d }) => {
    const out = { ...d, online: blocked ? 0 : (online ? 1 : 0) };
    if (!isAdmin) { delete out.host; delete out.host2; delete out.port; delete out.use_https; delete out.model; delete out.serial; }
    return out;
  }));
});

// Add a machine from the dashboard — admin accounts only.
devicesRouter.post('/', async (req, res) => {
  if ((req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Adding machines is admin-only.' });
  }
  const { name, host, username, password } = req.body || {};
  const port = Number(req.body?.port) || (req.body?.use_https ? 443 : 80);
  if (!name || !host || !username || !password) {
    return res.status(400).json({ error: 'name, host, username and password are required' });
  }
  try {
    const dupe = await getRow('SELECT id FROM dbo.WN_HIK_Devices WHERE host=? AND port=?', [String(host).trim(), port]);
    if (dupe) return res.status(409).json({ error: `A machine already exists at ${String(host).trim()}:${port}` });
    const rows = await sp('WN_HIK_Device_UpsertByHost', {
      name: String(name).trim(),
      host: String(host).trim(),
      port,
      use_https: req.body?.use_https ? 1 : 0,
      username: String(username).trim(),
      password: String(password),
      location: req.body?.location || null,
      grp: req.body?.grp || null,
    });
    const id = Number(rows[0]?.id);
    if (req.body?.code) await run('UPDATE dbo.WN_HIK_Devices SET code=? WHERE id=?', [String(req.body.code).trim(), id]);
    if (Number.isInteger(Number(req.body?.location_id)) && Number(req.body.location_id) > 0) await run('UPDATE dbo.WN_HIK_Devices SET LocationId=? WHERE id=?', [Number(req.body.location_id), id]);
    logSync(null, id, 'add-machine', true, { name: String(name).trim(), host: String(host).trim(), port });
    res.json({ ok: true, id });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

devicesRouter.put('/:id', async (req, res) => {
  if ((req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Editing machines is admin-only.' });
  }
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  // API keeps accepting the historical field names; 'name' and 'grp' map to
  // the renamed/normalized storage (Device_Name, Group_id via WN_HIK_Groups).
  const colOf = { name: 'Device_Name', host: 'Host', host2: 'Host2', port: 'Port', use_https: 'Use_https', username: 'Username', password: 'Password', location: 'Location', code: 'Code', location_id: 'LocationId' };
  const updates = [];
  const vals = [];
  for (const [f, col] of Object.entries(colOf)) {
    if (req.body[f] !== undefined) {
      updates.push(`${col}=?`);
      vals.push(f === 'use_https' ? (req.body[f] ? 1 : 0) : req.body[f]);
    }
  }
  if (req.body.grp !== undefined) {
    const gname = String(req.body.grp || '').trim();
    let gid = null;
    if (gname) {
      const g = await getRow('SELECT Id FROM dbo.WN_HIK_Groups WHERE Name = ?', [gname]);
      if (g) gid = g.Id;
      else { const ins = await getRow('INSERT INTO dbo.WN_HIK_Groups (Name) OUTPUT inserted.Id AS Id VALUES (?)', [gname]); gid = ins?.Id ?? null; }
    }
    updates.push('Group_id=?');
    vals.push(gid);
  }
  if (!updates.length) return res.json({ ok: true });
  vals.push(req.params.id);
  await run(`UPDATE dbo.WN_HIK_Devices SET ${updates.join(', ')} WHERE Id=?`, vals);
  res.json({ ok: true });
});

devicesRouter.delete('/:id', async (req, res) => {
  if ((req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Deleting machines is admin-only.' });
  }
  logSync(null, Number(req.params.id), 'delete-machine', true, { by: req.auth?.username });
  await run('DELETE FROM dbo.WN_HIK_Devices WHERE id=?', [Number(req.params.id)]);
  res.json({ ok: true });
});

// Bulk test connectivity + update online status for all machines
devicesRouter.post('/test-all', async (req, res) => {
  const devs = await getAllDevices();
  if (!devs.length) {
    return res.json({ ok: true, total: 0, onlineCount: 0, offlineCount: 0, results: [] });
  }
  // Parallel (the ISAPI limiter paces it): a sequential walk over the whole
  // fleet exceeds the 60s serverless cap when many machines are offline.
  const results = await Promise.all(devs.map(async (dev) => {
    try {
      const info = await isapi.getDeviceInfo(dev, { timeout: 3000, attempts: 1, priority: true });
      await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 1, model: info.model || null, serial: info.serialNumber || null });
      logSync(null, dev.id, 'test', true, info);
      return { id: dev.id, name: dev.name, ok: true, info };
    } catch (e) {
      await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 0 });
      logSync(null, dev.id, 'test', false, String(e.message || e));
      return { id: dev.id, name: dev.name, ok: false, error: String(e.message || e) };
    }
  }));
  const onlineCount = results.filter((x) => x.ok).length;
  const offlineCount = results.length - onlineCount;
  res.json({
    ok: true,
    total: devs.length,
    onlineCount,
    offlineCount,
    results,
  });
});

// Test connectivity + pull model/serial.
devicesRouter.post('/:id/test', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  try {
    const info = await isapi.getDeviceInfo(dev, { timeout: 3000, attempts: 1, priority: true });
    await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 1, model: info.model || null, serial: info.serialNumber || null });
    logSync(null, dev.id, 'test', true, info);
    // Also read the machine's own clock so the dashboard can show what time
    // the machine currently displays, and how far it drifts from the server.
    let machineTime = null, driftSeconds = null;
    try {
      const t = await isapi.getDeviceTime(dev);
      if (t && !Number.isNaN(t.getTime())) {
        machineTime = t;
        driftSeconds = Math.round((t.getTime() - Date.now()) / 1000);
      }
    } catch { /* clock read is best-effort */ }
    res.json({ ok: true, info, machineTime, driftSeconds });
  } catch (e) {
    await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 0 });
    logSync(null, dev.id, 'test', false, String(e.message || e));
    res.json({ ok: false, error: String(e.message || e) });
  }
});

// Bulk sync RTC clocks on all online machines to match dashboard server time
devicesRouter.post('/time-sync-all', async (req, res) => {
  const devs = await getAllDevices();
  const onlineDevs = devs.filter((d) => d.online);
  if (!onlineDevs.length) {
    return res.json({ ok: true, total: 0, synced: 0, failed: 0, results: [] });
  }
  const now = new Date();
  // Parallel, not sequential: ~46 machines at 1-2s each would blow past the
  // 60s serverless cap and the whole request died as "Sync failed". The
  // ISAPI limiter paces concurrency, so this finishes in seconds.
  const results = await Promise.all(onlineDevs.map(async (dev) => {
    try {
      const r = await isapi.setDeviceTime(dev);
      if (r?.ok) {
        logSync(null, dev.id, 'time-sync', true, { syncedAt: now.toISOString() });
        return { id: dev.id, name: dev.name, ok: true };
      }
      return { id: dev.id, name: dev.name, ok: false, error: r?.statusString || 'Failed' };
    } catch (err) {
      return { id: dev.id, name: dev.name, ok: false, error: String(err.message || err) };
    }
  }));
  const okCount = results.filter((x) => x.ok).length;
  const failCount = results.length - okCount;
  res.json({
    ok: true,
    total: onlineDevs.length,
    synced: okCount,
    failed: failCount,
    results,
  });
});

// Sync RTC clock on a specific machine with server time
devicesRouter.post('/:id/time-sync', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  try {
    const now = new Date();
    let before = null;
    try {
      before = await isapi.getDeviceTime(dev, { timeout: 2500 });
    } catch { /* proceed with sync */ }

    const result = await isapi.setDeviceTime(dev, now);
    if (!result?.ok) {
      throw new Error(result?.statusString || `Failed to set time (HTTP ${result?.httpStatus || 500})`);
    }

    const driftSec = before ? Math.round((before.getTime() - now.getTime()) / 1000) : null;
    logSync(null, dev.id, 'time-sync', true, { driftSec, syncedAt: now.toISOString() });
    res.json({
      ok: true,
      serverTime: now.toISOString(),
      driftSec,
      message: driftSec !== null
        ? (Math.abs(driftSec) < 3 ? 'Clock is in sync' : `Adjusted by ${Math.abs(driftSec)}s`)
        : 'Time synchronized',
    });
  } catch (e) {
    logSync(null, dev.id, 'time-sync', false, String(e.message || e));
    res.json({ ok: false, error: String(e.message || e) });
  }
});

// Live list of persons currently enrolled ON the device (pulled over ISAPI with DB fallback).
devicesRouter.get('/:id/users', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  // CNIC is available to every signed-in dashboard account (reception included).
  let cnics;
  try {
    cnics = {};
    for (const r of await getRows("SELECT employee_no, name, cnic FROM dbo.WN_HIK_Users WHERE cnic IS NOT NULL AND cnic <> ''"))
      cnics[`${r.employee_no}||${String(r.name || '').trim().toLowerCase()}`] = r.cnic;
  } catch { cnics = undefined; }
  try {
    // offline machines serve their last roster snapshot via getRoster
    const users = hideAdmins(req, await getRoster(dev));
    cnics = onlyPeopleOn(cnics, users);
    // Attach the actual card numbers per user (one bulk read for the whole
    // machine — not one call per user).
    let cardsBy = new Map();
    try {
      const all = await getCardTable(dev);
      for (const c of all) {
        const emp = String(c.employeeNo);
        if (!cardsBy.has(emp)) cardsBy.set(emp, []);
        cardsBy.get(emp).push(String(c.cardNo));
      }
    } catch { /* cards unavailable — counts still shown */ }
    res.json({
      ok: true,
      total: users.length,
      users: users.map((u) => ({ ...u, cards: cardsBy.get(String(u.employeeNo)) || [] })),
      ...(cnics ? { cnics } : {}),
    });
  } catch (e) {
    // Fast database fallback so users view loads instantly even if device is offline/unreachable
    try {
      const dbUsers = await getRows(
        `SELECT e.employee_no AS employeeNo, e.name, e.card_no, e.valid_begin, e.valid_end, e.status
         FROM dbo.WN_HIK_AccessGrants g
         JOIN dbo.WN_HIK_Employees e ON e.id = g.employee_id
         WHERE g.device_id = ?`,
        [dev.id]
      );
      if (dbUsers.length > 0) {
        const mapped = dbUsers.map((u) => ({
          employeeNo: u.employeeNo,
          name: u.name,
          cards: u.card_no ? [String(u.card_no)] : [],
          numOfCard: u.card_no ? 1 : 0,
          Valid: {
            enable: u.status !== 'expired',
            beginTime: u.valid_begin ? new Date(u.valid_begin).toISOString() : null,
            endTime: u.valid_end ? new Date(u.valid_end).toISOString() : null,
          },
        }));
        return res.json({
          ok: true,
          total: mapped.length,
          users: mapped,
          fromDb: true,
        });
      }
    } catch {}
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Next employee # free across every reachable machine and the dashboard DB.
// Member numbers stay below 9000 — that range belongs to visitors/day passes.
async function nextFreeEmployeeNo() {
  const taken = new Set(); // numbers are global across ALL sites — read every machine (system scope)
  let maxNo = 0;
  const rosters = await asSystem(async () => Promise.all((await getAllDevices()).map((dev) => getRoster(dev).catch(() => null))));
  for (const existing of rosters) {
    if (!existing) continue;
    for (const u of existing) {
      taken.add(String(u.employeeNo));
      const n = Number(u.employeeNo) || 0;
      if (n < 9000) maxNo = Math.max(maxNo, n);
    }
  }
  const dbMax = await getRow(
    'SELECT MAX(TRY_CAST(employee_no AS INT)) AS m FROM dbo.WN_HIK_Employees WHERE TRY_CAST(employee_no AS INT) < 9000'
  );
  return { taken, next: Math.max(maxNo, Number(dbMax?.m) || 0) + 1 };
}

// The next auto number, for prefilling the Add-user form. Answered from the
// DB + the persisted roster high-water mark — no machine round trips, so the
// form fills instantly (creation still does the full authoritative scan).
devicesRouter.get('/next-employee-no', async (req, res) => {
  try {
    const hw = await sp('WN_HIK_Settings_Get', { key: 'max_member_no' });
    const dbMax = await getRow(
      'SELECT MAX(TRY_CAST(employee_no AS INT)) AS m FROM dbo.WN_HIK_Employees WHERE TRY_CAST(employee_no AS INT) < 9000'
    );
    res.json({ ok: true, next: Math.max(Number(hw[0]?.value) || 0, Number(dbMax?.m) || 0) + 1 });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Create a user on one or more machines in a single operation, with an optional
// typed RFID card attached on each. The employee # is chosen to be free on ALL
// selected machines so the same person keeps one number everywhere.
// body: { device_ids: [...], employeeNo?, name, role?, valid_begin?, valid_end?, card_no? }
// Set/correct a member's CNIC in WN_HIK_Users (admin only). Keyed by
// employee # + name, matching how the members table is built.
// Job tags: list active tags, add a tag to the managed list, and set/clear a
// member's tag (all admin only). Tags live in WN_HIK_Users keyed by emp # + name.
devicesRouter.get('/tags', async (req, res) => {
  try {
    const rows = await getRows("SELECT Id, Name FROM dbo.WN_HIK_Tags WHERE Status = 1 ORDER BY Name");
    res.json({ ok: true, tags: rows.map((t) => ({ id: t.Id, name: t.Name })) });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

devicesRouter.post('/tags', async (req, res) => {
  // Open to any signed-in dashboard account (reception included).
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 48) return res.status(400).json({ error: 'Tag name required (max 48 chars).' });
  try {
    const existing = await getRow('SELECT Id FROM dbo.WN_HIK_Tags WHERE Name = ?', [name]);
    if (existing) { await run('UPDATE dbo.WN_HIK_Tags SET Status = 1 WHERE Id = ?', [existing.Id]); return res.json({ ok: true, id: existing.Id, name }); }
    const ins = await getRow('INSERT INTO dbo.WN_HIK_Tags (Name) OUTPUT inserted.Id AS Id VALUES (?)', [name]);
    res.json({ ok: true, id: ins?.Id, name });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

devicesRouter.post('/users/:employeeNo/tag', async (req, res) => {
  // Open to any signed-in dashboard account (reception included).
  const emp = String(req.params.employeeNo).trim();
  const name = String(req.body?.name || '').trim();
  const tagId = req.body?.tag_id == null || req.body.tag_id === '' ? null : Number(req.body.tag_id);
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    if (tagId != null) {
      const t = await getRow('SELECT Id FROM dbo.WN_HIK_Tags WHERE Id = ? AND Status = 1', [tagId]);
      if (!t) return res.status(400).json({ error: 'Unknown tag.' });
    }
    await run(
      `MERGE dbo.WN_HIK_Users AS t USING (SELECT ? AS emp, ? AS nm) s ON t.employee_no=s.emp AND t.name=s.nm
       WHEN MATCHED THEN UPDATE SET tag_id=?
       WHEN NOT MATCHED THEN INSERT (employee_no, name, tag_id) VALUES (s.emp, s.nm, ?);`,
      [emp, name, tagId, tagId]
    );
    logAudit(req.auth?.username || 'admin', 'TAG_SET', `User ${emp}`, getClientIp(req), { employeeNo: emp, name, tagId });
    res.json({ ok: true, tag_id: tagId });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

// Purge a member's dashboard metadata row (CNIC/tag) from WN_HIK_Users after
// they've been fully deleted from every machine — otherwise the rebuild's
// "preserve metadata" rule keeps a ghost row forever. Called by the Users-page
// delete flow once all per-machine deletes have succeeded.
devicesRouter.post('/users/:employeeNo/purge', async (req, res) => {
  if ((req.auth?.role || 'user') !== 'admin') return res.status(403).json({ error: 'admin only' });
  const emp = String(req.params.employeeNo).trim();
  const name = String(req.body?.name || '').trim();
  try {
    if (name) await run('DELETE FROM dbo.WN_HIK_Users WHERE employee_no=? AND name=?', [emp, name]);
    else await run('DELETE FROM dbo.WN_HIK_Users WHERE employee_no=?', [emp]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

devicesRouter.post('/users/:employeeNo/cnic', async (req, res) => {
  // CNIC data-entry is open to any signed-in dashboard account (reception).
  const emp = String(req.params.employeeNo).trim();
  const name = String(req.body?.name || '').trim();
  const cnic = String(req.body?.cnic || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!/^\d{13}$/.test(cnic)) {
    return res.status(400).json({ error: 'CNIC must be exactly 13 digits — numbers only, no dashes.' });
  }
  try {
    // upsert so a member not yet in the backup table still gets their CNIC
    await run(
      `MERGE dbo.WN_HIK_Users AS t USING (SELECT ? AS emp, ? AS nm) s ON t.employee_no=s.emp AND t.name=s.nm
       WHEN MATCHED THEN UPDATE SET cnic=?
       WHEN NOT MATCHED THEN INSERT (employee_no, name, cnic) VALUES (s.emp, s.nm, ?);`,
      [emp, name, cnic, cnic]
    );
    logAudit(req.auth?.username || 'admin', 'CNIC_SET', `User ${emp}`, getClientIp(req), { employeeNo: emp, name });
    res.json({ ok: true, cnic });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

devicesRouter.post('/users', async (req, res) => {
  const { name, card_no } = req.body || {};
  const ids = [...new Set((req.body?.device_ids || []).map(Number))].filter(Boolean);
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!ids.length) return res.status(400).json({ error: 'pick at least one machine' });
  const cnic = String(req.body?.cnic || '').trim();
  if (!/^\d{13}$/.test(cnic)) {
    return res.status(400).json({ error: 'CNIC is required — exactly 13 digits, numbers only, no dashes.' });
  }
  // only_ids: create on just this batch (the UI batches machines to show a
  // progress bar); device_ids stays the FULL selection for the role check,
  // and later batches pass the employeeNo assigned by the first one.
  const onlyIds = Array.isArray(req.body?.only_ids) && req.body.only_ids.length
    ? new Set(req.body.only_ids.map(Number))
    : null;
  const devsAll = (await Promise.all(ids.map((id) => getDeviceById(id)))).filter(Boolean);
  const devs = onlyIds ? devsAll.filter((d) => onlyIds.has(d.id)) : devsAll;
  if (!devs.length) return res.status(404).json({ error: 'no such machines' });
  const limitErr = await roleLimitError(req, ids);
  if (limitErr) return res.status(403).json({ error: limitErr });
  if (req.body?.role === 'admin' && (req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Only dashboard admins can create machine-admin users.' });
  }
  try {
    // Auto-pick an employee # that is free across EVERY reachable machine and
    // the dashboard DB (not just the selected machines).
    const { taken, next } = await nextFreeEmployeeNo();

    let employeeNo = req.body.employeeNo ? String(req.body.employeeNo).trim() : '';
    if (employeeNo && req.body.enforce_unique) {
      // an ADMIN typed a custom number on the first batch — validate hard
      if ((req.auth?.role || 'user') !== 'admin') {
        return res.status(403).json({ error: 'Only admins can set the employee # manually.' });
      }
      if (!/^\d+$/.test(employeeNo) || Number(employeeNo) >= 8500) {
        return res.status(400).json({ error: 'Employee # must be a number below 8500 (8500+ is reserved for cards and visitors).' });
      }
      if (taken.has(employeeNo)) {
        return res.status(409).json({ error: `Employee #${employeeNo} already exists on a machine — pick another or leave it blank for auto.` });
      }
    } else if (employeeNo) {
      // a continuation batch reuses the number the first batch assigned
      if (!onlyIds && taken.has(employeeNo))
        return res.status(409).json({ error: `Employee #${employeeNo} already exists on a machine — pick another or leave it blank.` });
    } else {
      employeeNo = String(next);
    }

    const record = {
      employeeNo,
      name,
      admin: req.body.role === 'admin',
      validBegin: req.body.valid_begin || '2020-01-01T00:00:00',
      validEnd: req.body.valid_end || '2037-12-31T23:59:59',
    };
    const results = await Promise.all(devs.map(async (dev) => {
      try {
        const r = await isapi.upsertPerson(dev, record, 'add'); // add only — never overwrite
        logSync(null, dev.id, 'add-user', r.ok, { employeeNo, ...r });
        if (!r.ok) return { device_id: dev.id, device: dev.name, ok: false, error: isapi.describe(r) };
        let cardError;
        if (card_no) {
          const c = await isapi.addCard(dev, employeeNo, String(card_no).trim());
          logSync(null, dev.id, 'store-card', c.ok, { employeeNo, cardNo: card_no, ...c });
          if (!c.ok) cardError = isapi.describe(c);
        }
        return { device_id: dev.id, device: dev.name, ok: true, cardError };
      } catch (e) {
        return { device_id: dev.id, device: dev.name, ok: false, error: String(e.message || e) };
      }
    }));
    for (const dev of devs) invalidateRoster(dev.id);
    const okCount = results.filter((x) => x.ok).length;
    // CNIC + job tag live in WN_HIK_Users (members themselves live on the
    // machines). Upsert so continuation batches are harmless.
    const tagId = req.body?.tag_id == null || req.body.tag_id === '' ? null : Number(req.body.tag_id);
    if ((cnic || tagId != null) && okCount) {
      await run(
        `MERGE dbo.WN_HIK_Users AS t USING (SELECT ? AS emp, ? AS nm) s ON t.employee_no=s.emp AND t.name=s.nm
         WHEN MATCHED THEN UPDATE SET cnic=COALESCE(?, cnic), tag_id=COALESCE(?, tag_id)
         WHEN NOT MATCHED THEN INSERT (employee_no, name, cnic, tag_id) VALUES (s.emp, s.nm, ?, ?);`,
        [employeeNo, String(name).trim(), cnic || null, tagId, cnic || null, tagId]
      ).catch((e) => console.error('[users] cnic/tag save failed:', e.message));
    }
    res.status(okCount ? 200 : 502).json({ ok: okCount > 0, employeeNo, name, results });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Create/enroll a user directly on a device (employeeNo + name + validity).
// body: { employeeNo?, name, valid_begin?, valid_end? }
devicesRouter.post('/:id/users', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    // Read current users once: to reject duplicates and to auto-pick a free #.
    const existing = await getRoster(dev);
    const taken = new Set(existing.map((u) => String(u.employeeNo)));

    let employeeNo = req.body.employeeNo ? String(req.body.employeeNo).trim() : '';
    if (employeeNo) {
      if (taken.has(employeeNo))
        return res.status(409).json({ error: `Employee #${employeeNo} already exists on this machine — pick another or leave it blank.` });
    } else {
      const maxNo = existing.reduce((m, u) => Math.max(m, Number(u.employeeNo) || 0), 0);
      employeeNo = String(maxNo + 1);
    }

    const record = {
      employeeNo,
      name,
      admin: req.body.role === 'admin',
      validBegin: req.body.valid_begin || '2020-01-01T00:00:00',
      validEnd: req.body.valid_end || '2037-12-31T23:59:59',
    };
    const r = await isapi.upsertPerson(dev, record, 'add'); // add only — never overwrite
    logSync(null, dev.id, 'add-user', r.ok, { employeeNo, ...r });
    if (!r.ok) return res.status(502).json({ ok: false, error: isapi.describe(r) });
    invalidateRoster(dev.id);
    res.json({ ok: true, employeeNo, name });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Delete a user from a device.
devicesRouter.delete('/:id/users/:employeeNo', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const guard = await adminTargetError(req, dev, req.params.employeeNo);
  if (guard) return res.status(403).json({ error: guard });
  try {
    let r;
    try { r = await isapi.deletePerson(dev, req.params.employeeNo); }
    catch (e) {
      if (isUnreachableErr(e)) {
        await queueOp(dev.id, 'delete-user', String(req.params.employeeNo), {}).catch(() => {});
        r = { ok: true, queued: true };
        // The machine is offline, so its stored roster snapshot (served to the
        // dashboard while offline) still lists this person — remove them from
        // it now so the Users page reflects the delete immediately; the real
        // machine delete replays automatically on reconnect.
        try {
          const emp = String(req.params.employeeNo);
          const snap = await getRow('SELECT Users_snapshot, Cards_snapshot FROM dbo.WN_HIK_DevCache WHERE Device_id=?', [dev.id]);
          if (snap?.Users_snapshot) {
            const users = JSON.parse(snap.Users_snapshot).filter((u) => String(u.employeeNo) !== emp);
            await run('UPDATE dbo.WN_HIK_DevCache SET Users_snapshot=? WHERE Device_id=?', [JSON.stringify(users), dev.id]);
          }
          if (snap?.Cards_snapshot) {
            const cards = JSON.parse(snap.Cards_snapshot).filter((c) => String(c.employeeNo) !== emp);
            await run('UPDATE dbo.WN_HIK_DevCache SET Cards_snapshot=? WHERE Device_id=?', [JSON.stringify(cards), dev.id]);
          }
        } catch { /* best-effort — replay still performs the delete */ }
      } else throw e;
    }
    logSync(null, dev.id, 'delete-user', r.ok, { employeeNo: req.params.employeeNo, ...r });
    invalidateRoster(dev.id);
    // Also drop the dashboard-side desired state for this machine — otherwise
    // the sync engine sees a missing person and puts them right back. When a
    // visitor/booking attendee loses their last machine, remove the record
    // entirely so bookings show them as unenrolled.
    if (r.ok) {
      const emp = await getRow('SELECT id, kind FROM dbo.WN_HIK_Employees WHERE employee_no=?', [String(req.params.employeeNo)]);
      if (emp) {
        await run('DELETE FROM dbo.WN_HIK_AccessGrants WHERE employee_id=? AND device_id=?', [emp.id, dev.id]);
        if (emp.kind === 'visitor') {
          const left = await getRow('SELECT COUNT(*) AS n FROM dbo.WN_HIK_AccessGrants WHERE employee_id=?', [emp.id]);
          if (!Number(left?.n)) await run(`DELETE FROM dbo.${emp.kind === 'card' ? 'WN_HIK_Cards' : 'WN_HIK_Visitors'} WHERE id=?`, [emp.id]);
        }
      }
    }
    res.status(r.ok ? 200 : 502).json({ ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Which machines this user (employeeNo) is currently enrolled on. Queries every
// machine. present=true/false, or null if that machine was unreachable.
devicesRouter.get('/:id/users/:employeeNo/access', async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  // Snapshot-served: the access dialog used to query all machines live
  // (~27s to open); rosters answer the same fields in milliseconds.
  const devices = await getAllDevices();
  let name = null;
  const machines = await Promise.all(devices.map(async (d) => {
    let present = false;
    let enabled = true;
    let validEnd = null;
    try {
      const users = await getRoster(d);
      const p = users.find((u) => String(u.employeeNo) === employeeNo);
      present = !!p;
      enabled = p ? p.Valid?.enable !== false : true;
      validEnd = p?.Valid?.endTime || null;
      if (p && (d.id === src.id || !name)) name = p.name;
    } catch {
      present = null; // unreachable and no snapshot
    }
    return { device_id: d.id, name: d.name, host: d.host, grp: d.grp || null, present, enabled, valid_end: validEnd, isSource: d.id === src.id };
  }));
  res.json({ ok: true, employeeNo, name, machines });
});

// Set the exact set of machines this user may access. Enrolls (copies identity +
// cards + fingerprints from the source machine) where newly granted; where access
// is revoked the person is BLOCKED (Valid.enable=false) but stays enrolled, so
// the user never disappears from the dashboard. Delete is a separate action.
devicesRouter.post('/:id/users/:employeeNo/access', async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  const wanted = new Set((req.body.device_ids || []).map(Number));
  const adminErr = await adminTargetError(req, src, employeeNo);
  if (adminErr) return res.status(403).json({ error: adminErr });
  const limitErr = await roleLimitError(req, req.body.device_ids || []);
  if (limitErr) return res.status(403).json({ error: limitErr });
  const validEnd = req.body.valid_end || null; // global fallback
  const validEnds = req.body.valid_ends || {}; // per-machine: { "<device_id>": "YYYY-MM-DDTHH:mm:ss" }
  try {
    const person = await isapi.getPerson(src, employeeNo);
    if (!person) return res.status(404).json({ error: `user ${employeeNo} not found on source machine` });
    const cards = await isapi.readCards(src, employeeNo);
    const prints = await isapi.readFingerprints(src, employeeNo);
    let faces = [];
    try { faces = await isapi.readFaces(src, employeeNo); } catch { /* face export unsupported — sync closes it later */ }
    const base = {
      employeeNo,
      name: person.name || `User ${employeeNo}`,
      admin: !!person.localUIRight,
      validBegin: person.Valid?.beginTime || '2020-01-01T00:00:00',
    };
    // only_ids: process just this subset (the UI batches machines into
    // chunks so it can show real progress); device_ids stays the FULL
    // wanted set, so untouched machines are never accidentally revoked.
    const onlyIds = Array.isArray(req.body.only_ids) && req.body.only_ids.length
      ? new Set(req.body.only_ids.map(Number))
      : null;
    const devices = (await getAllDevices()).filter((d) => !onlyIds || onlyIds.has(d.id));
    // All machines in parallel — sequentially this took minutes with many
    // machines (and died on Vercel's function time limit mid-way).
    const results = await Promise.all(devices.map(async (d) => {
      let existing;
      try { existing = await isapi.getPerson(d, employeeNo); }
      catch {
        // Machine offline: queue the desired state — it applies automatically
        // when the machine comes back, so the change is never half-done.
        const dEnd0 = validEnds[String(d.id)] || validEnd || person.Valid?.endTime || '2037-12-31T23:59:59';
        try {
          if (wanted.has(d.id)) {
            await queueOp(d.id, 'grant', employeeNo, {
              record: { ...base, validEnd: dEnd0, enabled: true },
              cards, prints, faces: faces.map((f) => f.modelData),
            });
          } else {
            await queueOp(d.id, 'block', employeeNo, {});
          }
          return { device_id: d.id, device: d.name, state: 'queued' };
        } catch { return { device_id: d.id, device: d.name, state: 'unreachable' }; }
      }
      const present = !!existing;
      const enabled = present && existing.Valid?.enable !== false;
      const want = wanted.has(d.id);
      // Per-machine deadline wins, then the global one, then whatever the
      // machine (or the source record) already has.
      const dEnd = validEnds[String(d.id)] || validEnd;
      const endFor = (p) => dEnd || p?.Valid?.endTime || person.Valid?.endTime || '2037-12-31T23:59:59';
      try {
        if (want && !present) {
          // Grant: enroll identity + credentials copied from the source machine.
          const record = { ...base, validEnd: endFor(null) };
          let r = await isapi.upsertPerson(d, record, 'add');
          if (!r.ok) r = await isapi.upsertPerson(d, record, 'modify');
          if (!r.ok) throw new Error(isapi.describe(r));
          for (const c of cards) await isapi.addCard(d, employeeNo, c);
          for (const fp of prints) await isapi.addFingerprint(d, employeeNo, fp.fingerData, fp.fingerPrintID);
          for (const f of faces) await isapi.addFaceByModel(d, employeeNo, f.modelData);
          logSync(null, d.id, 'access-grant', true, { employeeNo });
          return { device_id: d.id, device: d.name, state: 'granted' };
        } else if (want && present && !enabled) {
          // Re-grant: un-block the existing enrollment.
          const r = await isapi.upsertPerson(d, { ...base, validEnd: endFor(existing), enabled: true }, 'modify');
          if (!r.ok) throw new Error(isapi.describe(r));
          logSync(null, d.id, 'access-grant', true, { employeeNo, unblocked: true });
          return { device_id: d.id, device: d.name, state: 'unblocked' };
        } else if (!want && present && enabled) {
          // Revoke: block at the door but keep profile + credentials enrolled.
          const r = await isapi.upsertPerson(d, { ...base, validEnd: endFor(existing), enabled: false }, 'modify');
          logSync(null, d.id, 'access-revoke', r.ok, { employeeNo, blocked: true, ...r });
          if (!r.ok) throw new Error(isapi.describe(r));
          return { device_id: d.id, device: d.name, state: 'blocked' };
        } else if (want && present && enabled && dEnd && dEnd !== existing.Valid?.endTime) {
          const r = await isapi.upsertPerson(d, { ...base, validEnd: dEnd }, 'modify');
          if (!r.ok) throw new Error(isapi.describe(r));
          return { device_id: d.id, device: d.name, state: 'updated' };
        }
        return { device_id: d.id, device: d.name, state: want ? 'unchanged' : (present ? 'blocked' : 'absent') };
      } catch (e) {
        return { device_id: d.id, device: d.name, state: 'error', error: String(e.message || e) };
      }
    }));
    const grantedDevs = results.filter((r) => r.state === 'granted' || r.state === 'unblocked').map((r) => r.device);
    const revokedDevs = results.filter((r) => r.state === 'blocked').map((r) => r.device);
    if (grantedDevs.length || revokedDevs.length) {
      logAudit(req.auth?.username || 'admin', 'ACCESS_PERMISSION_CHANGE', person.name || `User ${employeeNo}`, getClientIp(req), {
        employeeNo,
        granted: grantedDevs,
        revoked: revokedDevs,
        validEnd: validEnd || person.Valid?.endTime,
      });
    }
    invalidateRoster();
    // Newly added machines: copy fingerprints/cards/face there NOW (vault +
    // whatever the machines export) and report honestly what could not be copied.
    let credentials = { copied: 0, conflicts: [], needsRecapture: [] };
    const newIds = new Set(results.filter((r) => r.state === 'granted').map((r) => r.device_id));
    if (newIds.size) {
      try {
        const members = [{ dev: src, u: person }];
        for (const d of devices.filter((x) => newIds.has(x.id))) {
          const u = await isapi.getPerson(d, employeeNo).catch(() => null);
          if (u) members.push({ dev: d, u });
        }
        if (members.length > 1) {
          credentials = await syncCredentialGroup(members, newIds, { retryConflicts: true });
          credentials.conflicts = await Promise.all(credentials.conflicts.map(async (c) => ({ ...c, duplicateName: await holderName(c.duplicateWith) })));
          invalidateRoster();
        }
      } catch { /* the background sync retries */ }
    }
    res.json({ ok: true, results, credentials });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Edit a user's name and/or employee # across machines. Renaming is an
// in-place modify. Changing the employee # re-creates the person under the new
// number (with cards, fingerprints and face template) and deletes the old one,
// because the number is the device's primary key.
devicesRouter.post('/:id/users/:employeeNo/update', async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  const newName = req.body?.name ? String(req.body.name).trim() : null;
  const newNo = req.body?.newEmployeeNo ? String(req.body.newEmployeeNo).trim() : null;
  const ids = [...new Set((req.body?.device_ids || []).map(Number))].filter(Boolean);
  const targets = (await Promise.all((ids.length ? ids : [src.id]).map((id) => getDeviceById(id)))).filter(Boolean);
  const renumber = newNo && newNo !== employeeNo;
  const guard = await adminTargetError(req, src, employeeNo);
  if (guard) return res.status(403).json({ error: guard });
  const results = [];
  for (const dev of targets) {
    try {
      let p;
      try { p = await isapi.getPerson(dev, employeeNo); }
      catch (e) {
        if (isUnreachableErr(e) && !renumber && newName) {
          await queueOp(dev.id, 'rename', employeeNo, { name: newName }).catch(() => {});
          results.push({ device: dev.name, ok: true, queued: true });
          continue;
        }
        throw e;
      }
      if (!p) { results.push({ device: dev.name, ok: false, error: 'user not on this machine' }); continue; }
      if (renumber) {
        const clash = await isapi.getPerson(dev, newNo);
        if (clash) { results.push({ device: dev.name, ok: false, error: `#${newNo} is already taken by "${clash.name}"` }); continue; }
        const cards = await isapi.readCards(dev, employeeNo);
        const prints = await isapi.readFingerprints(dev, employeeNo);
        const faces = await isapi.readFaces(dev, employeeNo);
        const record = {
          employeeNo: newNo,
          name: newName || p.name || `User ${newNo}`,
          admin: !!p.localUIRight,
          enabled: p.Valid?.enable !== false,
          validBegin: p.Valid?.beginTime || '2020-01-01T00:00:00',
          validEnd: p.Valid?.endTime || '2037-12-31T23:59:59',
        };
        const r = await isapi.upsertPerson(dev, record, 'add');
        if (!r.ok) { results.push({ device: dev.name, ok: false, error: isapi.describe(r) }); continue; }
        for (const c of cards) await isapi.addCard(dev, newNo, c);
        for (const fp of prints) await isapi.addFingerprint(dev, newNo, fp.fingerData, fp.fingerPrintID);
        for (const f of faces) await isapi.addFaceByModel(dev, newNo, f.modelData);
        const del = await isapi.deletePerson(dev, employeeNo);
        logSync(null, dev.id, 'edit-user', del.ok, { from: employeeNo, to: newNo, name: record.name });
        results.push({ device: dev.name, ok: del.ok, error: del.ok ? undefined : isapi.describe(del) });
      } else if (newName && newName !== p.name) {
        const r = await isapi.upsertPerson(dev, {
          employeeNo,
          name: newName,
          admin: !!p.localUIRight,
          enabled: p.Valid?.enable !== false,
          validBegin: p.Valid?.beginTime || '2020-01-01T00:00:00',
          validEnd: p.Valid?.endTime || '2037-12-31T23:59:59',
        }, 'modify');
        logSync(null, dev.id, 'edit-user', r.ok, { employeeNo, name: newName });
        results.push({ device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
      } else {
        results.push({ device: dev.name, ok: true, unchanged: true });
      }
    } catch (e) {
      results.push({ device: dev.name, ok: false, error: String(e.message || e) });
    }
  }
  for (const dev of targets) invalidateRoster(dev.id);
  const okCount = results.filter((x) => x.ok).length;
  if (okCount > 0 && newName && !renumber) {
    // A machine that was offline (or missing from the caller's list) when the
    // rename happened must not keep the OLD name — that splits the person in
    // two and makes shared credentials look like a conflict. Queue the rename
    // for every other machine; replay applies it only where the person exists.
    const targetIds = new Set(targets.map((d) => d.id));
    const all = await getAllDevices();
    await Promise.all(all.filter((d) => !targetIds.has(d.id)).map((d) =>
      queueOp(d.id, 'rename', employeeNo, { name: newName }).catch(() => {})));
    // DB records are keyed by employee # + name — follow the rename.
    for (const table of ['WN_HIK_FpVault', 'WN_HIK_FaceVault', 'WN_HIK_Users']) {
      await run(`UPDATE dbo.${table} SET name=? WHERE employee_no=?`, [newName, employeeNo]).catch(() => {});
    }
  }
  if (okCount > 0) {
    logAudit(req.auth?.username || 'admin', 'USER_PROFILE_UPDATE', newName || `User ${employeeNo}`, getClientIp(req), {
      employeeNo,
      newName,
      newEmployeeNo: newNo || employeeNo,
    });
  }
  res.status(okCount ? 200 : 502).json({ ok: okCount > 0, results });
});

// Change a user's access level (admin/user) on the device. Reads the current
// record to preserve name/validity, then re-writes with the new localUIRight.
devicesRouter.post('/:id/users/:employeeNo/role', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  const admin = req.body?.role === 'admin';
  if ((req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Changing machine-admin level is dashboard-admin only.' });
  }
  try {
    let p;
    try { p = await isapi.getPerson(dev, employeeNo); }
    catch (e) {
      if (isUnreachableErr(e)) {
        await queueOp(dev.id, 'set-role', employeeNo, { admin }).catch(() => {});
        return res.json({ ok: true, queued: true, role: admin ? 'admin' : 'user' });
      }
      throw e;
    }
    if (!p) return res.status(404).json({ error: `no user ${employeeNo} on this machine` });
    const r = await isapi.upsertPerson(
      dev,
      {
        employeeNo,
        name: p.name || `User ${employeeNo}`,
        admin,
        validBegin: p.Valid?.beginTime || '2020-01-01T00:00:00',
        validEnd: p.Valid?.endTime || '2037-12-31T23:59:59',
      },
      'modify'
    );
    logSync(null, dev.id, `set-role:${admin ? 'admin' : 'user'}`, r.ok, { employeeNo, ...r });
    if (!r.ok) return res.status(502).json({ ok: false, error: isapi.describe(r) });
    logAudit(req.auth?.username || 'admin', 'ROLE_CHANGE', p.name || `User ${employeeNo}`, getClientIp(req), {
      employeeNo,
      role: admin ? 'admin' : 'user',
      previousRole: admin ? 'user' : 'admin',
    });
    res.json({ ok: true, role: admin ? 'admin' : 'user' });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Trigger the terminal to capture a fingerprint (it prompts the person to press
// their finger), then store the captured template against that user on the device.
// Structured "already registered under another ID" info for the dashboard,
// including the pair to open in Compare & merge.
async function dupInfo(kind, employeeNo, duplicateWith) {
  return { kind, employeeNo: String(employeeNo), duplicateWith: duplicateWith ? String(duplicateWith) : null, duplicateName: duplicateWith ? await holderName(duplicateWith) : null };
}

devicesRouter.post('/:id/users/:employeeNo/capture-fingerprint', liveOnly, async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const fingerNo = Number(req.body?.fingerNo) || 1;
  try {
    const cap = await isapi.captureFingerprint(dev, fingerNo);
    logSync(null, dev.id, 'capture-fingerprint', cap.ok, { employeeNo: req.params.employeeNo, ok: cap.ok, quality: cap.quality, statusString: cap.statusString });
    if (!cap.ok) return res.status(502).json({ ok: false, error: isapi.describe(cap) || 'Capture failed — no finger detected.' });
    const stored = await isapi.addFingerprint(dev, req.params.employeeNo, cap.fingerData, fingerNo);
    logSync(null, dev.id, 'store-fingerprint', stored.ok, { employeeNo: req.params.employeeNo, ...stored });
    if (!stored.ok) {
      if (stored.duplicateWith) {
        return res.status(502).json({ ok: false, error: await duplicateMessage(stored), duplicate: await dupInfo('fingerprint', req.params.employeeNo, stored.duplicateWith) });
      }
      return res.status(502).json({ ok: false, error: isapi.describe(stored) });
    }
    // Vault the template so machines coming online later (or new machines)
    // receive this fingerprint automatically — devices never export them.
    try {
      const person = await isapi.getPerson(dev, String(req.params.employeeNo)).catch(() => null);
      await saveFpTemplate(req.params.employeeNo, person?.name || '', fingerNo, cap.fingerData);
    } catch { /* vault is best-effort */ }
    // Replicate the captured template to EVERY machine this person exists on
    // (not just the ones a form had ticked — fingerprint templates cannot be
    // read back from a machine later, so capture time is the only chance).
    // Offline machines get the template queued and applied when they return.
    const emp = String(req.params.employeeNo);
    const requested = new Set((req.body?.replicate_device_ids || []).map(Number));
    const all = (await getAllDevices()).filter((d) => d.id !== dev.id);
    const replicated = await Promise.all(all.map(async (rdev) => {
      let hasUser = requested.has(rdev.id);
      if (!hasUser) {
        try {
          const users = await getRoster(rdev, 120000); // any reasonably fresh roster
          hasUser = users.some((u) => String(u.employeeNo) === emp);
        } catch { hasUser = false; /* offline and not explicitly requested */ }
      }
      if (!hasUser) return null;
      try {
        const rr = await isapi.addFingerprint(rdev, emp, cap.fingerData, fingerNo);
        logSync(null, rdev.id, 'store-fingerprint', rr.ok, { employeeNo: emp, ...rr });
        if (rr.duplicateWith) {
          return { device: rdev.name, device_id: rdev.id, ok: false, error: await duplicateMessage(rr), duplicate: await dupInfo('fingerprint', emp, rr.duplicateWith) };
        }
        return { device: rdev.name, device_id: rdev.id, ok: rr.ok, error: rr.ok ? undefined : isapi.describe(rr) };
      } catch (e) {
        if (isUnreachableErr(e)) {
          await queueOp(rdev.id, 'add-fp', emp, { fingerData: cap.fingerData, fingerNo }).catch(() => {});
          return { device: rdev.name, ok: true, queued: true };
        }
        return { device: rdev.name, ok: false, error: String(e.message || e) };
      }
    }));
    invalidateRoster();
    const repl = replicated.filter(Boolean);
    res.json({ ok: true, quality: cap.quality, replicated: repl, duplicates: repl.filter((x) => x.duplicate).map((x) => x.duplicate) });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Tag a card: prompt the terminal to read a card at its reader, then attach the
// captured card number to this user on the device.
devicesRouter.post('/:id/users/:employeeNo/capture-card', liveOnly, async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  try {
    const cap = await isapi.captureCard(dev);
    logSync(null, dev.id, 'capture-card', cap.ok, { employeeNo, ...cap });
    if (!cap.ok) return res.status(502).json({ ok: false, error: cap.error });
    const stored = await isapi.addCard(dev, employeeNo, cap.cardNo);
    logSync(null, dev.id, 'store-card', stored.ok, stored);
    if (!stored.ok)
      return res.status(502).json({ ok: false, cardNo: cap.cardNo, error: isapi.describe(stored) });
    // Replicate the tapped card to the user's other machines.
    const replicateIds = [...new Set((req.body?.replicate_device_ids || []).map(Number))]
      .filter((id) => id && id !== dev.id);
    const replicated = [];
    for (const rid of replicateIds) {
      const rdev = await getDeviceById(rid);
      if (!rdev) continue;
      try {
        const rr = await isapi.addCard(rdev, employeeNo, cap.cardNo);
        logSync(null, rdev.id, 'store-card', rr.ok, rr);
        replicated.push({ device: rdev.name, ok: rr.ok, error: rr.ok ? undefined : isapi.describe(rr) });
      } catch (e) {
        replicated.push({ device: rdev.name, ok: false, error: String(e.message || e) });
      }
    }
    invalidateRoster();
    res.json({ ok: true, cardNo: cap.cardNo, replicated });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Unlock (or control) many machines at once. Body: { device_ids?[], cmd? }.
// With no device_ids, applies to every machine.
devicesRouter.post('/door', liveOnly, async (req, res) => {
  const allowed = ['open', 'close', 'alwaysOpen', 'alwaysClose'];
  const cmd = allowed.includes(req.body?.cmd) ? req.body.cmd : 'open';
  const ids = Array.isArray(req.body?.device_ids) && req.body.device_ids.length
    ? [...new Set(req.body.device_ids.map(Number))]
    : (await getAllDevices()).map((d) => d.id);
  const results = await Promise.all(ids.map(async (id) => {
    const dev = await getDeviceById(id);
    if (!dev) return { device_id: id, ok: false, error: 'not found' };
    try {
      const r = await isapi.remoteControlDoor(dev, cmd);
      logSync(null, dev.id, `door:${cmd}`, r.ok, r);
      return { device_id: id, device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) };
    } catch (e) {
      if (isUnreachableErr(e)) {
        await queueOp(dev.id, 'door-control', null, { cmd });
        return { device_id: id, device: dev.name, ok: true, queued: true };
      }
      return { device_id: id, device: dev.name, ok: false, error: String(e.message || e) };
    }
  }));
  const okCount = results.filter((r) => r.ok).length;
  logAudit(req.auth?.username || 'admin', 'DOOR_UNLOCK_ALL', 'fleet', getClientIp(req), `cmd: ${cmd}, result: ${okCount}/${results.length}`);
  res.json({ ok: okCount > 0, okCount, total: results.length, results });
});

// Detach a card number from machines (removes it from whichever user holds it;
// the user profile itself stays). Defaults to every machine.
devicesRouter.post('/card/delete', liveOnly, async (req, res) => {
  const cardNo = String(req.body?.card_no || '').trim();
  if (!cardNo) return res.status(400).json({ error: 'card_no required' });
  const ids = Array.isArray(req.body?.device_ids) && req.body.device_ids.length
    ? [...new Set(req.body.device_ids.map(Number))]
    : (await getAllDevices()).map((d) => d.id);
  const results = (await Promise.all(ids.map(async (id) => {
    const dev = await getDeviceById(id);
    if (!dev) return null;
    try {
      const r = await isapi.deleteCard(dev, cardNo);
      logSync(null, dev.id, 'delete-card', r.ok, { cardNo, ...r });
      return { device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) };
    } catch (e) {
      return { device: dev.name, ok: false, error: String(e.message || e) };
    }
  }))).filter(Boolean);
  // reflect immediately on the Cards/Users pages
  for (const id of ids) invalidateRoster(id);
  if (!Array.isArray(req.body?.device_ids) || !req.body.device_ids.length) {
    // removed everywhere -> the card is unassigned now
    await run('UPDATE dbo.WN_HIK_Cards SET Employee_no = NULL, Employee_name = NULL WHERE Card_no = ?', [cardNo]).catch(() => {});
  }
  res.json({ ok: results.some((x) => x.ok), results });
});

// List the card numbers attached to one user on a device (with fast DB fallback).
devicesRouter.get('/:id/users/:employeeNo/cards', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  try {
    if (!dev.online) throw new Error('Device is offline');
    const cards = await isapi.readCards(dev, employeeNo, { timeout: 2000 });
    res.json({ ok: true, cards });
  } catch (e) {
    try {
      const emp = await getRow('SELECT card_no FROM dbo.WN_HIK_Employees WHERE employee_no = ?', [employeeNo]);
      if (emp?.card_no) {
        return res.json({ ok: true, cards: [String(emp.card_no)], fromDb: true });
      }
      const dbCards = await getRows('SELECT card_no FROM dbo.WN_HIK_Cards WHERE employee_no = ?', [employeeNo]);
      if (dbCards && dbCards.length) {
        return res.json({ ok: true, cards: dbCards.map((c) => String(c.card_no)), fromDb: true });
      }
    } catch {}
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Copy a just-stored face from the machine into the DB vault, replacing any
// older one, so it survives a wiped machine. The full vault sweep does not run
// in the cloud; this only talks to the one machine already in use. The machine
// may need a moment to build the template, hence the retries.
async function vaultFace(dev, employeeNo) {
  let error = 'the machine returned no face';
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 700));
    try {
      const faces = await isapi.readFaces(dev, employeeNo);
      if (!faces[0]?.modelData) continue;
      const person = await isapi.getPerson(dev, employeeNo);
      if (!person) { error = 'person not found on the machine'; continue; }
      await saveFaceTemplate(employeeNo, person.name || '', faces[0].modelData);
      logSync(null, dev.id, 'backup-face', true, { employeeNo });
      return true;
    } catch (e) { error = String(e.message || e); }
  }
  logSync(null, dev.id, 'backup-face', false, { employeeNo, error });
  return false;
}

// Enroll a face: the terminal shows its face-capture UI, the person looks at
// the camera, and the captured face is stored for this user on the device.
devicesRouter.post('/:id/users/:employeeNo/capture-face', liveOnly, async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  try {
    const cap = await isapi.captureFace(dev);
    logSync(null, dev.id, 'capture-face', cap.ok, { employeeNo, ok: cap.ok, error: cap.error });
    if (!cap.ok) return res.status(502).json({ ok: false, error: cap.error });
    const stored = await isapi.addFaceByImage(dev, employeeNo, cap.jpeg);
    logSync(null, dev.id, 'store-face', stored.ok, { employeeNo, ...stored });
    if (!stored.ok) {
      if (stored.duplicateKind === 'face') return res.status(502).json({ ok: false, error: await duplicateMessage(stored), duplicate: await dupInfo('face', employeeNo, stored.duplicateWith) });
      return res.status(502).json({ ok: false, error: isapi.describe(stored) });
    }
    const backedUp = await vaultFace(dev, employeeNo);
    // Replicate the captured face to the user's other machines.
    const replicateIds = [...new Set((req.body?.replicate_device_ids || []).map(Number))]
      .filter((id) => id && id !== dev.id);
    const replicated = [];
    for (const rid of replicateIds) {
      const rdev = await getDeviceById(rid);
      if (!rdev) continue;
      try {
        const rr = await isapi.addFaceByImage(rdev, employeeNo, cap.jpeg);
        logSync(null, rdev.id, 'store-face', rr.ok, { employeeNo, ...rr });
        if (rr.duplicateKind === 'face') replicated.push({ device: rdev.name, device_id: rdev.id, ok: false, error: await duplicateMessage(rr), duplicate: await dupInfo('face', employeeNo, rr.duplicateWith) });
        else replicated.push({ device: rdev.name, device_id: rdev.id, ok: rr.ok, error: rr.ok ? undefined : isapi.describe(rr) });
      } catch (e) {
        replicated.push({ device: rdev.name, ok: false, error: String(e.message || e) });
      }
    }
    invalidateRoster();
    res.json({ ok: true, backedUp, replicated, duplicates: replicated.filter((x) => x.duplicate).map((x) => x.duplicate) });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Delete a user's fingerprints (all slots) on the given machines, keeping
// face, cards and profile. Deleting on only some machines may be undone by
// the credential auto-sync if the template is exportable elsewhere.
devicesRouter.post('/:id/users/:employeeNo/delete-fingerprints', liveOnly, async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  const guard = await adminTargetError(req, src, employeeNo);
  if (guard) return res.status(403).json({ error: guard });
  const ids = [...new Set((req.body?.device_ids || []).map(Number))].filter(Boolean);
  const targets = (await Promise.all((ids.length ? ids : [src.id]).map((id) => getDeviceById(id)))).filter(Boolean);
  const results = await Promise.all(targets.map(async (dev) => {
    try {
      const r = await isapi.deleteFingerprint(dev, employeeNo);
      logSync(null, dev.id, 'delete-fingerprint', r.ok, { employeeNo, ...r });
      return { device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) };
    } catch (e) {
      return { device: dev.name, ok: false, error: String(e.message || e) };
    }
  }));
  invalidateRoster();
  const okCount = results.filter((x) => x.ok).length;
  res.status(okCount ? 200 : 502).json({ ok: okCount > 0, results });
});

// Delete a user's enrolled face(s) while keeping fingerprints, cards and the
// profile. Applies to every given machine — deleting on just one would be
// undone by the credential auto-sync copying the face back.
devicesRouter.post('/:id/users/:employeeNo/delete-face', liveOnly, async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const employeeNo = String(req.params.employeeNo);
  const ids = [...new Set((req.body?.device_ids || []).map(Number))].filter(Boolean);
  const targets = (await Promise.all((ids.length ? ids : [src.id]).map((id) => getDeviceById(id)))).filter(Boolean);
  const results = [];
  for (const dev of targets) {
    try {
      const r = await isapi.deleteFace(dev, employeeNo);
      logSync(null, dev.id, 'delete-face', r.ok, { employeeNo, ...r });
      results.push({ device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
    } catch (e) {
      results.push({ device: dev.name, ok: false, error: String(e.message || e) });
    }
  }
  const okCount = results.filter((x) => x.ok).length;
  res.status(okCount ? 200 : 502).json({ ok: okCount > 0, results });
});

// Attach a typed card number to an existing user on a device (no tap needed).
devicesRouter.post('/:id/users/:employeeNo/card', liveOnly, async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const cardNo = String(req.body?.card_no || '').trim();
  if (!cardNo) return res.status(400).json({ error: 'card_no required' });
  try {
    const r = await isapi.addCard(dev, String(req.params.employeeNo), cardNo);
    logSync(null, dev.id, 'store-card', r.ok, { employeeNo: req.params.employeeNo, cardNo, ...r });
    if (!r.ok) return res.status(502).json({ ok: false, error: isapi.describe(r) });
    logAudit(req.auth?.username || 'admin', 'CARD_ASSIGN', `User ${req.params.employeeNo}`, getClientIp(req), {
      employeeNo: req.params.employeeNo,
      cardNo,
      device: dev.name,
    });
    // reflect immediately: stale card-table snapshots made a successful
    // assign look like nothing happened for up to an hour
    invalidateRoster(dev.id);
    const holderName = await getRow('SELECT TOP 1 name FROM dbo.WN_HIK_Users WHERE employee_no = ?', [String(req.params.employeeNo)]).catch(() => null);
    await run('UPDATE dbo.WN_HIK_Cards SET Employee_no = ?, Employee_name = ? WHERE Card_no = ?',
      [String(req.params.employeeNo), holderName?.name || null, cardNo]).catch(() => {});
    res.json({ ok: true, cardNo });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Remote door control from the dashboard (default: momentary unlock).
devicesRouter.post('/:id/door', liveOnly, async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  const allowed = ['open', 'close', 'alwaysOpen', 'alwaysClose'];
  const cmd = allowed.includes(req.body?.cmd) ? req.body.cmd : 'open';
  try {
    const r = await isapi.remoteControlDoor(dev, cmd);
    logSync(null, dev.id, `door:${cmd}`, r.ok, r);
    logAudit(req.auth?.username || 'admin', 'DOOR_UNLOCK', dev.name, getClientIp(req), `cmd: ${cmd}, status: ${r.ok ? 'success' : 'failed'}`);
    res.status(r.ok ? 200 : 502).json({ ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
  } catch (e) {
    if (isUnreachableErr(e)) {
      await queueOp(dev.id, 'door-control', null, { cmd });
      logAudit(req.auth?.username || 'admin', 'DOOR_UNLOCK_QUEUED', dev.name, getClientIp(req), `cmd: ${cmd}, status: queued for LAN agent`);
      return res.json({ ok: true, queued: true, message: 'Door unlock queued for local agent' });
    }
    logSync(null, dev.id, `door:${cmd}`, false, String(e.message || e));
    logAudit(req.auth?.username || 'admin', 'DOOR_UNLOCK_FAILED', dev.name, getClientIp(req), `cmd: ${cmd}, error: ${String(e.message || e).slice(0, 100)}`);
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Copy one enrolled person (identity + cards + fingerprints) from this device to
// one or more target machines, with a chosen access-until deadline enforced by
// the terminal itself. Face photos cannot be exported from a device.
devicesRouter.post('/:id/users/:employeeNo/copy', liveOnly, async (req, res) => {
  const src = await getDeviceById(req.params.id);
  if (!src) return res.status(404).json({ error: 'source machine not found' });
  const employeeNo = String(req.params.employeeNo);
  const targetIds = [...new Set((req.body.target_device_ids || []).map(Number))].filter(
    (id) => id && id !== src.id
  );
  if (!targetIds.length) return res.status(400).json({ error: 'pick at least one target machine' });
  if ((req.auth?.role || 'user') !== 'admin') {
    return res.status(403).json({ error: 'Copying a user between machines is admin-only — use Machine access (Entrance group + one room) instead.' });
  }
  const validEnd = req.body.valid_end || null;
  const validBegin = req.body.valid_begin || null;

  try {
    const person = await isapi.getPerson(src, employeeNo);
    if (!person) return res.status(404).json({ error: `no user ${employeeNo} on source machine` });
    const cards = await isapi.readCards(src, employeeNo);
    const prints = await isapi.readFingerprints(src, employeeNo);
    let faces = [];
    try { faces = await isapi.readFaces(src, employeeNo); } catch { /* face export unsupported */ }

    const results = await Promise.all(targetIds.map(async (tid) => {
      const dev = await getDeviceById(tid);
      if (!dev) return { device_id: tid, state: 'error', error: 'target not found' };
      const detail = { cards: 0, fingerprints: 0, conflicts: [] };
      try {
        const record = {
          employeeNo,
          name: person.name || `User ${employeeNo}`,
          admin: !!person.localUIRight, // preserve access level from source
          validBegin: validBegin || person.Valid?.beginTime || '2020-01-01T00:00:00',
          validEnd: validEnd || person.Valid?.endTime || '2037-12-31T23:59:59',
        };
        let r = await isapi.upsertPerson(dev, record, 'add');
        if (!r.ok) r = await isapi.upsertPerson(dev, record, 'modify');
        logSync(null, dev.id, 'copy-person', r.ok, { from: src.id, employeeNo, ...r });
        if (!r.ok) throw new Error(isapi.describe(r));

        for (const cardNo of cards) {
          const c = await isapi.addCard(dev, employeeNo, cardNo);
          if (c.ok) detail.cards++;
          logSync(null, dev.id, 'copy-card', c.ok, c);
        }
        for (const fp of prints) {
          const p = await isapi.addFingerprint(dev, employeeNo, fp.fingerData, fp.fingerPrintID);
          if (p.ok) detail.fingerprints++;
          else if (p.duplicateWith) detail.conflicts.push({ kind: 'fingerprint', error: await duplicateMessage(p), ...(await dupInfo('fingerprint', employeeNo, p.duplicateWith)) });
          logSync(null, dev.id, 'copy-fingerprint', p.ok, { employeeNo, ...p });
        }
        detail.faces = 0;
        for (const f of faces) {
          const fr = await isapi.addFaceByModel(dev, employeeNo, f.modelData);
          if (fr.ok) detail.faces++;
          else if (fr.duplicateKind === 'face') detail.conflicts.push({ kind: 'face', error: await duplicateMessage(fr), ...(await dupInfo('face', employeeNo, fr.duplicateWith)) });
          logSync(null, dev.id, 'copy-face', fr.ok, { employeeNo, ...fr });
        }
        return { device_id: tid, device: dev.name, state: 'copied', ...detail };
      } catch (e) {
        return { device_id: tid, device: dev.name, state: 'error', error: String(e.message || e) };
      }
    }));
    invalidateRoster();
    res.json({ ok: true, employeeNo, name: person.name, cards: cards.length, fingerprints: prints.length, results });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

devicesRouter.get('/:id/capabilities', async (req, res) => {
  const dev = await getDeviceById(req.params.id);
  if (!dev) return res.status(404).json({ error: 'not found' });
  try {
    const caps = await isapi.getCapabilities(dev);
    res.json({ ok: true, caps });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});
