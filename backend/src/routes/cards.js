import { Router } from 'express';
import { getRow, getRows, run, sp, getAllDevices, logSync } from '../db.js';
import { hiddenDevSql, hiddenDeviceIds } from '../access.js';
import { syncEmployee } from '../sync.js';
import * as isapi from '../isapi.js';
import { getRoster, getCardTable } from '../machineCache.js';

export const cardsRouter = Router();

// id of the logged-in dashboard account (the session cookie carries the
// username) — recorded on card create/update as Created_by / Updated_by.
async function dashUserId(req) {
  try {
    const r = await getRow('SELECT id FROM dbo.WN_HIK_DashboardUsers WHERE username = ?', [String(req.auth?.username || '')]);
    return r?.id ?? null;
  } catch { return null; }
}

// A "card" is a person record on the device (kind='card') whose purpose is to
// carry one RFID card. Hik machines require every card to attach to an
// employeeNo, so each card assignment is backed by a minimal person record.
async function withGrants(row) {
  const grants = await getRows(
    `SELECT g.device_id, g.sync_state, g.last_error, d.Device_Name AS device_name
     FROM dbo.WN_HIK_AccessGrants g JOIN dbo.WN_HIK_Devices d ON d.id = g.device_id
     WHERE g.employee_id = ?${hiddenDevSql('g.device_id')}`,
    [row.id]
  );
  return { ...row, grants };
}



// Is this card on a machine the signed-in account may not use?
async function hiddenGrantsOf(cardId) {
  const hidden = await hiddenDeviceIds();
  if (!hidden.size) return [];
  return (await getRows('SELECT device_id FROM dbo.WN_HIK_AccessGrants WHERE employee_id = ?', [Number(cardId)])).filter((g) => hidden.has(Number(g.device_id)));
}

async function cardRows() {
  let rows = await getRows(`SELECT * FROM dbo.WN_HIK_Employees WHERE kind='card' ORDER BY id DESC`);
  // Cards used only at another location are not this account's business;
  // cards on no machine at all stay listed so they can be assigned.
  const hidden = await hiddenDeviceIds();
  if (hidden.size) {
    const seen = new Set(); const elsewhere = new Set();
    for (const g of await getRows('SELECT employee_id, device_id FROM dbo.WN_HIK_AccessGrants')) (hidden.has(Number(g.device_id)) ? elsewhere : seen).add(g.employee_id);
    rows = rows.filter((r) => seen.has(r.id) || !elsewhere.has(r.id));
  }
  try {
    const dash = await getRows('SELECT id, username FROM dbo.WN_HIK_DashboardUsers');
    const uname = new Map(dash.map((u) => [u.id, u.username]));
    for (const r of rows) {
      r.created_by_name = uname.get(r.created_by) || null;
      r.updated_by_name = uname.get(r.updated_by) || null;
    }
  } catch { /* names best-effort */ }
  return Promise.all(rows.map(withGrants));
}

// List all cards with their machines + sync state, enriched with holder
// info read from the database (falling back to hardware scan only if needed on-prem).
cardsRouter.get('/', async (req, res) => {
  try {
    let registry = await cardRows();
    const holders = new Map(); // cardNo -> [{ device, device_id, employeeNo, name }]

    // Fast DB-backed holder resolution so the Cards page loads in ~10ms
    try {
      const holderRows = await getRows(
        `SELECT e.employee_no AS employeeNo, e.name, e.card_no AS cardNo, d.Device_Name AS device, d.id AS device_id
         FROM dbo.WN_HIK_Employees e
         JOIN dbo.WN_HIK_AccessGrants g ON g.employee_id = e.id
         JOIN dbo.WN_HIK_Devices d ON d.id = g.device_id
         WHERE e.card_no IS NOT NULL AND (e.kind != 'card' OR e.kind IS NULL) AND g.sync_state != 'removing'${hiddenDevSql('g.device_id')}`
      );
      for (const h of holderRows) {
        const no = String(h.cardNo);
        if (!holders.has(no)) holders.set(no, []);
        holders.get(no).push({
          device: h.device,
          device_id: h.device_id,
          employeeNo: String(h.employeeNo),
          name: h.name || null,
        });
      }
    } catch {}

    // Resolve member names from DB once (sub-millisecond query, avoiding WAN roster scans)
    // Names for holders: members from WN_HIK_Users, visitors from their own
    // records. Card rows are EXCLUDED — their employee_no mirrors the holder,
    // and mapping it to the card's label would mislabel real members.
    const memberRows = await getRows('SELECT employee_no, name FROM dbo.WN_HIK_Users').catch(() => []);
    const visitorRows = await getRows("SELECT employee_no, name FROM dbo.WN_HIK_Employees WHERE kind='visitor' AND employee_no IS NOT NULL").catch(() => []);
    const nameCache = new Map([...memberRows, ...visitorRows].map((u) => [String(u.employee_no), u.name || null]));

    // Read card assignments from fast snapshot cache (with a 2s per-device timeout guard)
    const devices = (await getAllDevices()).filter((d) => d.online);
    const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));
    await Promise.all(devices.map(async (dev) => {
      try {
        const all = await Promise.race([getCardTable(dev, 3600000), timeout(2000)]);
        for (const c of all) {
          const no = String(c.cardNo);
          const emp = String(c.employeeNo);
          if (!holders.has(no)) holders.set(no, []);
          const list = holders.get(no);
          if (!list.some((h) => h.device_id === dev.id && h.employeeNo === emp)) {
            list.push({ device: dev.name, device_id: dev.id, employeeNo: emp, name: nameCache.get(emp) ?? null });
          }
        }
      } catch { /* skip slow or offline terminal */ }
    }));

    res.json(registry.map((r) => ({
      ...r,
      // employee_no mirrors the holder, so every machine holder is real
      assigned: holders.get(String(r.card_no)) || [],
    })));
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Create a card entry and grant it to a set of machines in one shot.
// body: { card_no, label?, valid_begin?, valid_end?, auto_delete?, device_ids?[] }
cardsRouter.post('/', async (req, res) => {
  const { card_no, label, valid_begin, valid_end, auto_delete } = req.body;
  if (!card_no) return res.status(400).json({ error: 'card_no required' });
  try {
    const hidden = await hiddenDeviceIds();
    const deviceIds = [...new Set((req.body.device_ids || []).map(Number))].filter((d) => d && !hidden.has(d));
    // No person number until the card is assigned to someone — employee_no
    // then mirrors the holder (kept current by the reconciler).
    const name = (label && label.trim()) || `Card ${card_no}`;
    const created = await sp('WN_HIK_Card_Register', {
      employee_no: null, name, card_no: String(card_no),
      valid_begin: valid_begin || null, valid_end: valid_end || null,
      auto_delete: auto_delete ? 1 : 0,
      created_by: await dashUserId(req),
    });
    const newId = Number(created[0]?.id);
    for (const did of deviceIds) {
      await sp('WN_HIK_Grant_Ensure', { employee_id: newId, device_id: did });
    }
    res.json({ id: newId });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

// Update card number / label / validity.
cardsRouter.put('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await getRow(`SELECT * FROM dbo.WN_HIK_Employees WHERE id=? AND kind='card'`, [id]);
  if (!row) return res.status(404).json({ error: 'not found' });
  const map = { card_no: 'card_no', label: 'name', valid_begin: 'valid_begin', valid_end: 'valid_end', auto_delete: 'auto_delete', notes: 'notes' };
  const updates = [];
  const vals = [];
  for (const [key, col] of Object.entries(map)) {
    if (req.body[key] !== undefined) {
      updates.push(`${col}=?`);
      vals.push(key === 'auto_delete' ? (req.body[key] ? 1 : 0) : req.body[key]);
    }
  }
  if (updates.length) {
    updates.push('Updated_by=?', 'Updated_on=SYSDATETIME()');
    vals.push(await dashUserId(req));
    vals.push(id);
    await run(`UPDATE dbo.WN_HIK_Cards SET ${updates.join(', ')} WHERE id=?`, vals);
  }

  // If the access period changed, also apply it to every USER holding this card
  // on any machine. Machines enforce validity per person, so this updates the
  // holder's Valid Period there (all their credentials on that machine).
  const applied = [];
  const wantsWindow = req.body.valid_end !== undefined || req.body.valid_begin !== undefined;
  const fresh0 = wantsWindow ? await getRow(`SELECT * FROM dbo.WN_HIK_Employees WHERE id=?`, [id]) : null;
  // Apply the window only when one is actually set — and in PARALLEL: the
  // old sequential 55-machine crawl blew past the serverless time cap and
  // the whole save died silently.
  if (fresh0?.card_no && (fresh0.valid_begin || fresh0.valid_end)) {
    const fresh = fresh0;
    {
      const devices = (await getAllDevices()).filter((d) => d.online);
      await Promise.all(devices.map(async (dev) => {
        try {
          const all = await getCardTable(dev, 3600000);
          for (const c of all) {
            if (String(c.cardNo) !== String(fresh.card_no)) continue;
            const p = await isapi.getPerson(dev, c.employeeNo);
            if (!p) continue;
            const r = await isapi.upsertPerson(dev, {
              employeeNo: String(c.employeeNo),
              name: p.name || `User ${c.employeeNo}`,
              admin: !!p.localUIRight,
              enabled: p.Valid?.enable !== false,
              validBegin: fresh.valid_begin || p.Valid?.beginTime || '2020-01-01T00:00:00',
              validEnd: fresh.valid_end || p.Valid?.endTime || '2037-12-31T23:59:59',
            }, 'modify');
            logSync(null, dev.id, 'card-expiry', r.ok, { cardNo: fresh.card_no, employeeNo: String(c.employeeNo), validEnd: fresh.valid_end });
            applied.push({ device: dev.name, employeeNo: String(c.employeeNo), name: p.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
          }
        } catch {
          applied.push({ device: dev.name, ok: false, error: 'unreachable' });
        }
      }));
    }
  }
  res.json({ ok: true, applied });
});

// Set the exact set of machines this card is on (adds new, marks removed for cleanup).
cardsRouter.put('/:id/grants', async (req, res) => {
  const id = Number(req.params.id);
  const row = await getRow(`SELECT * FROM dbo.WN_HIK_Employees WHERE id=? AND kind='card'`, [id]);
  if (!row) return res.status(404).json({ error: 'not found' });
  // grants on another location's machines are neither added nor removed here
  const hidden = await hiddenDeviceIds();
  const wanted = new Set((req.body.device_ids || []).map(Number).filter((d) => !hidden.has(d)));
  const existing = (await getRows('SELECT * FROM dbo.WN_HIK_AccessGrants WHERE employee_id=?', [id])).filter((g) => !hidden.has(Number(g.device_id)));
  const existingIds = new Set(existing.map((g) => g.device_id));
  for (const did of wanted) {
    if (!existingIds.has(did)) {
      await sp('WN_HIK_Grant_Ensure', { employee_id: id, device_id: did });
    }
  }
  for (const g of existing) {
    if (!wanted.has(g.device_id)) {
      await run(`UPDATE dbo.WN_HIK_AccessGrants SET sync_state='removing' WHERE id=?`, [g.id]);
    }
  }
  res.json({ ok: true });
});

// Push this card to its assigned machines now.
cardsRouter.post('/:id/sync', async (req, res) => {
  const row = await getRow(`SELECT * FROM dbo.WN_HIK_Employees WHERE id=? AND kind='card'`, [Number(req.params.id)]);
  if (!row) return res.status(404).json({ error: 'not found' });
  try {
    const results = await syncEmployee(Number(req.params.id));
    res.json({ ok: true, results });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Remove this card from every machine and delete the entry. Device cleanup runs
// inline; the row is dropped afterward so the Cards list stays clean. The card
// number is also detached from ANY user holding it on ANY machine, so every
// access linked to this card is blocked.
cardsRouter.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await getRow(`SELECT * FROM dbo.WN_HIK_Employees WHERE id=? AND kind='card'`, [id]);
  if (!row) return res.status(404).json({ error: 'not found' });
  if ((await hiddenGrantsOf(id)).length) return res.status(403).json({ error: 'This card is also used at another location — ask an admin to delete it.' });
  await sp('WN_HIK_Grant_MarkRemoving', { employee_id: id });
  let results = [];
  try {
    results = await syncEmployee(id); // removes the card-person from its granted devices
  } catch (e) {
    // fall through: we still drop the row below, but report the error
    return res.status(502).json({ ok: false, error: String(e.message || e) });
  }
  // Detach the card number itself from every machine — it may have been
  // assigned to real users, and deleting the card must block that access too.
  const detached = [];
  if (row.card_no) {
    const devices = await getAllDevices();
    for (const dev of devices) {
      try {
        const r = await isapi.deleteCard(dev, String(row.card_no));
        logSync(null, dev.id, 'delete-card', r.ok, { cardNo: row.card_no, ...r });
        detached.push({ device: dev.name, ok: r.ok });
      } catch (e) {
        detached.push({ device: dev.name, ok: false, error: String(e.message || e) });
      }
    }
  }
  await run('DELETE FROM dbo.WN_HIK_Cards WHERE id=?', [id]);
  res.json({ ok: true, results, detached });
});

export default cardsRouter;
