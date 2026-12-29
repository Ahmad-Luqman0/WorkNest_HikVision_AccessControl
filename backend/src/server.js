import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, getRow, getRows, run, sp, getAllDevices, getDeviceById, seedDevices, logSync, logAudit, setLogSyncSubscriber, dashUserIdByUsername, hasLogWrites, settleLogWrites } from './db.js';
import * as isapi from './isapi.js';
import { devicesRouter } from './routes/devices.js';
import { cardsRouter } from './routes/cards.js';
import { bookingsRouter } from './routes/bookings.js';
import { extRouter, ensureApiKey } from './routes/ext.js';
import { authRouter, requireAuth } from './auth.js';
import { syncAllPending, syncEmployee } from './sync.js';
import { getRoster, getCardTable, invalidateRoster } from './machineCache.js';
import { scopeMiddleware, asSystem, hiddenDevSql, isRestricted, dropHiddenRows, currentScope, scopeAllows, onlyPeopleOn } from './access.js';
import { startScheduler, runExpiryPass, runCredentialSync, runOnlineCheck, syncCredentialGroup, replayPendingOps, archiveEvents, sweepFaceVault, syncUsersTable, closeCredentialGaps, syncCardGrants, refreshSnapshots } from './scheduler.js';
import { securityHeaders, loginRateLimiter, hardwareRateLimiter, apiRateLimiter } from './security.js';
import { notFoundHandler, errorHandler, asyncHandler, BadRequestError } from './errors.js';
import { categoryLabel, isDeniedCategory, DENIED_CODES } from './eventCategories.js';
import { listDuplicateGroups, compareById, buildPlan, mergePrepare, mergeDevices, mergeFinalize, collectRecords, loadEvidence, duplicateIndex, holderName } from './duplicates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const p2 = (n) => String(n).padStart(2, '0');

function fmt12HourRange(h) {
  const h1 = ((Number(h) % 24) + 24) % 24;
  const h2 = (h1 + 1) % 24;
  const ampm1 = h1 >= 12 ? 'PM' : 'AM';
  const ampm2 = h2 >= 12 ? 'PM' : 'AM';
  const disp1 = h1 % 12 || 12;
  const disp2 = h2 % 12 || 12;
  return `${disp1}:00 ${ampm1} - ${disp2}:00 ${ampm2}`;
}

app.disable('x-powered-by');
app.use(securityHeaders);
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Static assets are served BEFORE anything that needs the database — a cold
// serverless instance used to connect to SQL Server before even index.html
// could load, adding seconds to first paint.
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, filePath) {
    // App code must revalidate on every load (deploys show up immediately);
    // images/icons rarely change and may cache for a day.
    if (/\.(js|css|html)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(png|jpg|jpeg|svg|ico)$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400');
  },
}));

// On serverless (Vercel) there is no startup phase — make sure the DB pool
// exists before any request is handled. initDb() caches, so this is a no-op
// after the first call.
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api')) {
    return next();
  }
  try {
    await initDb();
    next();
  } catch (e) {
    const isConnErr = /Failed to connect|ETIMEOUT|ECONNREFUSED|ENOTFOUND|timeout|closed|119\.159\./i.test(e.message || '');
    const clientMsg = isConnErr
      ? 'Database service is temporarily unreachable. Please check connection.'
      : 'Service temporarily unavailable.';
    res.status(503).json({ ok: false, error: clientMsg });
  }
});

// Hold each JSON response until the log entries it caused are saved; a
// serverless instance may be frozen the moment the response is sent.
app.use('/api', (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (!hasLogWrites()) return json(body);
    settleLogWrites().then(() => json(body)).catch((e) => console.error('[server] response failed:', e.message));
    return res;
  };
  next();
});

// Apply login rate limiter to auth routes
app.use('/api/auth/login', loginRateLimiter);
app.use('/api/auth', authRouter);
app.use('/api/ext', apiRateLimiter, extRouter); // external booking-system API (X-API-Key)

// Vercel Cron backstop (no session): checks all machines once a day even if
// nobody opens the dashboard and the on-site server is down. Protected by
// CRON_SECRET when set (Vercel sends it as a Bearer token).
app.get('/api/cron/online-check', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.get('authorization') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const check = await asSystem(() => runOnlineCheck());
    if (!process.env.VERCEL || process.env.CLOUD_CAN_SCAN) {
      try { await asSystem(() => replayPendingOps()); } catch { /* next run */ }
      try { await asSystem(() => archiveEvents()); } catch { /* next run */ }
      try { await asSystem(() => sweepFaceVault()); } catch { /* next run */ }
    }
    try { await asSystem(() => refreshSnapshots(10)); } catch { /* next run */ }
    try { await asSystem(() => syncUsersTable()); } catch { /* next run */ }
    try { await asSystem(() => syncCardGrants()); } catch { /* next run */ } // grants mirror card placements
    try { await asSystem(() => closeCredentialGaps(30)); } catch { /* next run */ } // vault -> machines, bounded
    res.json({ ok: true, ...check });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Saves new door events while nobody has the dashboard open. Called every 15
// minutes by .github/workflows/archive-events.yml, and once a day by Vercel as
// a backstop. Runs at most every 5 minutes and returns only counts.
app.get('/api/cron/archive-events', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.get('authorization') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const last = await sp('WN_HIK_Settings_Get', { key: 'events_cron_at' });
    if (Number(last[0]?.value) > Date.now() - 5 * 60000) return res.json({ ok: true, skipped: true });
    await sp('WN_HIK_Settings_Set', { key: 'events_cron_at', value: String(Date.now()) });
    // Location ids to cover: I-8 only, unless ARCHIVE_LOCATIONS says otherwise.
    const locationIds = String(process.env.ARCHIVE_LOCATIONS || '1').split(',').map(Number).filter(Boolean);
    const r = await asSystem(() => archiveEvents({ locationIds, budgetMs: 40000 }));
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[cron] archive-events:', e.message);
    res.status(500).json({ ok: false, error: 'archive failed' });
  }
});
// Connectivity diagnostic: probe one machine from THIS deployment and report
// the raw outcome — separates "machine down" from "this network can't reach
// the site" (e.g. the office router filtering foreign traffic).
app.get('/api/cron/probe', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.get('authorization') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const dev = await getDeviceById(Number(req.query.device));
    if (!dev) return res.status(404).json({ error: 'unknown device' });
    const t0 = Date.now();
    try {
      const info = await isapi.getDeviceInfo(dev, { timeout: Number(req.query.timeout) || 6000 });
      res.json({ ok: true, ms: Date.now() - t0, model: info?.model || info?.deviceName || null });
    } catch (e) {
      res.json({ ok: false, ms: Date.now() - t0, error: String(e.message || e) });
    }
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});
// Egress diagnostic: can THIS deployment open outbound TCP on an arbitrary
// port at all? portquiz.net answers HTTP on every port, so a failure here
// means the hosting blocks the port, while success pins the drop on the
// office side (router/ISP filtering foreign sources).
app.get('/api/cron/probe-egress', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.get('authorization') !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const port = Number(req.query.port) || 10303;
  const t0 = Date.now();
  try {
    const r = await fetch(`http://portquiz.net:${port}/`, { signal: AbortSignal.timeout(6000) });
    res.json({ ok: true, port, status: r.status, ms: Date.now() - t0 });
  } catch (e) {
    res.json({ ok: false, port, ms: Date.now() - t0, error: String(e.cause?.message || e.message || e) });
  }
});
app.use('/api', requireAuth);   // everything else needs a logged-in session
app.use('/api', scopeMiddleware); // non-admin logins only see their own location (access.js)
app.use('/api/devices', devicesRouter);
app.use('/api/cards', cardsRouter);
app.use('/api/bookings-feed', bookingsRouter);

// --- Server-Sent Events (SSE) Live Activity Stream ---
const sseClients = new Set();

// Machine -> location, refreshed at most once a minute, so live activity only
// reaches dashboards that may see that machine's location.
let _devLocs = { at: 0, map: new Map() };
async function deviceLocations() {
  if (Date.now() - _devLocs.at > 60000) {
    try {
      const rows = await asSystem(() => getAllDevices());
      _devLocs = { at: Date.now(), map: new Map(rows.map((d) => [Number(d.id), d.location_id])) };
    } catch { /* keep the previous map */ }
  }
  return _devLocs.map;
}

export async function broadcastEvent(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  const locs = event?.device_id != null ? await deviceLocations() : null;
  for (const client of sseClients) {
    if (locs && !scopeAllows(client._scope, locs.get(Number(event.device_id)))) continue;
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

setLogSyncSubscriber((entry) => {
  broadcastEvent({ type: 'activity', ...entry }).catch(() => {});
});

// SSE live stream endpoint
app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', ts: new Date().toISOString() })}\n\n`);
  res._scope = currentScope();
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// Push everything pending across all employees/devices.
app.post('/api/sync', hardwareRateLimiter, async (req, res) => {
  try {
    const summary = await asSystem(() => syncAllPending());
    // Also reconcile credentials (fingerprints/cards/faces) across machines now.
    const credentials = await runCredentialSync();
    res.json({ ok: true, summary, credentials });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Force an expiry check now.
app.post('/api/expiry-check', hardwareRateLimiter, async (req, res) => {
  res.json(await asSystem(() => runExpiryPass()));
});

// Live machine reachability check, fired by the dashboard whenever someone is
// viewing it — this is what keeps online status fresh on Vercel, where no
// background scheduler runs. Throttled to once per minute across all viewers.
app.post('/api/online-check', async (req, res) => {
  try {
    const last = await sp('WN_HIK_Settings_Get', { key: 'online_check_at' });
    const now = Date.now();
    const blockedFresh = async () => {
      try { const b = await sp('WN_HIK_Settings_Get', { key: 'path_blocked_at' }); return Number(b[0]?.value) > Date.now() - 600000; }
      catch { return false; }
    };
    const isBlocked = await blockedFresh();
    if (!req.query.force && Number(last[0]?.value) > now - 60000) {
      return res.json({ ok: true, skipped: true, changed: 0, blocked: isBlocked });
    }
    await sp('WN_HIK_Settings_Set', { key: 'online_check_at', value: String(now) });
    const check = await asSystem(() => runOnlineCheck());
    // Machine-touching maintenance stays off the cloud (fleet sweeps trip the
    // office router's port-scan protection); the local/PK side handles it.
    const cloudPassive = process.env.VERCEL && !process.env.CLOUD_CAN_SCAN;
    let replayed = 0;
    // Replay is targeted (one queued op -> one machine already flagged online),
    // nothing like the fleet sweeps the router objects to — safe from the
    // cloud, and without it queued work waited for the local dev server.
    try { replayed = (await asSystem(() => replayPendingOps())).applied; } catch { /* retried next round */ }
    try {
      const lastB = await sp('WN_HIK_Settings_Get', { key: 'backup_ran_at' });
      if (!(Number(lastB[0]?.value) > Date.now() - 300000)) {
        await sp('WN_HIK_Settings_Set', { key: 'backup_ran_at', value: String(Date.now()) });
        if (!cloudPassive) {
          await asSystem(() => archiveEvents()).catch(() => {});
          await asSystem(() => sweepFaceVault()).catch(() => {});
        }
        if (!cloudPassive) await asSystem(() => refreshSnapshots(4)).catch(() => {}); // oldest machine snapshots first
        await asSystem(() => syncUsersTable()).catch(() => {}); // snapshot-based — safe anywhere
        await asSystem(() => syncCardGrants()).catch(() => {}); // grants mirror card placements — DB-only
        if (!cloudPassive) await asSystem(() => closeCredentialGaps()).catch(() => {}); // vault -> machines, bounded
      }
    } catch { /* next visit picks it up */ }
    res.json({ ok: true, ...check, replayed });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Recent activity log.
app.get('/api/logs', async (req, res) => {
  try {
    res.json(await dropHiddenRows(await sp('WN_HIK_Activity_Recent', { limit: 200 })));
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Live entry log pulled from every machine's own event memory (who entered,
// door open/close, denied attempts) with fast DB fallback. Newest first.
app.get('/api/events', async (req, res) => {
  // The archive query is instant, so a big window is fine — the old live
  // reader returned up to 80 events PER MACHINE, and matching that depth
  // matters once the client-side machine/method filters carve it up.
  const limit = Math.min(Number(req.query.limit) || 300, 2000);
  // Served from the WN_HIK_Events archive. Reading the whole fleet live on
  // every page view took 1-2 minutes through the connection limiter and died
  // at the serverless cap — the Activity Log showed nothing. The archive is
  // kept fresh by the 5-minute jobs, and a throttled background refresh here
  // pulls the newest tail when someone is actually looking at the page.
  try {
    const lastA = await sp('WN_HIK_Settings_Get', { key: 'events_archived_at' });
    if (!(Number(lastA[0]?.value) > Date.now() - 120000)) {
      await sp('WN_HIK_Settings_Set', { key: 'events_archived_at', value: String(Date.now()) });
      asSystem(() => archiveEvents()).catch(() => {}); // background — this page load returns now
    }
  } catch { /* refresh is best-effort */ }
  try {
    let dbEvents = await getRows(
      `SELECT TOP (${limit}) device_id, device_name AS device, employee_no AS employeeNoString, name, card_no AS cardNo, access_event, access_event_details, access_event AS minor, machine_event_no AS serialNo, event_time AS time
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE 1=1${hiddenDevSql('device_id')}
       ORDER BY id DESC`
    );
    if (!dbEvents?.length) {
      // first run ever — fill the archive synchronously once
      await asSystem(() => archiveEvents()).catch(() => {});
      dbEvents = await getRows(
        `SELECT TOP (${limit}) device_id, device_name AS device, employee_no AS employeeNoString, name, card_no AS cardNo, access_event, access_event_details, access_event AS minor, machine_event_no AS serialNo, event_time AS time
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE 1=1${hiddenDevSql('device_id')}
         ORDER BY id DESC`
      );
    }
    res.json({ ok: true, events: (dbEvents || []).map((e) => ({ ...e, category_label: categoryLabel(e.minor) })), unreachable: [], fromDb: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// One-click day pass: a visitor valid until tonight (or a chosen time), pushed
// to the selected machines immediately, and AUTO-DELETED from them after
// expiry by the scheduler. Visitor numbers live in their own 9000+ range.
app.post('/api/visitors', async (req, res) => {
  const { name, card_no, valid_end } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
  const ids = [...new Set((req.body?.device_ids || []).map(Number))].filter(Boolean);
  if (!ids.length) return res.status(400).json({ error: 'pick at least one machine' });
  const devices = (await Promise.all(ids.map((id) => getDeviceById(id)))).filter(Boolean);
  if (!devices.length) return res.status(404).json({ error: 'no such machines' });
  try {
    // Pick a number free on the target machines AND in the dashboard DB.
    let maxNo = 8999;
    const rosters = await Promise.all(devices.map((dev) => getRoster(dev).catch(() => [])));
    for (const users of rosters) for (const u of users) maxNo = Math.max(maxNo, Number(u.employeeNo) || 0);
    const dbMax = await getRow(
      'SELECT MAX(TRY_CAST(employee_no AS INT)) AS m FROM dbo.WN_HIK_Employees'
    );
    const employeeNo = String(Math.max(maxNo, Number(dbMax?.m) || 0) + 1);

    const p = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const beginStr = req.body.valid_begin || `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T00:00:00`;
    const endStr = valid_end || `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T23:59:59`;

    const created = await sp('WN_HIK_Visitor_Create', {
      employee_no: employeeNo,
      name: String(name).trim(),
      card_no: card_no ? String(card_no).trim() : null,
      valid_begin: beginStr,
      valid_end: endStr,
      booking_ref: null,
      created_by: await dashUserIdByUsername(req.auth?.username),
    });
    const empId = Number(created[0]?.id);
    for (const dev of devices) {
      await sp('WN_HIK_Grant_Ensure', { employee_id: empId, device_id: dev.id });
    }
    const results = await syncEmployee(empId); // pushes person + card to each machine now
    const bad = results.filter((x) => x.state === 'error');
    res.json({ ok: !bad.length, employeeNo, valid_end: endStr, results });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Book a time slot on one machine (e.g. a meeting room) for an EXISTING user:
// the person's Valid Period on that machine becomes exactly the slot, so the
// door only opens between begin and end. If the user isn't on that machine yet
// they're enrolled with their credentials copied from wherever they exist.
app.post('/api/bookings', async (req, res) => {
  const { employeeNo, name, begin, end } = req.body || {};
  const dev = await getDeviceById(Number(req.body?.device_id));
  if (!dev) return res.status(404).json({ error: 'machine not found' });
  if (!employeeNo || !begin || !end) return res.status(400).json({ error: 'employeeNo, begin and end required' });
  if (String(end) <= String(begin)) return res.status(400).json({ error: 'slot end must be after slot start' });
  try {
    // Find the person on any machine to copy identity/credentials from.
    const devices = await getAllDevices();
    let src = null;
    let person = null;
    for (const d of devices) {
      try {
        const p = await isapi.getPerson(d, String(employeeNo));
        if (p && (!name || String(p.name || '').trim().toLowerCase() === String(name).trim().toLowerCase())) {
          src = d; person = p; break;
        }
      } catch { /* unreachable — try next */ }
    }
    if (!person) return res.status(404).json({ error: 'user not found on any machine' });

    const record = {
      employeeNo: String(employeeNo),
      name: person.name || `User ${employeeNo}`,
      admin: !!person.localUIRight,
      enabled: true,
      validBegin: begin,
      validEnd: end,
    };
    const existing = await isapi.getPerson(dev, String(employeeNo)).catch(() => null);
    const r = await isapi.upsertPerson(dev, record, existing ? 'modify' : 'add');
    if (!r.ok) return res.status(502).json({ ok: false, error: isapi.describe(r) });

    const copied = { cards: 0, fingerprints: 0, faces: 0 };
    if (!existing && src && src.id !== dev.id) {
      const cards = await isapi.readCards(src, String(employeeNo));
      for (const c of cards) { const cr = await isapi.addCard(dev, String(employeeNo), c); if (cr.ok) copied.cards++; }
      const prints = await isapi.readFingerprints(src, String(employeeNo));
      for (const fp of prints) { const pr = await isapi.addFingerprint(dev, String(employeeNo), fp.fingerData, fp.fingerPrintID); if (pr.ok) copied.fingerprints++; }
      const faces = await isapi.readFaces(src, String(employeeNo));
      if (faces.length) { const fr = await isapi.addFaceByModel(dev, String(employeeNo), faces[0].modelData); if (fr.ok) copied.faces++; }
    }
    logSync(null, dev.id, 'booking', true, { employeeNo, name: record.name, begin, end });
    res.json({ ok: true, employeeNo: String(employeeNo), name: record.name, begin, end, copied });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Full profile of one person: per machine — presence, blocked state, validity
// window, role, fingerprint/face counts and the actual card numbers.
app.get('/api/profile', async (req, res) => {
  const employeeNo = String(req.query.employeeNo || '');
  const name = String(req.query.name || '').trim().toLowerCase();
  if (!employeeNo) return res.status(400).json({ error: 'employeeNo required' });
  // Served from the shared snapshots — clicking a profile used to query all
  // 55 machines live (~29s); this answers in the time of a few DB reads.
  const devices = await getAllDevices();
  const machines = await Promise.all(devices.map(async (dev) => {
    try {
      const users = await getRoster(dev);
      const p = users.find((u) => String(u.employeeNo) === employeeNo
        && (!name || String(u.name || '').trim().toLowerCase() === name));
      if (!p) return { device_id: dev.id, device: dev.name, host: dev.host, present: false };
      let cards = [];
      try {
        cards = (await getCardTable(dev)).filter((c) => String(c.employeeNo) === employeeNo).map((c) => c.cardNo);
      } catch { /* cards unknown — counts still shown */ }
      return {
        device_id: dev.id,
        device: dev.name,
        host: dev.host,
        present: true,
        enabled: p.Valid?.enable !== false,
        validBegin: p.Valid?.beginTime || null,
        validEnd: p.Valid?.endTime || null,
        admin: !!p.localUIRight,
        numOfFP: Number(p.numOfFP) || 0,
        numOfFace: Number(p.numOfFace) || 0,
        cards,
        name: p.name,
      };
    } catch {
      return { device_id: dev.id, device: dev.name, host: dev.host, present: null }; // unreachable
    }
  }));
  machines.sort((a, b) => a.device_id - b.device_id);
  res.json({ ok: true, employeeNo, machines });
});

// Memberships expiring within N days (default 7) plus already-expired ones,
// computed live from the machines' rosters. People are matched across machines
// by employee # + name; far-future "no expiry" dates never show up.
// All machine rosters in one request. The browser caps parallel connections
// per host, so 50+ per-machine fetches would serialize badly with many
// All machine rosters in one request.
// On Vercel (cloud), physical machines on local LAN (192.168.x.x) cannot be routed
// to directly; answers instantly (~10ms) from the central SQL Server database.
app.get('/api/roster', async (req, res) => {
  const devices = await getAllDevices();
  const isAdmin = (req.auth?.role || 'user') === 'admin';

  const rosters = await Promise.all(devices.map(async (dev) => {
    try {
      // getRoster serves an OFFLINE machine from its last snapshot — real
      // members, exactly as last seen. Throwing early on !online skipped
      // that and fell through to the grants fallback, which rendered CARD
      // records (named "Card 00105…", numbered as their holder) as users.
      const users = await getRoster(dev);
      return { device_id: dev.id, ok: true, users: isAdmin ? users : users.filter((u) => !u.localUIRight) };
    } catch (e) {
      // Last resort when no snapshot exists at all: visitor records only —
      // card records are cards, not people.
      try {
        const dbUsers = await getRows(
          `SELECT e.employee_no AS employeeNo, e.name, e.card_no, e.valid_begin, e.valid_end, e.status
           FROM dbo.WN_HIK_AccessGrants g
           JOIN dbo.WN_HIK_Employees e ON e.id = g.employee_id AND e.kind = 'visitor'
           WHERE g.device_id = ?`,
          [dev.id]
        );
        if (dbUsers.length > 0) {
          const mapped = dbUsers.map((u) => ({
            employeeNo: u.employeeNo,
            name: u.name,
            numOfCard: u.card_no ? 1 : 0,
            Valid: {
              enable: u.status !== 'expired',
              beginTime: u.valid_begin ? String(u.valid_begin) : null,
              endTime: u.valid_end ? String(u.valid_end) : null,
            },
          }));
          return { device_id: dev.id, ok: true, users: mapped, fromDb: true };
        }
      } catch {}
      return { device_id: dev.id, ok: false, error: String(e.message || e) };
    }
  }));
  // CNIC is available to every signed-in dashboard account (reception included).
  let cnics;
  try {
    cnics = {};
    for (const r of await getRows("SELECT employee_no, name, cnic FROM dbo.WN_HIK_Users WHERE cnic IS NOT NULL AND cnic <> ''"))
      cnics[`${r.employee_no}||${String(r.name || '').trim().toLowerCase()}`] = r.cnic;
  } catch { cnics = undefined; }
  // Job tags: a map of person -> tag name, plus the active tag list for pickers.
  let tags, tagList;
  try {
    tagList = (await getRows("SELECT Id, Name FROM dbo.WN_HIK_Tags WHERE Status = 1 ORDER BY Name")).map((t) => ({ id: t.Id, name: t.Name }));
    tags = {};
    for (const r of await getRows("SELECT u.employee_no, u.name, t.Name AS tag FROM dbo.WN_HIK_Users u JOIN dbo.WN_HIK_Tags t ON t.Id = u.tag_id"))
      tags[`${r.employee_no}||${String(r.name || '').trim().toLowerCase()}`] = r.tag;
  } catch { tags = undefined; tagList = undefined; }
  const people = rosters.flatMap((r) => r.users || []);
  cnics = onlyPeopleOn(cnics, people);
  tags = onlyPeopleOn(tags, people);
  res.json({ ok: true, rosters, ...(cnics ? { cnics } : {}), ...(tags ? { tags } : {}), ...(tagList ? { tagList } : {}) });
});

// Fix one person's credential gaps NOW: copy the union of their cards,
// fingerprints and face template to every reachable machine they exist on
// (matched by employee # AND name). Powers the mismatch banner's Fix button.
app.post('/api/consistency/fix', hardwareRateLimiter, async (req, res) => {
  const employeeNo = String(req.body?.employeeNo ?? '').trim();
  const name = String(req.body?.name ?? '').trim().toLowerCase();
  if (!employeeNo) return res.status(400).json({ ok: false, error: 'employeeNo required' });
  try {
    const devices = await getAllDevices();
    const members = [];
    await Promise.all(devices.map(async (dev) => {
      try {
        const users = await getRoster(dev);
        const u = users.find((x) => String(x.employeeNo) === employeeNo
          && String(x.name || '').trim().toLowerCase() === name);
        if (u) members.push({ dev, u });
      } catch { /* unreachable — skipped */ }
    }));
    if (members.length < 2) {
      return res.json({ ok: false, error: 'person found on fewer than 2 reachable machines — nothing to reconcile' });
    }
    const onlyIds = Array.isArray(req.body?.only_device_ids) && req.body.only_device_ids.length
      ? new Set(req.body.only_device_ids.map(Number))
      : null;
    const r = await syncCredentialGroup(members, onlyIds, { retryConflicts: true });
    invalidateRoster();
    // A refusal "already registered under #N" is NOT a copy — report it as a conflict.
    const conflicts = await Promise.all(r.conflicts.map(async (c) => ({ ...c, duplicateName: await holderName(c.duplicateWith) })));
    logSync(null, null, 'consistency-fix', !conflicts.length && !r.needsRecapture.length, { employeeNo, name, copied: r.copied, conflicts: conflicts.length, needsRecapture: r.needsRecapture.length, machines: members.length });
    res.json({ ok: true, machines: members.length, copied: r.copied, conflicts, needsRecapture: r.needsRecapture });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e) });
  }
});

// Harmonize ALL credentials (cards, fingerprints, face templates) across ALL machines
// for every user. Fixes discrepancies (e.g. user has face & fp on machine 1, but lacks
// face on machine 2..10) across the entire fleet in one pass.
app.post('/api/consistency/sync-all', hardwareRateLimiter, async (req, res) => {
  try {
    // 1. Sync any pending access grants / person profiles in DB to their machines
    const pending = await asSystem(() => syncAllPending()).catch(() => []);
    // 2. Full fleet credential harmonization across all online machines
    const credResult = await runCredentialSync();
    // 3. Push any vaulted templates (face/fingerprint) to machines lacking them
    const vaultedGaps = await closeCredentialGaps(500).catch(() => ({ written: 0 }));
    // 4. Invalidate roster caches so all subsequent queries pull fresh device data
    invalidateRoster();
    const totalCopied = (credResult?.copied || 0) + (vaultedGaps?.written || 0);
    logSync(null, null, 'fleet-credential-sync', true, { copied: totalCopied, pending: pending.length });
    res.json({ ok: true, copied: totalCopied, pending: pending.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Central-truth check: compare every person's credentials across machines and
// report disagreements. The auto-sync fixes what it can on its own; what it
// CANNOT fix (e.g. one card owned by different users on different machines)
// is exactly what this surfaces, so the dashboard stays the source of truth.
app.get('/api/consistency', async (req, res) => {
  try {
    const devices = await getAllDevices();
    const per = [];
    await Promise.all(devices.map(async (dev) => {
      try {
        // near-fresh scan — a stale cache here made fixed issues linger
        const users = await getRoster(dev, 5000);
        const all = [];
        let pos = 0;
        for (let i = 0; i < 50; i++) {
          const page = await isapi.readAllCards(dev, pos, 100);
          all.push(...page.list);
          if (!page.list.length || all.length >= page.total) break;
          pos += page.list.length;
        }
        const cards = new Map();
        for (const c of all) {
          const emp = String(c.employeeNo);
          if (!cards.has(emp)) cards.set(emp, []);
          cards.get(emp).push(String(c.cardNo));
        }
        per.push({ dev, users, cards });
      } catch { /* unreachable — skipped from the comparison */ }
    }));
    if (per.length < 2) return res.json({ ok: true, checked: per.length, issues: [] });

    const owners = new Map(); // cardNo -> Map(personKey -> {employeeNo, name, devices[]})
    const people = new Map(); // personKey -> {employeeNo, name, machines[]}
    for (const { dev, users, cards } of per) {
      for (const u of users) {
        const key = `${u.employeeNo}||${String(u.name || '').trim().toLowerCase()}`;
        if (!people.has(key)) people.set(key, { employeeNo: String(u.employeeNo), name: u.name || '', machines: [] });
        people.get(key).machines.push({
          dev,
          device: dev.name,
          cards: cards.get(String(u.employeeNo)) || [],
          fp: Number(u.numOfFP) || 0,
          face: Number(u.numOfFace) || 0,
        });
        for (const no of cards.get(String(u.employeeNo)) || []) {
          if (!owners.has(no)) owners.set(no, new Map());
          if (!owners.get(no).has(key)) owners.get(no).set(key, { employeeNo: String(u.employeeNo), name: u.name || '', devices: [] });
          owners.get(no).get(key).devices.push(dev.name);
        }
      }
    }

    const issues = [];
    const conflictedCards = new Set();
    // 1) One card number, different owners depending on the machine.
    for (const [cardNo, hold] of owners) {
      if (hold.size > 1) {
        conflictedCards.add(cardNo);
        const holders = [...hold.values()];
        issues.push({
          type: 'card-conflict', cardNo, holders,
          detail: `Card ${cardNo} belongs to ${holders
            .map((h) => `${h.name || '#' + h.employeeNo} on ${h.devices.join(', ')}`)
            .join(' BUT to ')} — pick one owner; auto-sync cannot reconcile this.`,
        });
      }
    }
    // 2/3/4) Same person, different cards / fingerprints / face across machines.
    for (const p of people.values()) {
      if (p.machines.length < 2) continue;
      const who = p.name || '#' + p.employeeNo;
      const union = [...new Set(p.machines.flatMap((m) => m.cards))];
      const missing = p.machines
        .map((m) => ({ device: m.device, device_id: m.dev?.id, missing: union.filter((c) => !m.cards.includes(c)) }))
        .filter((m) => m.missing.length);
      if (missing.length) {
        issues.push({
          type: 'cards-differ', employeeNo: p.employeeNo, name: p.name, union, missing,
          missing_ids: missing.map((m) => m.device_id).filter(Boolean),
          detail: `${who} holds ${union.length} card(s) in total but not on every machine: ` + missing
            .map((m) => `${m.device} lacks ${m.missing.map((c) => conflictedCards.has(c) ? c + ' (owned by another user there)' : c).join(', ')}`)
            .join('; ') + '.',
        });
      }
      const fpMax = Math.max(...p.machines.map((m) => m.fp));
      const fpMiss = p.machines.filter((m) => m.fp < fpMax);
      if (fpMax && fpMiss.length) {
        issues.push({
          type: 'fp-differ', employeeNo: p.employeeNo, name: p.name,
          missing_ids: fpMiss.map((m) => m.dev?.id).filter(Boolean),
          detail: `${who} has ${fpMax} fingerprint(s) on some machines but fewer on ${fpMiss.map((m) => `${m.device} (${m.fp})`).join(', ')} — auto-sync copies it when the template is exportable; if this persists, recapture once via Actions → Capture fingerprint (one scan enrolls it everywhere).`,
        });
      }
      const faceMax = Math.max(...p.machines.map((m) => m.face));
      const faceMiss = p.machines.filter((m) => m.face < faceMax);
      if (faceMax && faceMiss.length) {
        // Roster counts can lag right after a sync — trust the face library:
        // only report machines whose FDLib really has no template.
        const reallyMissing = (await Promise.all(faceMiss.map(async (m) => {
          try { return (await isapi.readFaces(m.dev, p.employeeNo)).length ? null : m; }
          catch { return null; /* unreachable — don't accuse it */ }
        }))).filter(Boolean);
        if (reallyMissing.length) {
          issues.push({
            type: 'face-differ', employeeNo: p.employeeNo, name: p.name,
            missing_ids: reallyMissing.map((m) => m.dev?.id).filter(Boolean),
            detail: `${who} has a face enrolled on some machines but not on ${reallyMissing.map((m) => m.device).join(', ')} — auto-sync should close this shortly.`,
          });
        }
      }
    }
    // Same employee # under different names = duplicated rows on the Users
    // page (people are matched by # AND name). Usually a rename that didn't
    // reach every machine (some were offline).
    const byNo = new Map();
    for (const p of people.values()) {
      if (!byNo.has(p.employeeNo)) byNo.set(p.employeeNo, []);
      byNo.get(p.employeeNo).push(p);
    }
    for (const [no, variants] of byNo) {
      if (variants.length > 1) {
        issues.push({
          type: 'name-split', employeeNo: no,
          detail: `Employee #${no} has different names on different machines: ` +
            variants.map((v) => `"${v.name || '(blank)'}" on ${v.machines.map((m) => m.device).join(', ')}`).join(' — vs — ') +
            `. They show as separate rows until renamed to match: Actions → Edit name/# on the wrongly-named row.`,
        });
      }
    }
    // A "missing fingerprint/face" on a machine where ANOTHER record of the same
    // person holds it is not a copy problem: the machine refuses the same finger
    // under a second number. Re-label those so the dashboard offers Compare & merge.
    try {
      const recs = new Map();
      for (const p of people.values()) {
        if (!recs.has(p.employeeNo)) recs.set(p.employeeNo, { employeeNo: p.employeeNo, name: p.name, names: new Map(), machines: [] });
        const r = recs.get(p.employeeNo);
        for (const m of p.machines) r.machines.push({ device_id: m.dev?.id, name: m.device, fp: m.fp, face: m.face, cards: m.cards });
      }
      const idx = duplicateIndex(recs, await loadEvidence());
      for (const iss of issues) {
        if ((iss.type !== 'fp-differ' && iss.type !== 'face-differ') || !idx.has(iss.employeeNo)) continue;
        const kind = iss.type === 'fp-differ' ? 'fp' : 'face';
        const { others, group } = idx.get(iss.employeeNo);
        const holders = others.filter((no) => (recs.get(no)?.machines || []).some((m) => iss.missing_ids.includes(m.device_id) && m[kind] > 0));
        if (!holders.length) continue;
        const hn = holders.map((no) => `#${no} ${recs.get(no).name}`).join(', ');
        iss.type = 'duplicate-person';
        iss.kind = kind === 'fp' ? 'fingerprint' : 'face';
        iss.duplicateOf = holders.map((no) => ({ employeeNo: no, name: recs.get(no).name }));
        iss.group = group.members;
        iss.detail = `${iss.name || '#' + iss.employeeNo} (#${iss.employeeNo}) is the same person as ${hn}: the ${iss.kind} is registered under the other number on ${iss.missing_ids.length} machine(s), and a machine refuses the same ${iss.kind} under a second number. Copying cannot fix this — compare the two records and merge them into one.`;
      }
    } catch { /* classification is best-effort */ }
    res.json({ ok: true, checked: per.length, issues });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ---- Duplicate people: the same person registered under two employee numbers ----
// list -> compare -> preview (dry run) -> merge (prepare / devices / finalize)
const adminOnly = (req, res) => {
  if ((req.auth?.role || 'user') === 'admin') return true;
  res.status(403).json({ ok: false, error: 'Only dashboard admins can merge duplicate people.' });
  return false;
};
app.get('/api/duplicates', async (req, res) => {
  try { res.json({ ok: true, ...(await listDuplicateGroups()) }); }
  catch (e) { res.status(500).json({ ok: false, error: String(e.message || e) }); }
});
app.get('/api/duplicates/compare', async (req, res) => {
  try {
    const members = String(req.query.members || '').split(',').map((x) => x.trim()).filter(Boolean);
    res.json({ ok: true, ...(await compareById(members)) });
  } catch (e) { res.status(400).json({ ok: false, error: String(e.message || e) }); }
});
app.post('/api/duplicates/preview', async (req, res) => {
  try { res.json({ ok: true, plan: await buildPlan(req.body || {}) }); }
  catch (e) { res.status(400).json({ ok: false, error: String(e.message || e) }); }
});
app.post('/api/duplicates/merge', hardwareRateLimiter, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const b = req.body || {};
  if (b.confirm !== true) return res.status(400).json({ ok: false, error: 'The merge must be confirmed.' });
  try {
    if (b.phase === 'prepare') {
      logAudit(req.auth?.username || 'admin', 'MERGE_DUPLICATE_START', `#${b.keepNo} <- ${(b.removeNos || []).map((n) => '#' + n).join(', ')}`, req.ip, { keepNo: b.keepNo, removeNos: b.removeNos, deviceIds: b.deviceIds });
      return res.json({ ok: true, ...(await mergePrepare(b)) });
    }
    if (b.phase === 'devices') return res.json({ ok: true, ...(await mergeDevices(b)) });
    if (b.phase === 'finalize') {
      const r = await mergeFinalize(b);
      if (r.ok) logAudit(req.auth?.username || 'admin', 'MERGE_DUPLICATE_DONE', `#${b.keepNo} <- ${(b.removeNos || []).map((n) => '#' + n).join(', ')}`, req.ip, { removed: r.removed });
      return res.json(r);
    }
    res.status(400).json({ ok: false, error: 'unknown phase' });
  } catch (e) { res.status(502).json({ ok: false, error: String(e.message || e) }); }
});

app.get('/api/expiring', async (req, res) => {
  try {
    const horizonDays = Math.min(Number(req.query.days) || 7, 60);
    const rows = await getRows(
      `SELECT e.employee_no AS employeeNo, e.name, e.valid_end AS validEnd, g.device_id, d.Device_Name AS device
       FROM dbo.WN_HIK_Employees e
       JOIN dbo.WN_HIK_AccessGrants g ON g.employee_id = e.id
       JOIN dbo.WN_HIK_Devices d ON d.id = g.device_id
       WHERE e.valid_end IS NOT NULL
         AND e.valid_end <= DATEADD(day, ?, SYSDATETIME())${hiddenDevSql('g.device_id')}
       ORDER BY e.valid_end ASC`,
      [horizonDays]
    );

    const now = new Date();
    const map = new Map();
    for (const r of rows) {
      const key = `${r.employeeNo}||${String(r.name || '').trim().toLowerCase()}`;
      if (!map.has(key)) {
        const d = r.validEnd ? new Date(r.validEnd) : null;
        map.set(key, {
          employeeNo: String(r.employeeNo),
          name: r.name || '',
          minEnd: d ? d.toISOString() : null,
          status: d && d < now ? 'expired' : 'expiring',
          on: []
        });
      }
      map.get(key).on.push({
        device_id: r.device_id,
        device: r.device,
        validEnd: r.validEnd ? new Date(r.validEnd).toISOString() : null
      });
    }

    res.json({ ok: true, items: [...map.values()], unreachable: [], horizonDays });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Extend a person's access by N days (default 30) on every machine they exist
// on. Extends from the current deadline if it's still in the future, otherwise
// from now. Dashboard-side records (visitors/cards) are kept in step so
// auto-delete doesn't fire at the old time.
app.post('/api/expiring/extend', async (req, res) => {
  const { employeeNo, name } = req.body || {};
  const days = Math.min(Number(req.body?.days) || 30, 365);
  if (!employeeNo) return res.status(400).json({ error: 'employeeNo required' });
  const devices = await getAllDevices();
  const p = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const results = [];
  let newEnd = null;
  for (const dev of devices) {
    try {
      const u = await isapi.getPerson(dev, String(employeeNo));
      if (!u) continue;
      if (name && String(u.name || '').trim().toLowerCase() !== String(name).trim().toLowerCase()) continue;
      const cur = u.Valid?.endTime ? new Date(u.Valid.endTime) : new Date();
      const base = !Number.isNaN(cur.getTime()) && cur > new Date() ? cur : new Date();
      newEnd = fmt(new Date(base.getTime() + days * 86400000));
      const r = await isapi.upsertPerson(dev, {
        employeeNo: String(employeeNo),
        name: u.name || `User ${employeeNo}`,
        admin: !!u.localUIRight,
        enabled: u.Valid?.enable !== false,
        validBegin: u.Valid?.beginTime || '2020-01-01T00:00:00',
        validEnd: newEnd,
      }, 'modify');
      logSync(null, dev.id, 'extend', r.ok, { employeeNo, days, validEnd: newEnd });
      results.push({ device: dev.name, ok: r.ok, error: r.ok ? undefined : isapi.describe(r) });
    } catch (e) {
      results.push({ device: dev.name, ok: false, error: String(e.message || e) });
    }
  }
  if (!results.length) return res.status(404).json({ ok: false, error: 'user not found on any machine' });
  if (newEnd) {
    await sp('WN_HIK_Access_Extend', { employee_no: String(employeeNo), valid_end: newEnd, valid_begin: null });
    const forwarded = req.headers['x-forwarded-for'];
    const clientIp = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || req.ip || '127.0.0.1');
    logAudit(req.auth?.username || 'admin', 'EXTEND_VALIDITY', name || `User ${employeeNo}`, clientIp, {
      employeeNo,
      days,
      newValidEnd: newEnd,
      devices: results.filter((x) => x.ok).map((x) => x.device),
    });
  }
  const okCount = results.filter((x) => x.ok).length;
  res.status(okCount ? 200 : 502).json({ ok: okCount > 0, newEnd, results });
});

// Dashboard summary counters.
app.get('/api/stats', async (req, res) => {
  try {
    let raw = {};
    try {
      const rows = await sp('WN_HIK_Stats_Get');
      raw = rows[0] || {};
    } catch {}

    const [devsCount, onlineDevsCount, activeEmpsCount, expiredEmpsCount, cardsCount, pendingSyncCount] = await Promise.all([
      getRow(`SELECT COUNT(*) AS n FROM dbo.WN_HIK_Devices dv WHERE 1=1${hiddenDevSql('dv.Id')}`).catch(() => ({ n: 0 })),
      getRow(`SELECT COUNT(*) AS n FROM dbo.WN_HIK_Devices dv WHERE dv.online = 1${hiddenDevSql('dv.Id')}`).catch(() => ({ n: 0 })),
      getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_Employees WHERE status = 'active' OR status IS NULL").catch(() => ({ n: 0 })),
      getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_Employees WHERE status = 'expired'").catch(() => ({ n: 0 })),
      getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_Cards").catch(async () => {
        return getRow("SELECT COUNT(DISTINCT card_no) AS n FROM dbo.WN_HIK_Employees WHERE card_no IS NOT NULL").catch(() => ({ n: 0 }));
      }),
      getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_AccessGrants WHERE sync_state IN ('pending','error','removing')").catch(() => ({ n: 0 })),
    ]);

    const base = {};
    for (const [k, v] of Object.entries(raw)) {
      base[k.toLowerCase()] = v;
    }

    let isBlocked = false;
    try {
      const b = await sp('WN_HIK_Settings_Get', { key: 'path_blocked_at' });
      isBlocked = Number(b[0]?.value) > Date.now() - 600000;
    } catch { /* ignore */ }

    // Non-admin logins count only the machines they can see (access.js).
    const devices = Number((isRestricted() ? null : base.devices) ?? devsCount?.n ?? 0);
    const devicesOnline = isBlocked ? 0 : Number((isRestricted() ? null : base.devicesonline) ?? onlineDevsCount?.n ?? 0);
    const active = Number(base.active ?? activeEmpsCount?.n ?? 0);
    const expired = Number(base.expired ?? expiredEmpsCount?.n ?? 0);
    const cards = Number(base.cards ?? cardsCount?.n ?? 0);
    const pendingSync = Number(base.pendingsync ?? pendingSyncCount?.n ?? 0);

    const now = new Date();
    const todayStr = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
    const yest = new Date(now.getTime() - 86400000);
    const yestStr = `${yest.getFullYear()}-${p2(yest.getMonth() + 1)}-${p2(yest.getDate())}`;

    const [todayRow, yestRow, uniqueTodayRow, lastEventRow] = await Promise.all([
      getRow('SELECT COUNT(*) AS n FROM dbo.WN_HIK_SyncLog WHERE CAST([Timestamp] AS DATE) = ?', [todayStr]).catch(() => ({ n: 0 })),
      getRow('SELECT COUNT(*) AS n FROM dbo.WN_HIK_SyncLog WHERE CAST([Timestamp] AS DATE) = ?', [yestStr]).catch(() => ({ n: 0 })),
      getRow(`SELECT COUNT(DISTINCT employee_no) AS n FROM dbo.WN_HIK_Events WITH (NOLOCK) WHERE event_time >= CAST(GETDATE() AS DATE) AND employee_no IS NOT NULL AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})${hiddenDevSql('device_id')}`).catch(async () => {
        return getRow("SELECT COUNT(DISTINCT Employee_id) AS n FROM dbo.WN_HIK_SyncLog WITH (NOLOCK) WHERE CAST([Timestamp] AS DATE) = ? AND Employee_id IS NOT NULL", [todayStr]).catch(() => ({ n: 0 }));
      }),
      getRow(`SELECT TOP 1 employee_no, name, device_name, event_time, card_no, access_event, access_event_details, access_event AS minor FROM dbo.WN_HIK_Events WITH (NOLOCK) WHERE name IS NOT NULL AND name <> '' AND event_time >= CAST(GETDATE() AS DATE)${hiddenDevSql('device_id')} ORDER BY event_time DESC`).catch(() => null),
    ]);

    const todayScans = todayRow?.n || 0;
    const yestScans = yestRow?.n || 0;
    let trendPct = 0;
    if (yestScans > 0) {
      trendPct = Math.round(((todayScans - yestScans) / yestScans) * 100);
    } else if (todayScans > 0) {
      trendPct = 100;
    }

    const uniqueToday = Number(uniqueTodayRow?.n) || 0;
    const lastEvent = lastEventRow ? {
      employeeNo: lastEventRow.employee_no || '',
      name: lastEventRow.name || '',
      deviceName: lastEventRow.device_name || '',
      time: lastEventRow.event_time ? new Date(lastEventRow.event_time).toISOString() : null,
      cardNo: lastEventRow.card_no || '',
      minor: lastEventRow.minor,
      ok: !isDeniedCategory(lastEventRow.minor),
    } : null;

    res.json({
      devices,
      devicesOnline,
      active,
      expired,
      cards,
      pendingSync,
      todayScans,
      yestScans,
      trendPct,
      uniqueToday,
      lastEvent,
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Unlocks from the mobile app are logged as plain text by that app:
// "Unlocked from the app by NAME (EMAIL) for OFFICE".
function appUnlockActor(l) {
  if (l.action !== 'mobile-unlock') return null;
  return /^Unlocked from the app by (.+?) \([^()]*\)/.exec(l.detail || '')?.[1] || null;
}

// Admin Audit Log API
app.get('/api/audit-logs', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const employeeNo = req.query.employeeNo ? String(req.query.employeeNo).trim() : null;
    let logs = [];
    if (employeeNo) {
      try {
        logs = await getRows(
          `SELECT TOP (${limit}) l.Id AS id, l.Employee_id AS employee_id, l.Device_id AS device_id, l.Action AS action, l.Ok AS ok, l.Detail AS detail, l.[Timestamp] AS ts, d.Device_Name AS device_name
           FROM dbo.WN_HIK_SyncLog l WITH (NOLOCK)
           LEFT JOIN dbo.WN_HIK_Devices d WITH (NOLOCK) ON d.Id = l.Device_id
           WHERE (l.Employee_id = @empNo OR l.Detail LIKE '%' + @empNo + '%' OR l.Action LIKE '%' + @empNo + '%')
           ORDER BY l.Id DESC`,
          { empNo: employeeNo }
        );
      } catch {
        const all = await sp('WN_HIK_Activity_Recent', { limit: 500 }).catch(() => []);
        logs = all.filter((l) => String(l.employee_id) === employeeNo || String(l.detail || '').includes(employeeNo));
      }
    } else {
      try {
        logs = await sp('WN_HIK_Activity_Recent', { limit });
      } catch {
        logs = await getRows(
          `SELECT TOP (${limit}) l.Id AS id, l.Employee_id AS employee_id, l.Device_id AS device_id, l.Action AS action, l.Ok AS ok, l.Detail AS detail, l.[Timestamp] AS ts, d.Device_Name AS device_name
           FROM dbo.WN_HIK_SyncLog l WITH (NOLOCK)
           LEFT JOIN dbo.WN_HIK_Devices d WITH (NOLOCK) ON d.Id = l.Device_id
           ORDER BY l.Id DESC`
        ).catch(() => []);
      }
    }
    logs = await dropHiddenRows(logs);
    const parsed = logs.map((l) => {
      let info = {};
      try { info = JSON.parse(l.detail || '{}'); } catch { info = l.detail || ''; }
      return {
        id: l.id,
        ts: l.ts,
        action: String(l.action).replace(/^AUDIT:/, ''),
        rawAction: l.action,
        actor: typeof info === 'object' && info?.actor ? info.actor : (appUnlockActor(l) || (String(l.action).startsWith('AUDIT:') ? 'admin' : 'system')),
        target: typeof info === 'object' && info?.target ? info.target : (l.device_name || ''),
        device_name: l.device_name || '',
        ip: typeof info === 'object' && info?.ip ? info.ip : '',
        info: typeof info === 'object' && info?.info !== undefined ? info.info : (typeof info === 'object' ? info : (l.detail || '')),
        rawDetail: l.detail || '',
        ok: l.ok,
      };
    });
    res.json({ ok: true, logs: parsed });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Analytics & Occupancy Engine API
app.get('/api/analytics', async (req, res) => {
  try {
    // Pull fresh events into the permanent archive in the background (throttled
    // to once a minute across viewers) without blocking the HTTP response.
    try {
      const last = await sp('WN_HIK_Settings_Get', { key: 'events_archived_at' });
      if (!(Number(last[0]?.value) > Date.now() - 60000)) {
        await sp('WN_HIK_Settings_Set', { key: 'events_archived_at', value: String(Date.now()) });
        // Fire-and-forget in background, never block client HTTP response
        asSystem(() => archiveEvents()).catch(() => {});
      }
    } catch { /* archive refresh is best-effort */ }

    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const nowD = new Date();
    const pd = (n) => String(n).padStart(2, '0');
    const todayISO = `${nowD.getFullYear()}-${pd(nowD.getMonth() + 1)}-${pd(nowD.getDate())}`;
    const from = DATE_RE.test(String(req.query.from || '')) ? String(req.query.from) : todayISO;
    const to = DATE_RE.test(String(req.query.to || '')) ? String(req.query.to) : todayISO;
    const [
      hourlyRows,
      doorRows,
      userRows,
      totalCountRow,
      devices,
      stats,
      empsCount,
      cardsCount
    ] = await Promise.all([
      getRows(
        `SELECT DATEPART(hour, event_time) AS hr, COUNT(*) AS cnt
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE event_time BETWEEN ? AND ?${hiddenDevSql('device_id')}
         GROUP BY DATEPART(hour, event_time)`,
        [`${from}T00:00:00`, `${to}T23:59:59`]
      ).catch(() => []),
      getRows(
        `SELECT device_name AS name, COUNT(*) AS count
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE event_time BETWEEN ? AND ? AND device_name IS NOT NULL${hiddenDevSql('device_id')}
         GROUP BY device_name
         ORDER BY count DESC`,
        [`${from}T00:00:00`, `${to}T23:59:59`]
      ).catch(() => []),
      getRows(
        `SELECT TOP 10 employee_no, name, COUNT(*) AS count
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE event_time BETWEEN ? AND ? AND (employee_no IS NOT NULL OR name IS NOT NULL) AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})${hiddenDevSql('device_id')}
         GROUP BY employee_no, name
         ORDER BY count DESC`,
        [`${from}T00:00:00`, `${to}T23:59:59`]
      ).catch(() => []),
      getRow(
        `SELECT COUNT(*) AS total
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE event_time BETWEEN ? AND ?${hiddenDevSql('device_id')}`,
        [`${from}T00:00:00`, `${to}T23:59:59`]
      ).catch(() => ({ total: 0 })),
      getAllDevices(),
      sp('WN_HIK_Stats_Get').catch(() => [{}]),
      getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_Employees WHERE status='active'").catch(() => ({ n: 0 })),
      getRow('SELECT COUNT(DISTINCT card_no) AS n FROM dbo.WN_HIK_Employees WHERE card_no IS NOT NULL').catch(() => ({ n: 0 })),
    ]);

    const s = stats[0] || {};
    const todayTotal = Number(totalCountRow?.total) || 0;

    // 1. Hourly Traffic Distribution
    const hourlyDistribution = new Array(24).fill(0);
    for (const r of hourlyRows) {
      const hr = Number(r.hr);
      if (!Number.isNaN(hr) && hr >= 0 && hr < 24) {
        hourlyDistribution[hr] = Number(r.cnt) || 0;
      }
    }

    // 2. Door / Machine Usage Breakdown
    const totalDoorScans = doorRows.reduce((acc, d) => acc + (Number(d.count) || 0), 0) || 1;
    const doorUsage = doorRows.map((d) => ({
      name: d.name,
      count: Number(d.count) || 0,
      percent: Math.round(((Number(d.count) || 0) / totalDoorScans) * 100),
    }));

    // 3. Peak Hour (12-hour format)
    let peakHour = 9;
    let maxPeak = 0;
    hourlyDistribution.forEach((cnt, hr) => {
      if (cnt > maxPeak) { maxPeak = cnt; peakHour = hr; }
    });
    const peakHourLabel = fmt12HourRange(peakHour);

    // 4. Estimated Live Headcount
    const liveHeadcount = Math.max(0, Math.min(todayTotal, s.active || 0));

    // 5. Credential Breakdown
    const credentials = {
      cards: cardsCount?.n || 0,
      activeMembers: empsCount?.n || 0,
      totalDevices: devices.length,
    };

    // 6. Top users
    const totalUserScans = userRows.reduce((acc, u) => acc + (Number(u.count) || 0), 0) || 1;
    const userScans = userRows.map((u) => ({
      employeeNo: u.employee_no || '',
      name: u.name || '',
      count: Number(u.count) || 0,
      percent: Math.round(((Number(u.count) || 0) / totalUserScans) * 100),
    }));

    res.json({
      ok: true,
      liveHeadcount,
      todayTotal,
      peakHourLabel,
      maxPeak,
      hourlyDistribution,
      doorUsage,
      credentials,
      devicesCount: devices.length,
      onlineCount: s.devicesOnline || 0,
      userScans,
      range: { from, to },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Detail scans and breakdown for a specific hour of a specific day
app.get('/api/analytics/hourly-details', async (req, res) => {
  try {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const nowD = new Date();
    const today = `${nowD.getFullYear()}-${p2(nowD.getMonth() + 1)}-${p2(nowD.getDate())}`;
    const date = DATE_RE.test(String(req.query.date || '')) ? req.query.date : today;
    const hour = Math.max(0, Math.min(23, Number(req.query.hour) || 0));

    // Best-effort background archive refresh for today
    if (date === today) {
      try {
        const lastA = await sp('WN_HIK_Settings_Get', { key: 'events_archived_at' });
        if (!(Number(lastA[0]?.value) > Date.now() - 60000)) {
          await sp('WN_HIK_Settings_Set', { key: 'events_archived_at', value: String(Date.now()) });
          asSystem(() => archiveEvents()).catch(() => {});
        }
      } catch { }
    }

    const startStr = `${date}T${p2(hour)}:00:00`;
    const endStr = `${date}T${p2(hour)}:59:59`;

    const events = await getRows(
      `SELECT TOP 1000
         e.device_id,
         e.device_name AS device,
         e.employee_no AS employeeNoString,
         COALESCE(NULLIF(e.name, ''), emp.name, '') AS name,
         e.card_no AS cardNo,
         e.access_event, access_event_details, access_event AS minor,
         e.machine_event_no AS serialNo,
         e.event_time AS time
       FROM dbo.WN_HIK_Events e WITH (NOLOCK)
       LEFT JOIN dbo.WN_HIK_Employees emp WITH (NOLOCK) ON emp.employee_no = e.employee_no
       WHERE e.event_time BETWEEN ? AND ?${hiddenDevSql('e.device_id')}
       ORDER BY e.event_time DESC`,
      [startStr, endStr]
    ).catch(() => []);

    // Also get live events from active devices if it's the current hour of today and DB has few rows
    let combinedEvents = events || [];
    if (date === today && hour === nowD.getHours() && combinedEvents.length < 5) {
      try {
        const devs = (await getAllDevices()).filter((d) => d.online);
        const liveFetches = await Promise.all(
          devs.slice(0, 8).map(async (dev) => {
            try {
              const live = await isapi.readEvents(dev, 30);
              return (live.events || []).filter((ev) => {
                if (!ev.time) return false;
                const evDate = String(ev.time).slice(0, 10);
                const evHr = Number(String(ev.time).slice(11, 13));
                return evDate === date && evHr === hour;
              });
            } catch { return []; }
          })
        );
        const seenSerials = new Set(combinedEvents.map((e) => `${e.device_id}-${e.serialNo}`));
        for (const list of liveFetches) {
          for (const ev of list) {
            const key = `${ev.device_id}-${ev.serialNo}`;
            if (!seenSerials.has(key)) {
              seenSerials.add(key);
              combinedEvents.push(ev);
            }
          }
        }
        combinedEvents.sort((a, b) => new Date(b.time) - new Date(a.time));
      } catch { }
    }

    // Compute stats
    const totalScans = combinedEvents.length;
    const uniquePersons = new Set(
      combinedEvents.map((e) => e.employeeNoString || e.name).filter(Boolean)
    ).size;
    const machineCounts = {};
    const methodCounts = { face: 0, fp: 0, card: 0, other: 0, denied: 0 };

    for (const e of combinedEvents) {
      const dName = e.device || 'Unknown Terminal';
      machineCounts[dName] = (machineCounts[dName] || 0) + 1;
      if (isDeniedCategory(e.minor)) methodCounts.denied++;
      if (e.minor === 75 || e.minor === 76 || e.minor === 104) methodCounts.face++;
      else if (e.minor === 38 || e.minor === 39) methodCounts.fp++;
      else if (e.cardNo) methodCounts.card++;
      else methodCounts.other++;
    }

    res.json({
      ok: true,
      date,
      hour,
      totalScans,
      uniquePersons,
      machineCounts,
      methodCounts,
      events: combinedEvents
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Single user deep analytics breakdown (scan history, doors, peak times, and recent logs)
// Monthly member statement: per-day first entry / last activity, scans and
// rooms used, aggregated from the events archive. ?emp=&name=&month=YYYY-MM
app.get('/api/statement', async (req, res) => {
  try {
    const emp = String(req.query.emp || '').trim();
    const name = String(req.query.name || '').trim();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
    if (!emp || !month) return res.status(400).json({ error: 'emp and month=YYYY-MM required' });
    const from = `${month}-01T00:00:00`;
    const [y, m] = month.split('-').map(Number);
    const to = `${y}-${p2(m)}-${p2(new Date(y, m, 0).getDate())}T23:59:59`;

    const rows = await getRows(
      `SELECT CONVERT(varchar(10), e.event_time, 126) AS day,
              MIN(e.event_time) AS first_in,
              MAX(e.event_time) AS last_seen,
              COUNT(*) AS scans
       FROM dbo.WN_HIK_Events e WITH (NOLOCK)
       WHERE e.employee_no = ? AND e.event_time BETWEEN ? AND ?${hiddenDevSql('e.device_id')}
         AND e.access_event NOT IN (${DENIED_CODES})
       GROUP BY CONVERT(varchar(10), e.event_time, 126)
       ORDER BY day`,
      [emp, from, to]
    );
    // rooms/doors used per day (device names, entrances included but marked)
    const devRows = await getRows(
      `SELECT CONVERT(varchar(10), e.event_time, 126) AS day, e.device_name, COUNT(*) AS n
       FROM dbo.WN_HIK_Events e WITH (NOLOCK)
       WHERE e.employee_no = ? AND e.event_time BETWEEN ? AND ?${hiddenDevSql('e.device_id')}
         AND e.access_event NOT IN (${DENIED_CODES})
       GROUP BY CONVERT(varchar(10), e.event_time, 126), e.device_name`,
      [emp, from, to]
    );
    const doorsByDay = {};
    for (const d of devRows) {
      (doorsByDay[d.day] ??= []).push(d.device_name);
    }
    // Per-scan timeline: every individual scan with its time, door and event
    // label — the detailed breakdown under each day.
    const eventRows = await getRows(
      `SELECT CONVERT(varchar(10), e.event_time, 126) AS day,
              CONVERT(varchar(8), e.event_time, 108) AS time,
              e.device_name, e.access_event_details AS label, e.access_event AS code
       FROM dbo.WN_HIK_Events e WITH (NOLOCK)
       WHERE e.employee_no = ? AND e.event_time BETWEEN ? AND ?${hiddenDevSql('e.device_id')}
         AND e.access_event NOT IN (${DENIED_CODES})
       ORDER BY e.event_time`,
      [emp, from, to]
    );
    const eventsByDay = {};
    for (const ev of eventRows) {
      (eventsByDay[ev.day] ??= []).push({ time: String(ev.time).slice(0, 5), door: ev.device_name, label: ev.label || `Event ${ev.code}` });
    }
    const days = rows.map((r) => ({
      day: r.day,
      first_in: String(r.first_in).slice(11, 16),
      last_seen: String(r.last_seen).slice(11, 16),
      scans: r.scans,
      doors: (doorsByDay[r.day] || []).sort(),
      events: eventsByDay[r.day] || [],
    }));
    const allDoors = [...new Set(devRows.map((d) => d.device_name))].sort();
    // CNIC + room from the members table for the header
    const u = await getRow(
      'SELECT TOP 1 name, cnic, room FROM dbo.WN_HIK_Users WHERE employee_no = ?', [emp]
    ).catch(() => null);
    res.json({
      ok: true,
      member: { employee_no: emp, name: u?.name || name || `User ${emp}`, cnic: u?.cnic || null, room: u?.room || null },
      month,
      days,
      totals: {
        visit_days: days.length,
        total_scans: days.reduce((a, b) => a + b.scans, 0),
        doors_used: allDoors,
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.get('/api/analytics/user/:employeeNo', async (req, res) => {
  try {
    const rawEmpNo = String(req.params.employeeNo || '').trim();
    const nameQuery = String(req.query.name || '').trim();
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const nowD = new Date();
    const today = `${nowD.getFullYear()}-${p2(nowD.getMonth() + 1)}-${p2(nowD.getDate())}`;
    const from = DATE_RE.test(String(req.query.from || '')) ? req.query.from : today;
    const to = DATE_RE.test(String(req.query.to || '')) ? req.query.to : today;

    // 1. Employee profile from DB
    let emp = null;
    if (rawEmpNo && rawEmpNo !== 'null' && rawEmpNo !== 'undefined' && rawEmpNo !== '0') {
      emp = await getRow('SELECT * FROM dbo.WN_HIK_Employees WHERE employee_no = ?', [rawEmpNo]).catch(() => null);
    }
    if (!emp && nameQuery) {
      emp = await getRow('SELECT * FROM dbo.WN_HIK_Employees WHERE name = ?', [nameQuery]).catch(() => null);
    }

    const empNo = emp?.employee_no || (rawEmpNo !== '0' && rawEmpNo !== 'null' && rawEmpNo !== 'undefined' ? rawEmpNo : '');
    const empName = emp?.name || nameQuery;

    let userWhere = '';
    let userParams = [];
    if (empNo && empName) {
      userWhere = '(employee_no = ? OR name = ?)';
      userParams = [empNo, empName];
    } else if (empNo) {
      userWhere = 'employee_no = ?';
      userParams = [empNo];
    } else if (empName) {
      userWhere = 'name = ?';
      userParams = [empName];
    } else {
      userWhere = '1=0';
      userParams = [];
    }

    // 2. Assigned devices/doors from AccessGrants (or derived from active terminal events)
    let grants = [];
    if (emp?.id) {
      grants = await getRows(
        `SELECT d.Id AS id, d.Device_Name AS name, d.Location AS location, gg.Name AS grp, d.Online AS online
         FROM dbo.WN_HIK_AccessGrants g
         JOIN dbo.WN_HIK_Devices d ON d.id = g.device_id
         LEFT JOIN dbo.WN_HIK_Groups gg ON gg.Id = d.Group_id
         WHERE g.employee_id = ?`,
        [emp.id]
      ).catch(() => []);
    }

    if (grants.length === 0 && userWhere !== '1=0') {
      // If user was enrolled directly on a physical terminal (not provisioned via web dashboard),
      // discover the gates/terminals they are authorized on from event logs
      const eventWhere = userWhere.replace(/\bemployee_no\b/g, 'e.employee_no').replace(/\bname\b/g, 'e.name');
      const activeDevs = await getRows(
        `SELECT DISTINCT d.Id AS id, d.Device_Name AS name, d.Location AS location, gg.Name AS grp, d.Online AS online
         FROM dbo.WN_HIK_Events e WITH (NOLOCK)
         JOIN dbo.WN_HIK_Devices d WITH (NOLOCK) ON d.id = e.device_id OR d.Device_Name = e.device_name
         LEFT JOIN dbo.WN_HIK_Groups gg ON gg.Id = d.Group_id
         WHERE ${eventWhere}${hiddenDevSql('e.device_id')}`,
        userParams
      ).catch(() => []);
      if (activeDevs.length > 0) {
        grants = activeDevs.map((d) => ({ ...d, directEnroll: true }));
      }
    }

    // 3. User scan breakdown per door in range
    const doorBreakdown = await getRows(
      `SELECT device_name AS name, COUNT(*) AS count
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE ${userWhere}${hiddenDevSql('device_id')}
         AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})
         AND event_time BETWEEN ? AND ?
       GROUP BY device_name
       ORDER BY count DESC`,
      [...userParams, `${from}T00:00:00`, `${to}T23:59:59`]
    ).catch(() => []);

    // 4. Hourly distribution for user
    const hourlyRows = await getRows(
      `SELECT DATEPART(hour, event_time) AS hr, COUNT(*) AS count
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE ${userWhere}${hiddenDevSql('device_id')}
         AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})
         AND event_time BETWEEN ? AND ?
       GROUP BY DATEPART(hour, event_time)`,
      [...userParams, `${from}T00:00:00`, `${to}T23:59:59`]
    ).catch(() => []);

    const hourly = new Array(24).fill(0);
    let peakHr = 0;
    let peakVal = 0;
    for (const r of hourlyRows) {
      const h = Number(r.hr);
      if (!Number.isNaN(h) && h >= 0 && h < 24) {
        const cnt = Number(r.count) || 0;
        hourly[h] = cnt;
        if (cnt > peakVal) {
          peakVal = cnt;
          peakHr = h;
        }
      }
    }

    // 5. Total scans, first scan, last scan in range
    const metaRow = await getRow(
      `SELECT COUNT(*) AS total, MIN(event_time) AS first_scan, MAX(event_time) AS last_scan
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE ${userWhere}${hiddenDevSql('device_id')}
         AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})
         AND event_time BETWEEN ? AND ?`,
      [...userParams, `${from}T00:00:00`, `${to}T23:59:59`]
    ).catch(() => ({ total: 0, first_scan: null, last_scan: null }));

    // 6. Recent scan event log entries (latest 30 in range, or fallback to latest historical)
    let recentEvents = await getRows(
      `SELECT TOP 30 id, device_name, event_time, card_no, access_event, access_event_details, access_event AS minor
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE ${userWhere}${hiddenDevSql('device_id')}
         AND event_time BETWEEN ? AND ?
       ORDER BY event_time DESC`,
      [...userParams, `${from}T00:00:00`, `${to}T23:59:59`]
    ).catch(() => []);

    let fallbackAllTime = false;
    if (recentEvents.length === 0) {
      recentEvents = await getRows(
        `SELECT TOP 20 id, device_name, event_time, card_no, access_event, access_event_details, access_event AS minor
         FROM dbo.WN_HIK_Events WITH (NOLOCK)
         WHERE ${userWhere}${hiddenDevSql('device_id')}
         ORDER BY event_time DESC`,
        userParams
      ).catch(() => []);
      if (recentEvents.length > 0) fallbackAllTime = true;
    }

    // 7. All-time total scans
    const allTimeRow = await getRow(
      `SELECT COUNT(*) AS total
       FROM dbo.WN_HIK_Events WITH (NOLOCK)
       WHERE ${userWhere}${hiddenDevSql('device_id')}
         AND ISNULL(access_event, 0) NOT IN (${DENIED_CODES})`,
      userParams
    ).catch(() => ({ total: 0 }));

    const totalScans = Number(metaRow?.total) || 0;

    res.json({
      ok: true,
      user: {
        employeeNo: empNo,
        name: empName || `User ${empNo}`,
        cardNo: emp?.card_no || (recentEvents.find((e) => e.card_no)?.card_no) || '',
        roomNo: emp?.room_no || '',
        status: emp?.status || 'active',
        validBegin: emp?.valid_begin,
        validEnd: emp?.valid_end,
      },
      grants,
      totalScans,
      allTimeScans: Number(allTimeRow?.total) || totalScans,
      firstScan: metaRow?.first_scan ? String(metaRow.first_scan) : null,
      lastScan: metaRow?.last_scan ? String(metaRow.last_scan) : null,
      peakHourLabel: peakVal > 0 ? `${fmt12HourRange(peakHr)} (${peakVal} scans)` : '—',
      doors: doorBreakdown.map((d) => ({
        name: d.name || 'Terminal',
        count: Number(d.count) || 0,
        percent: totalScans > 0 ? Math.round(((Number(d.count) || 0) / totalScans) * 100) : 0,
      })),
      hourly,
      recentEvents: recentEvents.map((e) => ({
        id: e.id,
        device: e.device_name || 'Terminal',
        time: e.event_time ? String(e.event_time) : null,
        cardNo: e.card_no,
        minor: e.minor,
      })),
      fallbackAllTime,
      range: { from, to },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});



// 404 API & Global Error Handlers
app.use(notFoundHandler);
app.use(errorHandler);

// Global process guards to catch unexpected background errors gracefully
process.on('unhandledRejection', (reason, promise) => {
  console.error('[unhandled-rejection] Promise:', promise, 'Reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[uncaught-exception] Error:', err.message || err, err.stack);
});

const PORT = process.env.PORT || 3000;
const isServerless = !!process.env.VERCEL;

// On Vercel the app is exported as a serverless function: no listen(), no
// background schedulers (and no LAN access to the machines — a copy running
// inside the co-working network remains the device agent).
if (!isServerless) {
  (async () => {
    try {
      await initDb();
      await seedDevices();
      const key = await ensureApiKey();
      app.listen(PORT, () => {
        console.log(`\n  WorkNest Access Control → http://localhost:${PORT}`);
        console.log(`  Database: SQL Server ${process.env.DB_SERVER}:${process.env.DB_PORT || 1433} / ${process.env.DB_NAME}`);
        console.log(`  Booking API key (X-API-Key): ${key}\n`);
        startScheduler();
      });
    } catch (e) {
      console.error('FATAL: could not connect to SQL Server —', e.message);
      process.exit(1);
    }
  })();
}

export default app;
