// Background jobs: expiry enforcement, clock sync, machine watchdog, and
// cross-machine credential sync. The MACHINES block people after their Valid
// Period natively — these jobs handle the extras (status flips, auto-delete,
// keeping credentials identical everywhere).
import cron from 'node-cron';
import { getRow, getRows, getAllDevices, getDeviceById, sp, run, logSync, isUnreachableErr, getFpTemplates, saveFpTemplate, saveFaceTemplate, getFaceTemplate, withTransaction } from './db.js';
import * as isapi from './isapi.js';
import { syncAllPending } from './sync.js';
import { getRoster, invalidateRoster } from './machineCache.js';
import { migrateRenewedBookings } from './routes/bookings.js';
import { categoryLabel } from './eventCategories.js';

function nowLocalIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`;
}

export async function runExpiryPass() {
  const now = nowLocalIso();
  // WN_HIK_Expiry_Run flips status to 'expired' and returns the affected rows.
  const expired = await sp('WN_HIK_Expiry_Run', { now });

  for (const emp of expired) {
    logSync(emp.id, null, 'expire', true, `expired at ${now}`);
    if (emp.auto_delete) {
      // A CARD record's employee_no is its holder — deleting that person
      // would wipe a real member. For cards, remove the card itself; only
      // visitor records (their own throwaway identities) delete the person.
      const rec = await getRow('SELECT kind, card_no FROM dbo.WN_HIK_Employees WHERE id=?', [emp.id]).catch(() => null);
      const isCard = rec?.kind === 'card';
      const grants = await getRows('SELECT * FROM dbo.WN_HIK_AccessGrants WHERE employee_id=?', [emp.id]);
      for (const g of grants) {
        const dev = await getDeviceById(g.device_id);
        if (!dev) continue;
        try {
          const r = isCard && rec?.card_no
            ? await isapi.deleteCard(dev, String(rec.card_no))
            : await isapi.deletePerson(dev, emp.employee_no);
          logSync(emp.id, dev.id, isCard ? 'auto-delete-card' : 'auto-delete', r.ok, r);
        } catch (e) {
          logSync(emp.id, dev.id, 'auto-delete', false, String(e.message || e));
        }
      }
      await run('DELETE FROM dbo.WN_HIK_AccessGrants WHERE employee_id=?', [emp.id]);
    }
  }
  return { checkedAt: now, expiredCount: expired.length };
}

// Write the server's clock to every machine. A drifted machine clock makes
// valid people look expired at the door — this makes that impossible.
export async function runClockSync() {
  const devices = (await getAllDevices()).filter((d) => d.online);
  if (!devices.length) return [];
  const results = [];
  const now = Date.now();
  await Promise.all(devices.map(async (dev) => {
    try {
      const devTime = await isapi.getDeviceTime(dev).catch(() => null);
      let driftSec = null;
      if (devTime && !Number.isNaN(devTime.getTime())) {
        driftSec = Math.round(Math.abs(now - devTime.getTime()) / 1000);
      }
      const r = await isapi.setDeviceTime(dev);
      const detail = driftSec !== null
        ? `clock synced to server (drift was ${driftSec}s)`
        : (r.ok ? 'clock set to server time' : r);
      logSync(null, dev.id, driftSec && driftSec > 15 ? 'clock-drift-warning' : 'time-sync', r.ok, detail);
      results.push({ device: dev.name, ok: r.ok, driftSec });
    } catch (e) {
      logSync(null, dev.id, 'time-sync', false, String(e.message || e));
      results.push({ device: dev.name, ok: false });
    }
  }));
  return results;
}

// Ping every machine; update online/last_seen and log transitions so the
// dashboard can show offline alerts.
export async function runOnlineCheck() {
  const devices = await getAllDevices();
  // Cloud mode: never sweep the whole fleet. Rapid connects across dozens of
  // DEAD forwarded ports is exactly the signature the office router's
  // port-scan protection bans on (it blackholed the deployment on
  // 2026-09-10). Connecting to ports with a live service behind them is
  // normal traffic — the dashboard did that safely for weeks. So from the
  // cloud: probe every machine that was online (live ports), plus ONE
  // rotating offline machine per pass to notice recoveries. Full sweeps run
  // from the local/PK side, or from the cloud once the router is configured
  // and CLOUD_CAN_SCAN=1 is set in Vercel env.
  const gentle = !!(process.env.VERCEL && !process.env.CLOUD_CAN_SCAN);
  let targets = devices;
  if (gentle) {
    const online = devices.filter((d) => d.online);
    const offline = devices.filter((d) => !d.online);
    targets = online;
    if (offline.length) {
      let idx = 0;
      try { idx = Number((await sp('WN_HIK_Settings_Get', { key: 'offline_probe_idx' }))[0]?.value) || 0; } catch { /* start at 0 */ }
      targets = [...online, offline[idx % offline.length]];
      sp('WN_HIK_Settings_Set', { key: 'offline_probe_idx', value: String((idx + 1) % offline.length) }).catch(() => {});
    }
    if (!targets.length) return { checked: 0, changed: 0, cameOnline: [] };
  }
  let changed = 0;
  const cameOnline = [];
  const cameOnlineDevs = [];
  const results = await Promise.all(targets.map(async (dev) => {
    try {
      // Short timeout: on Vercel this runs inside a request with a 60s cap.
      // The per-site connection limiter paces these 2 at a time.
      await isapi.getDeviceInfo(dev, { timeout: 2000, attempts: 1 });
      return { dev, up: true };
    } catch { return { dev, up: false }; }
  }));

  const allDown = targets.length > 0 && !results.some((r) => r.up);
  if (allDown) {
    console.warn('[online] all probed machines unreachable — updating statuses to offline');
    sp('WN_HIK_Settings_Set', { key: 'path_blocked_at', value: String(Date.now()) }).catch(() => {});
  } else {
    sp('WN_HIK_Settings_Set', { key: 'path_blocked_at', value: '0' }).catch(() => {});
  }

  for (const { dev, up } of results) {
    if (up) {
      if (!dev.online) { changed++; cameOnline.push(dev.name); cameOnlineDevs.push(dev); logSync(null, dev.id, 'online', true, 'machine is reachable again'); }
      await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 1 });
    } else {
      if (dev.online) { changed++; logSync(null, dev.id, 'offline', false, 'machine stopped responding'); }
      await sp('WN_HIK_Device_SetOnline', { device_id: dev.id, online: 0 });
    }
  }
  // A machine that just came back gets reconciled right away: queued ops
  // first, then the credential sync copies fingerprints/cards/faces for every
  // person matched by employee # + name. (On serverless the watcher and the
  // next online check pick this up instead of a background task.)
  if (cameOnline.length && !process.env.VERCEL) {
    (async () => {
      // Clock first: a machine that was offline missed the daily 04:00 sync,
      // and a drifted clock makes valid people look expired at the door.
      await Promise.all(cameOnlineDevs.map(async (d) => {
        try {
          const r = await isapi.setDeviceTime(d);
          logSync(null, d.id, 'time-sync', r.ok, 'clock set after coming online');
        } catch { /* next daily sync catches it */ }
      }));
      try { await replayPendingOps(); } catch { /* retried by the watcher */ }
      try {
        const pendingSyncs = await syncAllPending();
        if (pendingSyncs?.length) console.log(`[online] ${cameOnline.join(', ')} back — pushed ${pendingSyncs.length} pending access grant(s)`);
      } catch (e) { console.error('[online] pending grant sync failed:', e); }
      try {
        const r = await runCredentialSync();
        if (r.copied) console.log(`[online] ${cameOnline.join(', ')} back — synced ${r.copied} credential(s)`);
      } catch { /* retried by the watcher */ }
    })();
  }
  return { checked: devices.length, changed, cameOnline };
}

// Keep credentials identical for the same person across machines. A person is
// matched ONLY when both employee # AND name are equal on the machines. Any
// fingerprint, card or face present on one machine and missing on another is
// copied over — so enrolling at one machine propagates everywhere.
export async function runCredentialSync() {
  const devices = (await getAllDevices()).filter((d) => d.online);
  if (devices.length < 2) return { copied: 0 };

  const rosters = (await Promise.all(devices.map(async (dev) => {
    try { return { dev, users: await getRoster(dev) }; }
    catch { return null; } /* unreachable — skip this machine this round */
  }))).filter(Boolean);
  if (rosters.length < 2) return { copied: 0 };

  const groups = new Map(); // `${employeeNo}||${name}` -> [{dev, u}]
  for (const r of rosters) {
    for (const u of r.users) {
      const key = `${u.employeeNo}||${String(u.name || '').trim().toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ dev: r.dev, u });
    }
  }

  let copied = 0;
  const conflicts = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const r = await syncCredentialGroup(members);
    copied += r.copied;
    conflicts.push(...r.conflicts);
  }
  if (copied > 0) invalidateRoster();
  return { copied, conflicts: conflicts.length };
}

// A machine refuses to enroll a finger that is already registered under a
// DIFFERENT employee number ("Duplicate fingerprint of employee #1054"). That
// is NOT a copy: it means the same physical person exists as two records. The
// refusal is remembered here so the periodic sync does not hammer the machines
// every 5 minutes; a manual Fix (retryConflicts) always tries again.
const _dupRefused = new Map(); // `${deviceId}:${emp}:${finger}` -> { at, duplicateWith }
const DUP_RETRY_MS = 6 * 3600000;
function recentDupRefusal(deviceId, emp, fid) {
  const e = _dupRefused.get(`${deviceId}:${emp}:${fid}`);
  return e && Date.now() - e.at < DUP_RETRY_MS ? e : null;
}

// Copy the union of ONE person's fingerprints, cards and face template to
// every machine in `members` ([{dev, u}]) that lacks them. Used by the
// periodic credential sync and by the dashboard's per-person Fix button.
// Returns { copied, conflicts, needsRecapture }:
//  - copied: credentials really written to a machine (a refusal is NOT counted)
//  - conflicts: machines that refused because the finger is registered under
//    another employee number there (the same person has two records)
//  - needsRecapture: credentials that exist somewhere but no template is
//    available to copy (machines cannot export it, vault empty) — re-scan once
export async function syncCredentialGroup(members, onlyDeviceIds = null, opts = {}) {
  let copied = 0;
  const conflicts = [];
  const needsRecapture = [];
  if (members.length < 2) return { copied, conflicts, needsRecapture };
  const employeeNo = String(members[0].u.employeeNo);
  const personName = members[0].u.name;
  // onlyDeviceIds: write just to these machines (the union is still read from
  // ALL members so nothing is missed) — lets the UI batch for progress.
  const writable = (m) => !onlyDeviceIds || onlyDeviceIds.has(m.dev.id);

  // Fingerprints: union by finger slot. Machines can't export templates, so
  // the DB vault (filled at capture time) is the primary source; anything a
  // machine does export is unioned in too.
  try {
    // Per-machine error handling everywhere: one unreachable machine must
    // only skip itself, not abort the sync for the other 49.
    const sets = (await Promise.all(members.map(async (m) => {
      try { return { m, prints: await isapi.readFingerprints(m.dev, employeeNo) }; }
      catch { return null; } /* unreachable this round */
    }))).filter(Boolean);
    const union = new Map();
    try {
      for (const v of await getFpTemplates(employeeNo, personName)) union.set(Number(v.finger_no) || 1, v.template);
    } catch { /* vault unavailable — machine reads only */ }
    for (const s of sets) for (const p of s.prints) if (!union.has(p.fingerPrintID)) union.set(p.fingerPrintID, p.fingerData);
    // Anything a machine exported that the vault lacks: vault it now, so the
    // template survives even if every machine holding it dies later.
    for (const s of sets) for (const p of s.prints) {
      if (p.fingerData) saveFpTemplate(employeeNo, personName, p.fingerPrintID || 1, p.fingerData).catch(() => {});
    }
    const maxFP = Math.max(0, ...members.map((m) => Number(m.u.numOfFP) || 0));
    const lacking = members.filter((m) => writable(m) && (Number(m.u.numOfFP) || 0) < Math.max(maxFP, union.size));
    if (maxFP > union.size && lacking.length) {
      // a finger exists on some machine but there is no template to copy it from
      needsRecapture.push({
        employeeNo, name: personName, what: 'fingerprint',
        deviceIds: lacking.map((m) => m.dev.id),
        reason: union.size ? `only ${union.size} of ${maxFP} fingerprint template(s) are available to copy` : 'no fingerprint template is stored anywhere and the machines will not export it',
      });
    }
    await Promise.all(sets.filter((s) => writable(s.m)).map(async (s) => {
      try {
        if (Number(s.m.u.numOfFP) >= union.size && union.size) return; // already complete
        const have = new Set(s.prints.map((p) => p.fingerPrintID));
        for (const [fid, data] of union) {
          if (have.has(fid)) continue;
          const prior = !opts.retryConflicts ? recentDupRefusal(s.m.dev.id, employeeNo, fid) : null;
          if (prior) { // refused recently — report it without poking the machine again
            conflicts.push({ deviceId: s.m.dev.id, deviceName: s.m.dev.name, employeeNo, duplicateWith: prior.duplicateWith });
            continue;
          }
          const r = await isapi.addFingerprint(s.m.dev, employeeNo, data, fid);
          const already = /alreadyexist/i.test(String(r.subStatusCode || ''));
          logSync(null, s.m.dev.id, 'sync-fingerprint', r.ok || already, {
            employeeNo,
            fingerPrintID: fid,
            ...(r.errorMsg ? { error: r.errorMsg } : {}),
            ...(r.duplicateWith ? { duplicateWith: r.duplicateWith, refused: true, note: `Finger is registered under employee #${r.duplicateWith} on this machine — NOT copied` } : {}),
          });
          if (r.duplicateWith) {
            _dupRefused.set(`${s.m.dev.id}:${employeeNo}:${fid}`, { at: Date.now(), duplicateWith: String(r.duplicateWith) });
            conflicts.push({ deviceId: s.m.dev.id, deviceName: s.m.dev.name, employeeNo, duplicateWith: String(r.duplicateWith) });
          } else if (r.ok) {
            _dupRefused.delete(`${s.m.dev.id}:${employeeNo}:${fid}`);
            copied++;
          }
        }
      } catch { /* this machine only — retried next round */ }
    }));
  } catch { /* partial failure — retried next round */ }

  // Cards: union of card numbers.
  try {
    const sets = (await Promise.all(members.map(async (m) => {
      try { return { m, cards: await isapi.readCards(m.dev, employeeNo) }; }
      catch { return null; } /* unreachable this round */
    }))).filter(Boolean);
    const union = new Set(sets.flatMap((s) => s.cards));
    await Promise.all(sets.filter((s) => writable(s.m)).map(async (s) => {
      try {
        const have = new Set(s.cards);
        for (const c of union) {
          if (have.has(c)) continue;
          const r = await isapi.addCard(s.m.dev, employeeNo, c);
          const ok = r.ok || /alreadyexist|duplicate/i.test(String(r.subStatusCode || ''));
          logSync(null, s.m.dev.id, 'sync-card', ok, { employeeNo, cardNo: c });
          if (r.ok) copied++;
        }
      } catch { /* this machine only — retried next round */ }
    }));
  } catch { /* retried next round */ }

  // Faces: copy the recognition template to machines with no face enrolled.
  try {
    const withFace = members.filter((m) => Number(m.u.numOfFace) > 0);
    const without = members.filter((m) => !Number(m.u.numOfFace) && writable(m));
    if (without.length && withFace.length) {
      let faces = await isapi.readFaces(withFace[0].dev, employeeNo).catch(() => []);
      if (faces.length) {
        // opportunistically keep the vault current
        saveFaceTemplate(employeeNo, personName, faces[0].modelData).catch(() => {});
      } else {
        // no machine can provide it (all lost/offline) — restore from the vault
        const vaulted = await getFaceTemplate(employeeNo, personName).catch(() => null);
        if (vaulted) faces = [{ modelData: vaulted }];
      }
      if (faces.length) {
        await Promise.all(without.map(async (m) => {
          try {
            const r = await isapi.addFaceByModel(m.dev, employeeNo, faces[0].modelData);
            // 'deviceUserAlreadyExistFace' = the face is already there — success.
            const ok = r.ok || /alreadyexist/i.test(String(r.subStatusCode || ''));
            logSync(null, m.dev.id, 'sync-face', ok, { employeeNo });
            if (r.ok) copied++;
          } catch { /* this machine only — retried next round */ }
        }));
      } else {
        needsRecapture.push({
          employeeNo, name: personName, what: 'face',
          deviceIds: without.map((m) => m.dev.id),
          reason: 'no face template could be read from any machine or the vault',
        });
      }
    }
  } catch { /* retried next round */ }
  return { copied, conflicts, needsRecapture };
}

// Keep the machine snapshots themselves fresh WITHOUT anyone opening a
// page: each pass re-scans the online machines whose roster/card snapshot
// is the oldest (bounded so it fits a serverless request). Everything
// derived from snapshots — WN_HIK_Users, AccessGrants, card holders,
// credential gap-closing — then stays live automatically.
export async function refreshSnapshots(maxMachines = 5) {
  const devs = (await getAllDevices()).filter((d) => d.online);
  if (!devs.length) return { refreshed: 0 };
  const snaps = await getRows('SELECT Device_id AS device_id, Users_UpdatedOn AS roster_at, Cards_UpdatedOn AS cards_at FROM dbo.WN_HIK_DevCache WITH (NOLOCK)');
  const at = new Map(snaps.map((s) => [s.device_id, s]));
  const age = (v) => {
    if (!v) return Infinity;
    const t = new Date(String(v).replace(' ', 'T')).getTime();
    return Number.isFinite(t) ? Date.now() - t : Infinity;
  };
  const STALE = 10 * 60000; // refresh anything older than 10 minutes
  const targets = devs
    .map((d) => ({ d, oldest: Math.max(age(at.get(d.id)?.roster_at), age(at.get(d.id)?.cards_at)) }))
    .filter((x) => x.oldest > STALE)
    .sort((a, b) => b.oldest - a.oldest)
    .slice(0, maxMachines);
  let refreshed = 0;
  for (const { d } of targets) {
    try {
      await getRoster(d, 1); // maxAge 1ms forces a live scan + snapshot save
      const { getCardTable } = await import('./machineCache.js');
      await getCardTable(d, 1);
      refreshed++;
    } catch { /* unreachable — next pass */ }
  }
  return { refreshed };
}

// Keep WN_HIK_AccessGrants mirroring reality for card records: one grant row
// per machine that actually holds the card (per the card-table snapshots).
// 'pending' rows (queued pushes) are never touched; only the mirrored
// 'synced' rows are added/removed, and a machine with no snapshot is left
// alone. Pure DB work — safe on serverless.
export async function syncCardGrants() {
  const emps = await getRows("SELECT id, card_no FROM dbo.WN_HIK_Employees WHERE kind='card' AND status='active' AND card_no IS NOT NULL");
  if (!emps.length) return { added: 0, removed: 0 };
  const snaps = await getRows('SELECT Device_id AS device_id, Cards_snapshot AS cards FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Cards_snapshot IS NOT NULL');
  const snapped = new Set(snaps.map((x) => x.device_id));
  const byCard = new Map(); // card_no -> Set(device_id)
  for (const snap of snaps) {
    let list; try { list = JSON.parse(snap.cards); } catch { continue; }
    for (const c of list) {
      const k = String(c.cardNo);
      if (!byCard.has(k)) byCard.set(k, new Set());
      byCard.get(k).add(snap.device_id);
    }
  }
  // Who actually HOLDS each card on the machines (card table snapshots map
  // cardNo -> the holder's employee number; roster snapshots give the name).
  const holderByCard = new Map(); // card_no -> employee_no
  const nameByEmp = new Map(); // employee_no -> name
  for (const snap of snaps) {
    let list; try { list = JSON.parse(snap.cards); } catch { continue; }
    for (const c of list) if (!holderByCard.has(String(c.cardNo))) holderByCard.set(String(c.cardNo), String(c.employeeNo));
  }
  try {
    for (const r of await getRows('SELECT Device_id AS device_id, Users_snapshot AS roster FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Users_snapshot IS NOT NULL')) {
      let users; try { users = JSON.parse(r.roster); } catch { continue; }
      for (const u of users) if (!nameByEmp.has(String(u.employeeNo))) nameByEmp.set(String(u.employeeNo), String(u.name || '').trim());
    }
  } catch { /* names best-effort */ }
  let added = 0, removed = 0;
  for (const e of emps) {
    const on = byCard.get(String(e.card_no)) || new Set();
    // keep the real holder mirrored on the card record: employee_no IS the
    // holder's number while assigned, NULL when the card is unassigned.
    const holder = holderByCard.get(String(e.card_no)) || null;
    await run('UPDATE dbo.WN_HIK_Cards SET employee_name=?, employee_no=? WHERE id=?',
      [holder ? (nameByEmp.get(holder) || null) : null, holder, e.id]).catch(() => {});
    const have = await getRows('SELECT id, device_id, sync_state FROM dbo.WN_HIK_AccessGrants WHERE employee_id=?', [e.id]);
    const haveIds = new Set(have.map((g) => g.device_id));
    for (const devId of on) {
      if (haveIds.has(devId)) continue;
      await run("INSERT INTO dbo.WN_HIK_AccessGrants (employee_id, device_id, sync_state, synced_at) VALUES (?,?,'synced',SYSDATETIME())", [e.id, devId]);
      added++;
    }
    for (const g of have) {
      if (g.sync_state === 'synced' && snapped.has(g.device_id) && !on.has(g.device_id)) {
        await run('DELETE FROM dbo.WN_HIK_AccessGrants WHERE id=?', [g.id]);
        removed++;
      }
    }
  }
  return { added, removed };
}

// Cloud-safe slice of credential auto-sync: push VAULTED face/fingerprint
// templates to machines where the person has none. Works entirely from
// roster snapshots + the vaults (no fleet-wide reads) and is bounded per
// pass so it fits inside a serverless request. The full credential sync
// still runs on the local server when available.
export async function closeCredentialGaps(maxWrites = 10) {
  const devs = await getAllDevices();
  const meta = new Map(devs.map((d) => [d.id, d]));
  const snaps = await getRows('SELECT Device_id AS device_id, Users_snapshot AS roster FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Users_snapshot IS NOT NULL');
  const groups = new Map();
  for (const snap of snaps) {
    const dev = meta.get(snap.device_id);
    if (!dev || !dev.online) continue;
    let users; try { users = JSON.parse(snap.roster); } catch { continue; }
    for (const u of users) {
      const key = `${u.employeeNo}||${String(u.name || '').trim()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ dev, u });
    }
  }
  let written = 0;
  for (const [key, members] of groups) {
    if (written >= maxWrites) break;
    const [emp, name] = key.split('||');
    // faces
    if (members.some((m) => Number(m.u.numOfFace) > 0)) {
      const missing = members.filter((m) => !Number(m.u.numOfFace));
      if (missing.length) {
        const vaulted = await getFaceTemplate(emp, name).catch(() => null);
        if (vaulted) {
          for (const m of missing) {
            if (written >= maxWrites) break;
            try {
              const r = await isapi.addFaceByModel(m.dev, emp, vaulted);
              const ok = r.ok || /alreadyexist/i.test(String(r.subStatusCode || ''));
              logSync(null, m.dev.id, 'sync-face', ok, { employeeNo: emp });
              if (r.ok) { written++; invalidateRoster(m.dev.id); }
            } catch { /* unreachable — next pass */ }
          }
        }
      }
    }
    // fingerprints
    if (members.some((m) => Number(m.u.numOfFP) > 0)) {
      const missing = members.filter((m) => !Number(m.u.numOfFP));
      if (missing.length) {
        const prints = await getFpTemplates(emp, name).catch(() => []);
        for (const m of missing) {
          if (written >= maxWrites) break;
          for (const v of prints) {
            try {
              const fid = Number(v.finger_no) || 1;
              // refused recently as a duplicate of another number — don't poke again
              if (recentDupRefusal(m.dev.id, emp, fid)) continue;
              const r = await isapi.addFingerprint(m.dev, emp, v.template, fid);
              const ok = r.ok || /alreadyexist/i.test(String(r.subStatusCode || ''));
              logSync(null, m.dev.id, 'sync-fingerprint', ok, {
                employeeNo: emp,
                fingerPrintID: fid,
                ...(r.errorMsg ? { error: r.errorMsg } : {}),
                ...(r.duplicateWith ? { duplicateWith: r.duplicateWith, refused: true, note: `Finger is registered under employee #${r.duplicateWith} on this machine — NOT copied` } : {}),
              });
              if (r.duplicateWith) _dupRefused.set(`${m.dev.id}:${emp}:${fid}`, { at: Date.now(), duplicateWith: String(r.duplicateWith) });
              else if (r.ok) { written++; invalidateRoster(m.dev.id); }
            } catch { /* unreachable — next pass */ }
          }
        }
      }
    }
  }
  return { written };
}

// Back-fill the face vault: for every person with an enrolled face (per the
// roster snapshots) whose template isn't vaulted yet, export it from one of
// their machines. After one full sweep every face survives a dead machine.
export async function sweepFaceVault() {
  const devs = await getAllDevices();
  const snaps = await getRows('SELECT Device_id AS device_id, Users_snapshot AS roster FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Users_snapshot IS NOT NULL');
  const people = new Map();
  for (const s of snaps) {
    let users; try { users = JSON.parse(s.roster); } catch { continue; }
    for (const u of users) {
      if (!Number(u.numOfFace)) continue;
      const key = `${u.employeeNo}||${String(u.name || '').trim().toLowerCase()}`;
      if (!people.has(key)) people.set(key, { emp: String(u.employeeNo), name: String(u.name || '').trim(), devIds: [] });
      people.get(key).devIds.push(s.device_id);
    }
  }
  const have = new Set((await getRows('SELECT employee_no, name FROM dbo.WN_HIK_FaceVault WITH (NOLOCK)'))
    .map((r) => `${r.employee_no}||${String(r.name).trim().toLowerCase()}`));
  let saved = 0;
  for (const p of people.values()) {
    if (have.has(`${p.emp}||${p.name.toLowerCase()}`)) continue;
    for (const id of p.devIds) {
      const dev = devs.find((d) => d.id === id);
      if (!dev?.online) continue;
      try {
        const faces = await isapi.readFaces(dev, p.emp);
        if (faces.length) { await saveFaceTemplate(p.emp, p.name, faces[0].modelData); saved++; break; }
      } catch { /* try their next machine */ }
    }
  }
  if (saved) console.log(`[vault] backed up ${saved} face template(s)`);
  return { saved, withFace: people.size };
}

// Rebuild the WN_HIK_Users backup table from the roster snapshots: one row
// per person with employee #, name, room(s), role and machine access.
export async function syncUsersTable() {
  const devs = await getAllDevices();
  const meta = new Map(devs.map((d) => [d.id, d]));
  const snaps = await getRows('SELECT Device_id AS device_id, Users_snapshot AS roster FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Users_snapshot IS NOT NULL');
  if (!snaps.length) return { users: 0 };
  const people = new Map();
  for (const s of snaps) {
    const dev = meta.get(s.device_id);
    if (!dev) continue;
    let users; try { users = JSON.parse(s.roster); } catch { continue; }
    for (const u of users) {
      const key = `${u.employeeNo}||${String(u.name || '').trim().toLowerCase()}`;
      if (!people.has(key)) people.set(key, { emp: String(u.employeeNo), name: String(u.name || '').trim(), admin: false, machines: [], rooms: [] });
      const p = people.get(key);
      if (u.localUIRight) p.admin = true;
      if (!p.machines.includes(dev.name)) p.machines.push(dev.name);
      const isEntr = String(dev.grp || '').trim().toLowerCase().startsWith('entrance');
      if (dev.code && !isEntr && !p.rooms.includes(String(dev.code))) p.rooms.push(String(dev.code));
    }
  }
  // CNIC is entered at creation, not stored on machines — carry it across
  // the rebuild or it would be wiped every 5 minutes.
  // CNIC and tag are dashboard metadata (not on machines) — carry them across
  // the rebuild or they would be wiped every 5 minutes.
  const userMeta = new Map();
  try {
    for (const r of await getRows("SELECT employee_no, name, cnic, tag_id FROM dbo.WN_HIK_Users WHERE cnic IS NOT NULL OR tag_id IS NOT NULL"))
      userMeta.set(`${r.employee_no}||${String(r.name || '').trim().toLowerCase()}`, { emp: String(r.employee_no), name: String(r.name || '').trim(), cnic: r.cnic || null, tag_id: r.tag_id || null });
  } catch { /* columns may not exist yet on first run */ }
  await withTransaction(async (q) => {
    // all-or-nothing: no reader ever sees a half-empty members table
    await q('DELETE FROM dbo.WN_HIK_Users');
    for (const [key, p] of people.entries()) {
      const m = userMeta.get(key);
      await q('INSERT INTO dbo.WN_HIK_Users (employee_no, name, room, role, machines, machine_count, cnic, tag_id) VALUES (?,?,?,?,?,?,?,?)',
        [p.emp, p.name, p.rooms.join(',') || null, p.admin ? 'admin' : 'user', JSON.stringify(p.machines), p.machines.length, m?.cnic || null, m?.tag_id || null]);
    }
    // A person with metadata who isn't in any roster snapshot yet (just
    // created, or all their machines offline) keeps a minimal row so the
    // CNIC/tag is never lost — it fills out once their snapshot catches up.
    for (const [key, c] of userMeta.entries()) {
      if (people.has(key)) continue;
      await q('INSERT INTO dbo.WN_HIK_Users (employee_no, name, machines, machine_count, cnic, tag_id) VALUES (?,?,?,?,?,?)',
        [c.emp, c.name, '[]', 0, c.cnic, c.tag_id]);
    }
  });
  return { users: people.size };
}

// ---- Door event archive ----------------------------------------------------
// Copies door events from the machines into WN_HIK_Events. Each machine keeps
// months of events, so a run continues from the last archived one and works
// forward, oldest first: however long nobody looked, and even if a run is cut
// short, the next one picks up where it stopped and nothing is skipped.
const ARCHIVE_PAGE = 30; // the firmware never returns more per request
const ARCHIVE_OVERLAP_MS = 10 * 60000; // re-read a little, in case a clock was set back
const ARCHIVE_FIRST_DAYS = 30; // how far back to go for a machine with no history

// Saves the events that aren't archived yet; returns how many were new.
async function saveEvents(dev, list) {
  const rows = list
    .map((e) => [
      dev.id, dev.name, e.employeeNoString ? String(e.employeeNoString) : null, e.name || null,
      e.cardNo ? String(e.cardNo) : null, Number(e.minor) || null, categoryLabel(e.minor),
      Number(e.serialNo) || null, String(e.time || '').slice(0, 19),
    ])
    .filter((r) => r[7] && r[8].length === 19);
  if (!rows.length) return 0;
  const insert = async (part) => {
    const r = await run(
      `INSERT INTO dbo.WN_HIK_Events (device_id, device_name, employee_no, name, card_no, access_event, access_event_details, machine_event_no, event_time)
       SELECT v.* FROM (VALUES ${part.map(() => '(?,?,?,?,?,?,?,?,CAST(? AS DATETIME))').join(',')})
         v (device_id, device_name, employee_no, name, card_no, access_event, access_event_details, machine_event_no, event_time)
       WHERE NOT EXISTS (SELECT 1 FROM dbo.WN_HIK_Events e
         WHERE e.device_id = v.device_id AND e.machine_event_no = v.machine_event_no AND e.event_time = v.event_time)`,
      part.flat()
    );
    return r.changes;
  };
  try {
    return await insert(rows);
  } catch (e) {
    if (![2601, 2627].includes(e.number)) throw e;
    // Another run saved some of these at the same moment — take them one by one.
    let n = 0;
    for (const r of rows) {
      try { n += await insert([r]); } catch (x) { if (![2601, 2627].includes(x.number)) throw x; }
    }
    return n;
  }
}

async function archiveDevice(dev, deadline) {
  // A machine whose clock once ran ahead must not hide everything after it.
  const last = await getRow(
    `SELECT CONVERT(varchar(19), MAX(event_time), 126) AS t FROM dbo.WN_HIK_Events
     WHERE device_id = ? AND event_time <= DATEADD(hour, 1, GETDATE())`, [dev.id]);
  // Machine and database times are both Pakistan wall-clock time.
  const from = last?.t
    ? Date.parse(`${String(last.t).slice(0, 19)}Z`) - ARCHIVE_OVERLAP_MS
    : Date.now() + 5 * 3600000 - ARCHIVE_FIRST_DAYS * 86400000;
  const startTime = `${new Date(from).toISOString().slice(0, 19)}+05:00`;
  let saved = 0;
  let pos = 0;
  for (;;) {
    if (Date.now() > deadline) return { saved, done: false };
    const page = await isapi.searchEvents(dev, pos, ARCHIVE_PAGE, { timeout: 5000, startTime });
    if (!page.list.length) break;
    saved += await saveEvents(dev, page.list);
    pos += page.list.length;
    if (pos >= page.total) break;
  }
  if (!saved && Date.now() < deadline && (dev.id + Math.floor(Date.now() / 900000)) % 8 === 0) {
    // Nothing new by time. Every couple of hours also look at the newest
    // entries themselves, since a machine that lost its clock stamps fresh
    // events with an old date. Not every run: this lookup takes seconds.
    const head = await isapi.searchEvents(dev, 0, 1, { timeout: 5000 });
    if (head.total) {
      const tail = await isapi.searchEvents(dev, Math.max(0, head.total - ARCHIVE_PAGE), ARCHIVE_PAGE, { timeout: 5000 });
      saved += await saveEvents(dev, tail.list);
    }
  }
  return { saved, done: true };
}

// Archive every online machine, or only those at the given locations. Stops
// starting new work after budgetMs (serverless requests are cut at 60s).
export async function archiveEvents({ locationIds = null, budgetMs = 25000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const devices = (await getAllDevices())
    .filter((d) => d.online && (!locationIds || locationIds.includes(Number(d.location_id))));
  const total = { machines: devices.length, saved: 0, unfinished: 0, failed: 0 };
  await Promise.all(devices.map(async (dev) => {
    try {
      const r = await archiveDevice(dev, deadline);
      total.saved += r.saved;
      if (!r.done) total.unfinished++;
    } catch (e) {
      total.failed++; // the next run continues where this one stopped
      console.warn(`[archive] ${dev.name}: ${e.message}`);
    }
  }));
  if (total.saved) console.log(`[archive] stored ${total.saved} new door event(s)`);
  return total;
}

// Replay queued operations against machines that are back online. Ops for
// still-offline machines stay queued; an op that keeps failing on a live
// machine is dropped (and logged) after 8 attempts.
export async function replayPendingOps() {
  const ops = await getRows('SELECT TOP 200 * FROM dbo.WN_HIK_PendingOps ORDER BY id');
  if (!ops.length) return { applied: 0 };
  const devCache = new Map();
  let applied = 0;
  for (const o of ops) {
    if (!devCache.has(o.device_id)) devCache.set(o.device_id, await getDeviceById(o.device_id));
    const dev = devCache.get(o.device_id);
    if (!dev) { await run('DELETE FROM dbo.WN_HIK_PendingOps WHERE id=?', [o.id]); continue; }
    if (!dev.online) continue; // wait for the watchdog to see it up
    try {
      const payload = o.payload ? JSON.parse(o.payload) : {};
      const emp = String(o.employee_no || '');
      if (o.op === 'grant') {
        const rec = payload.record;
        let r = await isapi.upsertPerson(dev, rec, 'add');
        if (!r.ok) r = await isapi.upsertPerson(dev, rec, 'modify');
        if (!r.ok) throw new Error(isapi.describe(r));
        for (const c of payload.cards || []) await isapi.addCard(dev, emp, c);
        for (const fp of payload.prints || []) await isapi.addFingerprint(dev, emp, fp.fingerData, fp.fingerPrintID);
        for (const f of payload.faces || []) await isapi.addFaceByModel(dev, emp, f);
      } else if (['block', 'unblock', 'rename', 'set-role'].includes(o.op)) {
        const p = await isapi.getPerson(dev, emp);
        if (p) {
          const r = await isapi.upsertPerson(dev, {
            employeeNo: emp,
            name: o.op === 'rename' ? payload.name : (p.name || `User ${emp}`),
            admin: o.op === 'set-role' ? !!payload.admin : !!p.localUIRight,
            enabled: o.op === 'block' ? false : o.op === 'unblock' ? true : p.Valid?.enable !== false,
            validBegin: p.Valid?.beginTime || '2020-01-01T00:00:00',
            validEnd: p.Valid?.endTime || '2037-12-31T23:59:59',
          }, 'modify');
          if (!r.ok) throw new Error(isapi.describe(r));
        }
      } else if (o.op === 'add-fp') {
        const p = await isapi.getPerson(dev, emp);
        if (p) {
          const r = await isapi.addFingerprint(dev, emp, payload.fingerData, payload.fingerNo || 1);
          if (!r.ok && !/alreadyexist/i.test(String(r.subStatusCode || ''))) throw new Error(isapi.describe(r));
        }
      } else if (o.op === 'delete-user') {
        const r = await isapi.deletePerson(dev, emp);
        if (!r.ok && !/notExist/i.test(String(r.subStatusCode || ''))) throw new Error(isapi.describe(r));
      } else if (o.op === 'door-control') {
        // A door command is only meaningful for the person standing there NOW.
        // Replaying an unlock queued hours ago (machine was offline) would
        // open the door for whoever happens to be near when it reconnects.
        const age = Date.now() - new Date(String(o.created_at).replace(' ', 'T')).getTime();
        if (!(age >= 0 && age < 120000)) {
          logSync(null, dev.id, 'dropped-stale-door-op', true, { queuedAt: o.created_at });
        } else {
          const r = await isapi.remoteControlDoor(dev, payload?.cmd || 'open');
          if (!r.ok) throw new Error(isapi.describe(r));
        }
      }
      await run('DELETE FROM dbo.WN_HIK_PendingOps WHERE id=?', [o.id]);
      logSync(null, dev.id, `applied-queued:${o.op}`, true, { employee_no: o.employee_no });
      invalidateRoster(dev.id);
      applied++;
    } catch (e) {
      const msg = String(e.message || e).slice(0, 400);
      await run('UPDATE dbo.WN_HIK_PendingOps SET attempts=attempts+1, last_error=? WHERE id=?', [msg, o.id]);
      if (isUnreachableErr(e)) continue;
      if ((Number(o.attempts) || 0) + 1 >= 8) {
        await run('DELETE FROM dbo.WN_HIK_PendingOps WHERE id=?', [o.id]);
        logSync(null, dev.id, `dropped-queued:${o.op}`, false, msg);
      }
    }
  }
  if (applied) console.log(`[queue] applied ${applied} queued op(s) to machines that came back online`);
  return { applied };
}

// Near-real-time enrollment watcher. Every 30s it takes a cheap "signature" of
// each machine's roster; any change (enrolled finger/face/card, user added or
// removed at a terminal) triggers the credential sync immediately. It also
// pushes queued dashboard-side changes so no manual "Sync All" is needed.
let _watchBusy = false;
let _rosterSig = null;

async function rosterSignature() {
  const devices = (await getAllDevices()).filter((d) => d.online);
  if (!devices.length) return 'none-online';
  const parts = [];
  await Promise.all(devices.map(async (dev) => {
    try {
      const users = await getRoster(dev, 5000); // near-fresh scan for the watcher
      for (const u of users) {
        parts.push(`${dev.id}:${u.employeeNo}:${u.name}:${u.numOfFP || 0}:${u.numOfFace || 0}:${u.numOfCard || 0}`);
      }
    } catch {
      parts.push(`${dev.id}:unreachable`);
    }
  }));
  return parts.sort().join('|');
}

export async function runRosterWatch() {
  if (_watchBusy) return;
  _watchBusy = true;
  try {
    try { await migrateRenewedBookings(); } catch { /* checked again next tick */ }
    const pending = await getRow(
      `SELECT COUNT(*) AS n FROM dbo.WN_HIK_AccessGrants WHERE sync_state IN ('pending','error','removing')`
    );
    if (pending.n) {
      try { await syncAllPending(); } catch (e) { console.error('[watch] pending sync failed:', e); }
    }
    try { await replayPendingOps(); } catch (e) { console.error('[watch] queued-op replay failed:', e); }
    const sig = await rosterSignature();
    if (_rosterSig !== null && sig !== _rosterSig) {
      const r = await runCredentialSync();
      if (r.copied) console.log(`[watch] enrollment change detected — auto-synced ${r.copied} credential(s)`);
      _rosterSig = await rosterSignature(); // settle on the post-sync state
    } else {
      _rosterSig = sig;
    }
  } catch (e) {
    console.error('[watch] roster watch failed:', e);
  } finally {
    _watchBusy = false;
  }
}

export function startScheduler() {
  // Every 5 minutes: expiry, retry errored syncs, then credential sync.
  cron.schedule('*/5 * * * *', async () => {
    try { await archiveEvents(); } catch (e) { console.error('[scheduler] event archive failed:', e); }
    try { await sweepFaceVault(); } catch (e) { console.error('[scheduler] face vault sweep failed:', e); }
    try { await syncUsersTable(); } catch (e) { console.error('[scheduler] users table sync failed:', e); }
    try { await syncCardGrants(); } catch (e) { console.error('[scheduler] card grants sync failed:', e); }
    try { await refreshSnapshots(8); } catch (e) { console.error('[scheduler] snapshot refresh failed:', e); }
    try {
      const r = await migrateRenewedBookings();
      if (r.migrated) console.log(`[scheduler] booking renewal carried over ${r.migrated} attendee(s)`);
    } catch (e) { console.error('[scheduler] booking renewal check failed:', e); }
    try { await runExpiryPass(); } catch (e) { console.error('[scheduler] expiry pass failed:', e); }
    try { await syncAllPending(); } catch (e) { console.error('[scheduler] pending sync failed:', e); }
    try {
      const r = await runCredentialSync();
      if (r.copied) console.log(`[scheduler] credential sync copied ${r.copied} item(s)`);
    } catch (e) { console.error('[scheduler] credential sync failed:', e); }
  });
  // Machine reachability every 2 minutes.
  cron.schedule('*/2 * * * *', () => {
    runOnlineCheck().catch((e) => console.error('[scheduler] online check failed:', e));
  });
  // Clock sync daily at 04:00, and once shortly after startup.
  cron.schedule('0 4 * * *', () => {
    runClockSync().catch((e) => console.error('[scheduler] clock sync failed:', e));
  });
  // Enrollment watcher — near-real-time credential sync.
  setInterval(() => { runRosterWatch(); }, 90000);
  setTimeout(() => {
    runOnlineCheck().catch(() => {});
    runClockSync().catch(() => {});
    runCredentialSync().catch(() => {}).finally(() => runRosterWatch());
  }, 3000);
  console.log('[scheduler] enrollment watch every 90s · expiry + credential sync every 5 min · online check every 2 min · clock sync daily 04:00');
}
