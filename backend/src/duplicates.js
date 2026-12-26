// "Duplicate people": the same physical person registered under TWO employee
// numbers (e.g. a booking re-created the member, or a name was re-typed).
// A machine refuses the same finger under a second number, so credentials can
// never be synced between the two records — they must be MERGED into one.
//
//  detect  -> groups of employee numbers that are the same person (+ evidence)
//  compare -> everything we know about each record (machines, credentials,
//             activity, booking link) so a human can pick the one to KEEP
//  plan    -> dry run: exactly what a merge would do (nothing is changed)
//  merge   -> prepare (secure templates) -> devices (per machine) -> finalize
//             (verify, then remove the duplicate's rows from the database)
//
// Safety rules: the kept record is never deleted; the duplicate is only
// deleted from a machine after the kept record is on it; every template is
// vaulted under the kept number BEFORE anything is deleted; all steps are
// idempotent so a half-finished merge can simply be run again.
import { getRow, getRows, getAllDevices, run, logSync, queueOp, isUnreachableErr, saveFpTemplate, saveFaceTemplate, withTransaction } from './db.js';
import * as isapi from './isapi.js';
import { getRoster, getCardTable, invalidateRoster } from './machineCache.js';

// ---------------------------------------------------------------- helpers
const TITLES = new Set(['dr', 'mr', 'mrs', 'ms', 'miss', 'prof', 'engr', 'eng', 'sir', 'madam', 'm', 'md', 'mohd', 'muhammad', 'mohammad', 'mohammed', 'muhammed']);

// trim, lower case, punctuation -> space, collapse spaces, drop leading titles
export function normalizeName(n) {
  let parts = String(n || '').toLowerCase().replace(/[._,\-]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  while (parts.length > 1 && TITLES.has(parts[0])) parts.shift();
  return parts.join(' ');
}

function validCnic(c) {
  const s = String(c || '').replace(/\D/g, '');
  return /^\d{13}$/.test(s) && !/^(\d)\1{12}$/.test(s) ? s : null;
}

const isEntrance = (dev) => String(dev.grp || '').trim().toLowerCase().startsWith('entrance');
const siteOf = (dev) => String(dev.location_id ?? '');
// Locations where any of these records is already on an entrance. A merged
// person belongs on every entrance THERE, never on another location's doors.
const entranceSites = (recs, devices) => {
  const held = new Set(recs.filter(Boolean).flatMap((r) => r.machines).map((m) => m.device_id));
  return new Set(devices.filter((d) => isEntrance(d) && held.has(d.id)).map(siteOf));
};
const isMember = (no) => { const n = Number(no); return !Number.isFinite(n) || n < 9000; }; // 9000+ = visitors / day passes
const numSort = (a, b) => (Number(a) - Number(b)) || String(a).localeCompare(String(b));

// ---------------------------------------------------------------- records
// One record per employee number, built from the machine rosters (served from
// snapshots when fresh, so this is cheap) and the card tables.
export async function collectRecords({ devices = null } = {}) {
  const devs = devices || await getAllDevices();
  const per = (await Promise.all(devs.map(async (dev) => {
    try {
      const users = await getRoster(dev);
      const cards = new Map();
      try {
        for (const c of await getCardTable(dev)) {
          const k = String(c.employeeNo);
          if (!cards.has(k)) cards.set(k, []);
          cards.get(k).push(String(c.cardNo));
        }
      } catch { /* card counts from the roster are still shown */ }
      return { dev, users, cards };
    } catch { return null; } /* unreachable and no snapshot */
  }))).filter(Boolean);

  const records = new Map();
  for (const { dev, users, cards } of per) {
    for (const u of users) {
      const no = String(u.employeeNo);
      if (!isMember(no)) continue;
      if (!records.has(no)) records.set(no, { employeeNo: no, names: new Map(), machines: [] });
      const rec = records.get(no);
      const nm = String(u.name || '').trim();
      rec.names.set(nm, (rec.names.get(nm) || 0) + 1);
      rec.machines.push({
        device_id: dev.id,
        name: dev.name,
        code: dev.code || null,
        entrance: isEntrance(dev),
        fp: Number(u.numOfFP) || 0,
        face: Number(u.numOfFace) || 0,
        cardCount: Number(u.numOfCard) || 0,
        cards: cards.get(no) || [],
        validBegin: u.Valid?.beginTime || null,
        validEnd: u.Valid?.endTime || null,
        enabled: u.Valid?.enable !== false,
        admin: !!u.localUIRight,
      });
    }
  }
  for (const rec of records.values()) {
    rec.name = [...rec.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  }
  return { records, checked: per.length, devices: devs };
}

// ---------------------------------------------------------------- evidence
// DB-side facts used to group records: CNICs, last seen, and which employee
// numbers a machine refused a finger for because ANOTHER number holds it.
export async function loadEvidence() {
  const ev = { cnic: new Map(), lastSeen: new Map(), links: [] };
  try {
    for (const r of await getRows("SELECT employee_no, cnic FROM dbo.WN_HIK_Users WHERE cnic IS NOT NULL AND cnic <> ''")) {
      const c = validCnic(r.cnic); if (c) ev.cnic.set(String(r.employee_no), c);
    }
  } catch { /* table/column may not exist */ }
  try {
    for (const r of await getRows('SELECT employee_no, cnic, last_seen, last_device FROM dbo.WN_HIK_KnownUsers')) {
      const no = String(r.employee_no);
      const c = validCnic(r.cnic); if (c && !ev.cnic.has(no)) ev.cnic.set(no, c);
      if (r.last_seen) ev.lastSeen.set(no, { at: String(r.last_seen), device: r.last_device || null });
    }
  } catch { /* optional */ }
  try {
    // sync-fingerprint rows carry employeeNo + duplicateWith; older
    // store-fingerprint rows only carry duplicateWith, so they are paired with
    // the capture-fingerprint that happened seconds earlier.
    const rows = await getRows(
      `SELECT TOP 4000 s.Action AS action, s.Detail AS detail,
              (SELECT TOP 1 c.Detail FROM dbo.WN_HIK_SyncLog c WITH (NOLOCK)
                 WHERE c.Action='capture-fingerprint' AND c.Id < s.Id AND c.Timestamp >= DATEADD(minute,-5,s.Timestamp)
                 ORDER BY c.Id DESC) AS cap
       FROM dbo.WN_HIK_SyncLog s WITH (NOLOCK)
       WHERE s.Action IN ('sync-fingerprint','store-fingerprint','merge-duplicate')
         AND s.Detail LIKE '%"duplicateWith":"%' AND s.Timestamp > DATEADD(day,-180,SYSDATETIME())
       ORDER BY s.Id DESC`);
    const seen = new Set();
    for (const r of rows) {
      let d; try { d = JSON.parse(r.detail); } catch { continue; }
      let emp = d.employeeNo;
      if (!emp && r.cap) { try { emp = JSON.parse(r.cap).employeeNo; } catch { /* ignore */ } }
      const other = d.duplicateWith;
      if (!emp || !other || String(emp) === String(other)) continue;
      const k = [String(emp), String(other)].sort(numSort).join('|');
      if (seen.has(k)) continue;
      seen.add(k);
      ev.links.push({ a: String(emp), b: String(other) });
    }
  } catch { /* optional */ }
  return ev;
}

// ---------------------------------------------------------------- detection
// Union-find over employee numbers; every edge carries its evidence.
export function detectGroups(records, ev) {
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const no of records.keys()) parent.set(no, no);
  const edges = []; // {a,b,type,detail,strength}
  const addEdge = (a, b, type, detail, strength) => { edges.push({ a, b, type, detail, strength }); union(a, b); };

  // (a) a machine refused the finger under one number because the other holds it
  for (const l of ev.links || []) {
    if (records.has(l.a) && records.has(l.b))
      addEdge(l.a, l.b, 'fingerprint', `The machines refuse the same finger under #${l.b} and #${l.a} — it is already registered under the other number`, 3);
  }
  // (c) same CNIC
  const byCnic = new Map();
  for (const no of records.keys()) {
    const c = ev.cnic?.get(no); if (!c) continue;
    if (!byCnic.has(c)) byCnic.set(c, []);
    byCnic.get(c).push(no);
  }
  for (const [c, nos] of byCnic) for (let i = 1; i < nos.length; i++)
    addEdge(nos[0], nos[i], 'cnic', `Same CNIC ${c}`, 2);
  // (b) same normalized name
  const byName = new Map();
  for (const [no, r] of records) {
    const n = normalizeName(r.name); if (n.length < 3) continue;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(no);
  }
  // pairwise, and never between two records with DIFFERENT CNICs (two people who share a first name)
  for (const [n, nos] of byName) for (let i = 0; i < nos.length; i++) for (let j = i + 1; j < nos.length; j++) {
    // compare the CNICs of the two whole groups so a CNIC-less record cannot bridge two different people
    const comp = (x) => { const r = find(x); return new Set([...records.keys()].filter((k) => find(k) === r).map((k) => ev.cnic?.get(k)).filter(Boolean)); };
    const ci = comp(nos[i]); const cj = comp(nos[j]);
    if (ci.size && cj.size && ![...ci].some((c) => cj.has(c))) continue;
    addEdge(nos[i], nos[j], 'name', `Same name "${n}"`, 1);
  }

  const groups = new Map();
  for (const no of records.keys()) {
    const root = find(no);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(no);
  }
  const out = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort(numSort);
    const set = new Set(members);
    const gEdges = edges.filter((e) => set.has(e.a) && set.has(e.b));
    const best = Math.max(...gEdges.map((e) => e.strength));
    out.push({
      id: members.join('-'),
      members,
      confidence: best >= 3 ? 'certain' : best === 2 ? 'high' : 'name-only',
      evidence: gEdges.map((e) => ({ type: e.type, detail: e.detail, a: e.a, b: e.b })),
    });
  }
  return out.sort((x, y) => numSort(x.members[0], y.members[0]));
}

// ---------------------------------------------------------------- enrich
async function sqlIn(prefix, nos) {
  return { text: `${prefix} (${nos.map(() => '?').join(',')})`, params: nos };
}

async function loadMemberFacts(nos, ev) {
  const facts = new Map(nos.map((n) => [n, { lastEvent: null, events: 0, bookings: [], persons: [], vault: { fingers: [], face: false }, cnic: ev.cnic?.get(n) || null, lastSeen: ev.lastSeen?.get(n) || null, tag: null, room: null }]));
  try {
    const q = await sqlIn('SELECT employee_no, MAX(event_time) AS t, COUNT(*) AS n FROM dbo.WN_HIK_Events WITH (NOLOCK) WHERE employee_no IN', nos);
    for (const r of await getRows(`${q.text} GROUP BY employee_no`, q.params)) { const f = facts.get(String(r.employee_no)); if (f) { f.lastEvent = r.t ? String(r.t) : null; f.events = Number(r.n) || 0; } }
  } catch { /* optional */ }
  try {
    const q = await sqlIn('SELECT employee_no, finger_no FROM dbo.WN_HIK_FpVault WHERE employee_no IN', nos);
    for (const r of await getRows(q.text, q.params)) facts.get(String(r.employee_no))?.vault.fingers.push(Number(r.finger_no));
    const q2 = await sqlIn('SELECT employee_no FROM dbo.WN_HIK_FaceVault WHERE employee_no IN', nos);
    for (const r of await getRows(q2.text, q2.params)) { const f = facts.get(String(r.employee_no)); if (f) f.vault.face = true; }
  } catch { /* optional */ }
  try {
    const q = await sqlIn('SELECT employee_no, room, tag_id FROM dbo.WN_HIK_Users WHERE employee_no IN', nos);
    for (const r of await getRows(q.text, q.params)) { const f = facts.get(String(r.employee_no)); if (f) { f.room = r.room || null; f.tag = r.tag_id || null; } }
  } catch { /* optional */ }
  try {
    // booking-system link: WN_HIK_PersonMap(PersonId -> machine employee #)
    const q = await sqlIn(
      `SELECT m.MachineID AS emp, p.Name AS person, d.SpaceName AS space, a.AssignedFrom AS af, a.AssignedTo AS at, a.RemovedOn AS removed, d.IsDeleted AS del
       FROM dbo.WN_HIK_PersonMap m
       JOIN dbo.WN_Persons p ON p.PersonId = m.PersonId
       LEFT JOIN dbo.WN_BookingAttendants a ON a.PersonId = m.PersonId
       LEFT JOIN dbo.WN_BookingDetails d ON d.Id = a.BookingDetailId
       WHERE m.MachineID IN`, nos);
    const today = new Date().toISOString().slice(0, 10);
    for (const r of await getRows(q.text, q.params)) {
      const f = facts.get(String(r.emp)); if (!f) continue;
      if (!f.persons.includes(r.person)) f.persons.push(r.person);
      if (r.space) {
        const active = !r.removed && !r.del && (!r.at || String(r.at).slice(0, 10) >= today);
        f.bookings.push({ person: r.person, space: r.space, from: r.af ? String(r.af).slice(0, 10) : null, to: r.at ? String(r.at).slice(0, 10) : null, active });
      }
    }
  } catch { /* booking tables may not exist on this DB */ }
  return facts;
}

const latest = (...ds) => ds.filter(Boolean).map((d) => String(d).replace(' ', 'T')).sort().pop() || null;

// Full comparison data for one group of employee numbers.
export async function compareGroup(members, ctx) {
  const { records, ev } = ctx;
  const facts = await loadMemberFacts(members, ev);
  const rows = members.map((no) => {
    const r = records.get(no); const f = facts.get(no);
    const activityAt = latest(f.lastSeen?.at, f.lastEvent);
    const ends = r.machines.map((m) => m.validEnd).filter(Boolean).sort();
    const entrances = r.machines.filter((m) => m.entrance);
    const rooms = r.machines.filter((m) => !m.entrance);
    return {
      employeeNo: no, name: r.name, cnic: f.cnic, tag: f.tag, room: f.room,
      lastSeen: f.lastSeen?.at || null, lastSeenDevice: f.lastSeen?.device || null, lastEvent: f.lastEvent, events: f.events, activityAt,
      activeBooking: f.bookings.some((b) => b.active), bookings: f.bookings, bookingPersons: f.persons,
      machines: r.machines.map((m) => ({ ...m })),
      entranceCount: entrances.length, rooms: rooms.map((m) => ({ device_id: m.device_id, name: m.name, code: m.code })),
      fingerprints: Math.max(0, ...r.machines.map((m) => m.fp)), face: r.machines.some((m) => m.face > 0),
      cards: [...new Set(r.machines.flatMap((m) => m.cards))],
      validUntil: ends.length ? ends[ends.length - 1] : null,
      vault: f.vault,
    };
  });
  // keep = active booking first, then the most recent activity, then the newer number
  const ranked = [...rows].sort((a, b) =>
    (Number(b.activeBooking) - Number(a.activeBooking))
    || (Number(!!b.cnic) - Number(!!a.cnic))
    || String(b.activityAt || '').localeCompare(String(a.activityAt || ''))
    || (Number(b.employeeNo) - Number(a.employeeNo)));
  const suggestedKeep = ranked[0].employeeNo;
  // room machines a merged record can end up on: every room any record is on
  const roomMap = new Map();
  for (const r of rows) for (const m of r.machines) if (!m.entrance) {
    if (!roomMap.has(m.device_id)) roomMap.set(m.device_id, { device_id: m.device_id, name: m.name, code: m.code, heldBy: [] });
    roomMap.get(m.device_id).heldBy.push(r.employeeNo);
  }
  return { members: rows, suggestedKeep, roomChoices: [...roomMap.values()] };
}

// All groups, summarised for the list view (compare data loaded per group).
export async function listDuplicateGroups() {
  const [{ records, checked }, ev] = await Promise.all([collectRecords(), loadEvidence()]);
  const groups = detectGroups(records, ev);
  const out = [];
  for (const g of groups) {
    const r = g.members.map((no) => records.get(no));
    out.push({
      ...g,
      people: r.map((x) => ({ employeeNo: x.employeeNo, name: x.name, machines: x.machines.length, fp: Math.max(0, ...x.machines.map((m) => m.fp)), face: x.machines.some((m) => m.face > 0) })),
    });
  }
  return { checked, groups: out };
}

// Numbers that are no longer on any machine but still have rows in the vaults /
// members table / known-users (e.g. #1047, #1078) and belong to the same person
// by name or CNIC — offered for clean-up with the merge.
async function findStale(members, records, ev) {
  const names = new Set(members.map((no) => normalizeName(records.get(no).name)).filter((n) => n.length >= 3));
  const cnics = new Set(members.map((no) => ev.cnic.get(no)).filter(Boolean));
  const out = new Map();
  const add = (no, name, cnic, where) => {
    no = String(no);
    if (records.has(no) || !isMember(no)) return;
    const hit = (name && names.has(normalizeName(name))) || (validCnic(cnic) && cnics.has(validCnic(cnic)));
    if (!hit) return;
    if (!out.has(no)) out.set(no, { employeeNo: no, name: name || '', where: [] });
    if (!out.get(no).where.includes(where)) out.get(no).where.push(where);
  };
  const tryRows = async (sqlText, where) => { try { for (const r of await getRows(sqlText)) add(r.employee_no, r.name, r.cnic, where); } catch { /* optional */ } };
  await tryRows('SELECT DISTINCT employee_no, name, NULL AS cnic FROM dbo.WN_HIK_FpVault', 'fingerprint vault');
  await tryRows('SELECT DISTINCT employee_no, name, NULL AS cnic FROM dbo.WN_HIK_FaceVault', 'face vault');
  await tryRows('SELECT employee_no, name, cnic FROM dbo.WN_HIK_Users', 'members table');
  await tryRows('SELECT employee_no, name, cnic FROM dbo.WN_HIK_KnownUsers', 'known users');
  return [...out.values()].sort((a, b) => numSort(a.employeeNo, b.employeeNo));
}

export async function compareById(groupMembers) {
  const [{ records }, ev] = await Promise.all([collectRecords(), loadEvidence()]);
  const nos = groupMembers.map(String).filter((n) => records.has(n));
  if (nos.length < 2) throw new Error('These records are no longer both on the machines — refresh the list.');
  const group = detectGroups(new Map(nos.map((n) => [n, records.get(n)])), ev)[0]
    || { id: nos.join('-'), members: nos, confidence: 'name-only', evidence: [] };
  return { group: { id: group.id, confidence: group.confidence, evidence: group.evidence }, stale: await findStale(nos, records, ev), ...(await compareGroup(nos, { records, ev })) };
}

// For the mismatch banner: which people are really the same person as another
// record. Returns Map employeeNo -> [{employeeNo,name,machines:[device_id..]}].
export function duplicateIndex(records, ev) {
  const idx = new Map();
  for (const g of detectGroups(records, ev)) {
    for (const no of g.members) idx.set(no, { group: g, others: g.members.filter((x) => x !== no) });
  }
  return idx;
}

// ---------------------------------------------------------------- templates
async function vaultFingers(no) {
  return getRows('SELECT finger_no, template, updated_at FROM dbo.WN_HIK_FpVault WHERE employee_no=? ORDER BY updated_at DESC', [String(no)]);
}
async function vaultFace(no) {
  return (await getRow('SELECT TOP 1 model_data FROM dbo.WN_HIK_FaceVault WHERE employee_no=? ORDER BY updated_at DESC', [String(no)]))?.model_data || null;
}

// One template per finger of ONE employee number: slot -> {template, source, at}.
// Every machine exports its own encoding of a finger, so two templates that
// differ are NOT two fingers — within a number, the slot is the finger.
// Vault first, then (READ-only) machine exports for slots the vault lacks.
async function fingersOf(no, rec, byDev) {
  const own = new Map();
  for (const v of await vaultFingers(no).catch(() => [])) {
    const slot = Number(v.finger_no) || 1;
    if (!own.has(slot)) own.set(slot, { template: v.template, source: `vault #${no}`, at: v.updated_at || null });
  }
  const holders = (rec?.machines || []).filter((m) => m.fp > 0).sort((a, b) => Number(b.entrance) - Number(a.entrance)).slice(0, 4);
  for (const m of holders) {
    const dev = byDev.get(m.device_id); if (!dev) continue;
    try {
      for (const p of await isapi.readFingerprints(dev, no)) {
        const slot = Number(p.fingerPrintID) || 1;
        if (!own.has(slot)) own.set(slot, { template: p.fingerData, source: `machine ${dev.name} #${no}`, at: null });
      }
    } catch { /* unreachable */ }
  }
  return own;
}

// Which of the duplicate's slots are PROVEN to be a finger the kept number
// already has: a machine refused it under the other number after both were
// last enrolled. Without proof the finger is carried over — a spare finger is
// harmless, a lost one locks the person out.
async function sameFingerSlots({ keepNo, dupNo, keepFingers, dupFingers, records }) {
  const same = new Set();
  if (!keepFingers.size || !dupFingers.size) return same;
  // one machine holding a finger for BOTH numbers accepted them as different
  const keepOn = new Set((records.get(keepNo)?.machines || []).filter((m) => m.fp > 0).map((m) => m.device_id));
  if ((records.get(dupNo)?.machines || []).some((m) => m.fp > 0 && keepOn.has(m.device_id))) return same;
  const ms = (t) => (t ? new Date(t).getTime() : NaN);
  let rows = [];
  try {
    rows = await getRows(
      `SELECT TOP 500 Detail AS detail, [Timestamp] AS ts FROM dbo.WN_HIK_SyncLog WITH (NOLOCK)
       WHERE Action = 'sync-fingerprint' AND (Detail LIKE ? OR Detail LIKE ?) ORDER BY Id DESC`,
      [`%"duplicateWith":"${keepNo}"%`, `%"duplicateWith":"${dupNo}"%`]);
  } catch { return same; }
  for (const r of rows) {
    let d; try { d = JSON.parse(r.detail); } catch { continue; }
    const from = String(d.employeeNo); const other = String(d.duplicateWith);
    const slot = Number(d.fingerPrintID) || 1;
    let k; let dupSlot;
    if (from === dupNo && other === keepNo) { dupSlot = slot; k = [...keepFingers.values()]; }
    else if (from === keepNo && other === dupNo && dupFingers.size === 1) { dupSlot = [...dupFingers.keys()][0]; k = [keepFingers.get(slot)]; }
    else continue;
    const enrolled = [dupFingers.get(dupSlot), ...k].map((f) => ms(f?.at));
    // an unknown or later enrolment means the refusal may be about an old finger
    if (enrolled.every((t) => ms(r.ts) >= t)) same.add(dupSlot);
  }
  return same;
}

// Gather every credential the merged person must keep: finger templates (slot
// -> template), a face model and card numbers — from the vault first, then
// whatever the machines export (READ-only calls). save=true vaults everything
// under the KEPT number.
async function harvest({ keepNo, dupNos, records, devs, save }) {
  const keepFirst = [keepNo, ...dupNos];
  const byDev = new Map(devs.map((d) => [d.id, d]));
  const fingers = await fingersOf(keepNo, records.get(keepNo), byDev); // slot -> {template, source}
  const keepFingers = new Map(fingers);
  for (const no of dupNos) {
    const own = await fingersOf(no, records.get(no), byDev);
    const same = await sameFingerSlots({ keepNo, dupNo: no, keepFingers, dupFingers: own, records });
    for (const [slot, f] of own) {
      if (same.has(slot) || [...fingers.values()].some((x) => x.template === f.template)) continue;
      let s = slot;
      if (fingers.has(s)) { s = 1; while (fingers.has(s) && s <= 10) s++; } // another finger on a taken slot moves to a free one
      if (s <= 10) fingers.set(s, f);
    }
  }
  let face = null;
  for (const no of keepFirst) { const m = await vaultFace(no).catch(() => null); if (m) { face = { model: m, source: `vault #${no}` }; break; } }

  // the face, READ-only from the machines (entrances first), when the vault has none
  for (const no of keepFirst) {
    const rec = records.get(no); if (!rec) continue;
    if (!face) {
      for (const m of rec.machines.filter((x) => x.face > 0).sort((a, b) => Number(b.entrance) - Number(a.entrance)).slice(0, 3)) {
        const dev = byDev.get(m.device_id); if (!dev) continue;
        try { const f = await isapi.readFaces(dev, no); if (f.length) { face = { model: f[0].modelData, source: `machine ${dev.name} #${no}` }; break; } } catch { /* unreachable */ }
      }
    }
  }
  const cards = [...new Set(keepFirst.flatMap((no) => (records.get(no)?.machines || []).flatMap((m) => m.cards)))];
  if (save) {
    const keepName = records.get(keepNo)?.name || '';
    // rows already in the vault are left alone: re-saving would make them look newly enrolled
    for (const [slot, f] of fingers) if (f.source !== `vault #${keepNo}`) await saveFpTemplate(keepNo, keepName, slot, f.template);
    if (face) await saveFaceTemplate(keepNo, keepName, face.model);
  }
  return { fingers, face, cards };
}

// ---------------------------------------------------------------- plan (dry run)
async function dbImpact(dupNos) {
  const out = [];
  for (const no of dupNos) {
    const cnt = async (label, sqlText) => {
      try { const n = Number((await getRow(sqlText, [no]))?.n) || 0; if (n) out.push({ no, label, n }); } catch { /* table missing */ }
    };
    await cnt('fingerprint templates in the fingerprint vault', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_FpVault WHERE employee_no=?');
    await cnt('face templates in the face vault', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_FaceVault WHERE employee_no=?');
    await cnt('row(s) in the members table (WN_HIK_Users)', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_Users WHERE employee_no=?');
    await cnt('row(s) in WN_HIK_KnownUsers', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_KnownUsers WHERE employee_no=?');
    await cnt('queued machine operation(s) for this number', "SELECT COUNT(*) AS n FROM dbo.WN_HIK_PendingOps WHERE employee_no=? AND op<>'delete-user'");
    await cnt('card record(s) held by this number (re-pointed to the kept number)', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_Cards WHERE Employee_no=?');
    await cnt('booking link(s) in WN_HIK_PersonMap (re-pointed to the kept number)', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_PersonMap WHERE MachineID=?');
    await cnt('archived door event(s) (re-labelled with the kept number, history kept)', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_Events WHERE employee_no=?');
    await cnt('visitor record(s) with this number (left untouched)', 'SELECT COUNT(*) AS n FROM dbo.WN_HIK_Visitors WHERE Employee_no=?');
  }
  return out;
}

const fmtEnd = (d) => (d ? String(d).slice(0, 10) : 'no end date');

export async function buildPlan({ keepNo, removeNos, deviceIds }) {
  keepNo = String(keepNo); removeNos = [...new Set((removeNos || []).map(String))].filter((n) => n !== keepNo);
  if (!keepNo || !removeNos.length) throw new Error('Pick the record to keep and at least one duplicate to remove.');
  const { records, devices } = await collectRecords();
  const keep = records.get(keepNo);
  if (!keep) throw new Error(`#${keepNo} was not found on any machine — it cannot be the kept record.`);
  const dups = removeNos.map((n) => records.get(n)).filter(Boolean);
  const wantedRooms = new Set((deviceIds || []).map(Number));
  const h = await harvest({ keepNo, dupNos: removeNos, records, devs: devices, save: false });

  const machineIds = new Set([keep, ...dups].flatMap((r) => r.machines.map((m) => m.device_id)));
  // the merged record must be on EVERY entrance of its own location(s) (some records are missing on one or two)
  const sites = entranceSites([keep, ...dups], devices);
  for (const d of devices) if (isEntrance(d) && sites.has(siteOf(d))) machineIds.add(d.id);
  const devPlans = [];
  const warnings = [];
  const finalRooms = []; const finalEntrances = [];
  for (const dev of devices) {
    if (!machineIds.has(dev.id)) continue;
    const kp = keep.machines.find((m) => m.device_id === dev.id) || null;
    const dpList = dups.map((d) => ({ d, m: d.machines.find((m) => m.device_id === dev.id) })).filter((x) => x.m);
    const entrance = isEntrance(dev);
    const wanted = !!kp || entrance || wantedRooms.has(dev.id);
    const steps = [];
    const ends = [kp, ...dpList.map((x) => x.m)].filter(Boolean).map((m) => m.validEnd).filter(Boolean).sort();
    const endTo = ends.length ? ends[ends.length - 1] : null;
    if (wanted && !kp) steps.push(`Add #${keepNo} ${keep.name} (valid until ${fmtEnd(endTo)})`);
    else if (wanted && kp && endTo && kp.validEnd && String(kp.validEnd) < String(endTo)) steps.push(`Extend #${keepNo}'s validity to ${fmtEnd(endTo)}`);
    for (const x of dpList) steps.push(`Delete duplicate #${x.d.employeeNo} ${x.d.name} (its ${x.m.fp ? 'finger, ' : ''}${x.m.face ? 'face, ' : ''}${x.m.cards.length ? 'card ' + x.m.cards.join('/') + ', ' : ''}profile)`.replace(/, \)/, ')'));
    let endFp = kp ? kp.fp : 0; let endFace = kp ? kp.face : 0;
    if (wanted) {
      const needFp = h.fingers.size > 0 && (!kp || kp.fp < h.fingers.size);
      if (needFp) { steps.push(`Put ${h.fingers.size} fingerprint${h.fingers.size === 1 ? '' : 's'} on #${keepNo}`); endFp = Math.max(endFp, h.fingers.size); }
      if (h.face && !(kp && kp.face)) { steps.push(`Put the face on #${keepNo}`); endFace = 1; }
      const missCards = h.cards.filter((c) => !(kp?.cards || []).includes(c));
      if (missCards.length) steps.push(`Put card${missCards.length === 1 ? '' : 's'} ${missCards.join(', ')} on #${keepNo}`);
    } else if (dpList.length) steps.push('Room dropped: #' + keepNo + ' will NOT be on this machine');
    if (!steps.length) continue;
    const hadFp = [kp, ...dpList.map((x) => x.m)].some((m) => m && m.fp > 0);
    const hadFace = [kp, ...dpList.map((x) => x.m)].some((m) => m && m.face > 0);
    if (wanted && ((hadFp && endFp === 0) || (hadFace && endFace === 0))) {
      warnings.push(`${dev.name}: #${keepNo} will have no ${hadFp && endFp === 0 ? 'fingerprint' : 'face'} here — no template could be exported, so one re-scan is needed (Actions → Capture).`);
    }
    if (wanted) (entrance ? finalEntrances : finalRooms).push(dev);
    devPlans.push({ device_id: dev.id, device: dev.name, entrance, steps, endFp, endFace, online: !!dev.online });
  }
  const db = await dbImpact(removeNos);
  if (!h.fingers.size && [keep, ...dups].some((r) => r.machines.some((m) => m.fp > 0)))
    warnings.push('No fingerprint template could be read from the vault or the machines. Where #' + keepNo + ' does not already hold the finger, the person must scan once more.');
  const offline = devPlans.filter((p) => !p.online).map((p) => p.device);
  if (offline.length) warnings.push(`Offline now (changes are queued and applied when they reconnect): ${offline.join(', ')}.`);

  const fpTxt = h.fingers.size ? `finger${h.fingers.size === 1 ? '' : 's'} ${[...h.fingers.keys()].sort((a, b) => a - b).join(', ')}` : 'no finger template available';
  const roomNames = finalRooms.map((d) => d.name);
  const endState = `After merge: #${keepNo} ${keep.name} — ${fpTxt}${h.face ? ', face' : ''}${h.cards.length ? ', card ' + h.cards.join('/') : ''} — on ${finalEntrances.length ? `Entrance ×${finalEntrances.length}` : 'no entrance'}${roomNames.length ? ', ' + roomNames.join(', ') : ''}; ${removeNos.map((n) => '#' + n).join(', ')} removed from every machine and the database.`;

  return {
    keep: { employeeNo: keepNo, name: keep.name },
    remove: removeNos.map((n) => ({ employeeNo: n, name: records.get(n)?.name || '(database rows only — not on any machine)' })),
    credentials: {
      fingers: [...h.fingers.entries()].map(([slot, f]) => ({ slot, source: f.source })),
      face: h.face ? h.face.source : null,
      cards: h.cards,
    },
    devices: devPlans,
    db,
    warnings,
    needsAck: warnings.some((w) => /re-scan|scan once more/.test(w)),
    endState,
  };
}

// ---------------------------------------------------------------- merge: step 1
// Secure every template under the kept number (vault) BEFORE anything is deleted.
export async function mergePrepare({ keepNo, removeNos }) {
  keepNo = String(keepNo); removeNos = [...new Set((removeNos || []).map(String))].filter((n) => n !== keepNo);
  if (!removeNos.length) throw new Error('nothing to merge');
  const { records, devices } = await collectRecords();
  if (!records.get(keepNo)) throw new Error(`#${keepNo} is not on any machine — refusing to merge into a record that does not exist.`);
  const h = await harvest({ keepNo, dupNos: removeNos, records, devs: devices, save: true });
  logSync(null, null, 'merge-duplicate', true, { step: 'prepare', keep: keepNo, remove: removeNos, fingers: h.fingers.size, face: !!h.face, cards: h.cards.length });
  return { fingers: h.fingers.size, face: !!h.face, cards: h.cards };
}

// ---------------------------------------------------------------- merge: step 2
// One machine. Order matters: keep record exists -> duplicate deleted (frees
// the finger and card numbers it held) -> credentials added to the keep record.
async function mergeOneDevice(dev, ctx) {
  const { keepNo, keepName, dupNos, wanted, fingers, faceModel, cards, rec } = ctx; // ctx.acceptRescan: delete even when no template can be moved
  const out = { device_id: dev.id, device: dev.name, ok: true, queued: false, steps: [], conflicts: [], errors: [], sameSlots: [] };
  const fail = (msg) => { out.ok = false; out.errors.push(msg); };
  const snapKeep = rec.get(keepNo)?.machines.find((m) => m.device_id === dev.id) || null;
  const snapDups = dupNos.filter((n) => rec.get(n)?.machines.some((m) => m.device_id === dev.id));
  const mergedRecord = (persons) => {
    const ps = persons.filter(Boolean);
    const begins = ps.map((p) => p.Valid?.beginTime || p.validBegin).filter(Boolean).sort();
    const ends = ps.map((p) => p.Valid?.endTime || p.validEnd).filter(Boolean).sort();
    return {
      employeeNo: keepNo,
      name: ps.find((p) => String(p.employeeNo) === keepNo)?.name || keepName,
      admin: ps.some((p) => p.localUIRight || p.admin),
      validBegin: begins[0] || '2020-01-01T00:00:00',
      validEnd: ends[ends.length - 1] || '2037-12-31T23:59:59',
      enabled: ps.some((p) => (p.Valid ? p.Valid.enable !== false : p.enabled !== false)),
    };
  };
  let keepP; let dupPs = [];
  try {
    keepP = await isapi.getPerson(dev, keepNo);
    for (const n of dupNos) { const p = await isapi.getPerson(dev, n); if (p) dupPs.push(p); }
  } catch (e) {
    if (!isUnreachableErr(e)) { fail(String(e.message || e)); logSync(null, dev.id, 'merge-duplicate', false, { keep: keepNo, error: out.errors[0] }); return out; }
    // Offline: queue — order matters (delete the duplicate first, then grant the kept record).
    try {
      for (const n of snapDups) await queueOp(dev.id, 'delete-user', n, {});
      if (wanted) {
        const pers = [snapKeep && { employeeNo: keepNo, name: keepName, validBegin: snapKeep.validBegin, validEnd: snapKeep.validEnd, enabled: snapKeep.enabled, admin: snapKeep.admin },
          ...snapDups.map((n) => { const m = rec.get(n).machines.find((x) => x.device_id === dev.id); return { employeeNo: n, validBegin: m.validBegin, validEnd: m.validEnd, enabled: m.enabled, admin: m.admin }; })];
        await queueOp(dev.id, 'grant', keepNo, {
          record: mergedRecord(pers), cards,
          prints: [...fingers].map(([slot, tmpl]) => ({ fingerPrintID: slot, fingerData: tmpl })),
          faces: faceModel ? [faceModel] : [],
        });
      }
      out.queued = true; out.steps.push('machine offline — queued, applies when it reconnects');
    } catch (qe) { fail(`offline and could not queue: ${String(qe.message || qe)}`); }
    logSync(null, dev.id, 'merge-duplicate', out.ok, { keep: keepNo, remove: dupNos, queued: out.queued });
    return out;
  }
  try {
    // Lock-out safe order, per machine: (1) the kept record exists; (2) each
    // credential is MOVED — removed from the old number and immediately added
    // to the kept number, verified, and put back on the old number if the add
    // fails; (3) only when the kept record holds everything, the duplicate
    // person is deleted. A machine where anything failed keeps the duplicate.
    const rec2 = mergedRecord([keepP, ...dupPs].filter(Boolean).map((p) => ({ ...p, employeeNo: String(p.employeeNo) })));
    if (wanted) {
      if (!keepP) {
        let r = await isapi.upsertPerson(dev, rec2, 'add');
        if (!r.ok) r = await isapi.upsertPerson(dev, rec2, 'modify');
        if (!r.ok) throw new Error(isapi.describe(r));
        out.steps.push(`added #${keepNo}`);
      } else {
        const curEnd = keepP.Valid?.endTime; const curBegin = keepP.Valid?.beginTime;
        if ((rec2.validEnd && curEnd && rec2.validEnd > curEnd) || (rec2.validBegin && curBegin && rec2.validBegin < curBegin) || (rec2.enabled && keepP.Valid?.enable === false)) {
          const r = await isapi.upsertPerson(dev, { ...rec2, name: keepP.name || keepName }, 'modify');
          if (!r.ok) throw new Error(isapi.describe(r));
          out.steps.push(`updated #${keepNo} validity`);
        }
      }
    }
    let safeToDelete = true;
    const refetchKeep = async () => isapi.getPerson(dev, keepNo).catch(() => null);
    if (wanted) {
      // ---- fingerprints
      const dupHasFp = dupPs.some((p) => Number(p.numOfFP) > 0);
      let kp = (await refetchKeep()) || keepP;
      const keepFp = Number(kp?.numOfFP) || 0;
      if (fingers.size && keepFp < fingers.size) {
        let have = new Set();
        if (keepFp) { try { have = new Set((await isapi.readFingerprints(dev, keepNo)).map((q) => q.fingerPrintID)); } catch { /* unknown */ } }
        const haveKnown = !keepFp || have.size > 0;
        const missing = [...fingers].filter(([slot]) => !have.has(slot));
        // remember what the old number holds so it can be put back
        const removed = [];
        for (const p of dupPs.filter((x) => Number(x.numOfFP) > 0)) {
          let prints = [];
          try { prints = await isapi.readFingerprints(dev, String(p.employeeNo)); } catch { /* not exportable */ }
          if (!prints.length) prints = [...fingers].map(([slot, tmpl]) => ({ fingerPrintID: slot, fingerData: tmpl }));
          const d = await isapi.deleteFingerprint(dev, String(p.employeeNo));
          if (d.ok) { removed.push({ no: String(p.employeeNo), prints }); continue; }
          // Some models cannot delete one person's fingers ("does not support that operation"): remove the whole duplicate
          // person here instead (its finger goes with it), and re-create it with its fingers if the move fails.
          if (!/not ?support|notSupport|invalid ?operation/i.test(`${isapi.describe(d)} ${d.subStatusCode || ''}`)) {
            throw new Error(`could not remove the finger from #${p.employeeNo}: ${isapi.describe(d)}`);
          }
          const del = await isapi.deletePerson(dev, String(p.employeeNo));
          if (!del.ok && !/notExist/i.test(String(del.subStatusCode || ''))) throw new Error(`could not remove #${p.employeeNo} to free its finger: ${isapi.describe(del)}`);
          out.steps.push(`removed #${p.employeeNo} (this model cannot delete a finger alone)`);
          removed.push({ no: String(p.employeeNo), prints, wholePerson: {
            employeeNo: String(p.employeeNo), name: p.name,
            validBegin: p.Valid?.beginTime, validEnd: p.Valid?.endTime, enabled: p.Valid ? p.Valid.enable !== false : true,
            admin: !!p.localUIRight } });
        }
        let addErr = null;
        for (const [slot, tmpl] of missing) {
          const r = await isapi.addFingerprint(dev, keepNo, tmpl, slot);
          if (String(r.duplicateWith) === keepNo) { // the machine itself says: a finger this number already has
            if (haveKnown) out.sameSlots.push(slot);
            continue;
          }
          if (r.ok || /alreadyexist/i.test(String(r.subStatusCode || ''))) continue;
          if (r.duplicateWith) out.conflicts.push({ deviceId: dev.id, deviceName: dev.name, employeeNo: keepNo, duplicateWith: String(r.duplicateWith), kind: 'fingerprint' });
          addErr = `finger ${slot}: ${isapi.describe(r)}`; break;
        }
        if (!addErr) { // read back
          const back = await refetchKeep();
          if (!(Number(back?.numOfFP) > 0)) addErr = 'the finger could not be read back from the kept record';
        }
        if (addErr) {
          for (const x of removed) {
            if (x.wholePerson) await isapi.upsertPerson(dev, x.wholePerson, 'add').catch(() => {});
            for (const pr of x.prints) await isapi.addFingerprint(dev, x.no, pr.fingerData, pr.fingerPrintID).catch(() => {});
          }
          out.steps.push('finger move failed — finger put back on the old number');
          fail(`${addErr} (rolled back, nobody is locked out)`);
          safeToDelete = false;
        } else if (missing.length) out.steps.push(`moved ${missing.length} finger(s) to #${keepNo}`);
      } else if (!keepFp && dupHasFp && !fingers.size && !ctx.acceptRescan) {
        fail('the duplicate holds a finger here but no template is available to move it — not deleted (would lock the person out). Re-run with the re-scan accepted, then scan the finger on the kept number.');
        safeToDelete = false;
      }
      // ---- cards (a card number can only live on one record per machine)
      if (safeToDelete) {
        const cardSet = new Set(cards);
        const dupCards = new Map(); // card -> dup number
        for (const p of dupPs) { try { for (const c of await isapi.readCards(dev, String(p.employeeNo))) { cardSet.add(c); dupCards.set(c, String(p.employeeNo)); } } catch { /* snapshot list still applies */ } }
        let haveCards = [];
        try { haveCards = await isapi.readCards(dev, keepNo); } catch { /* assume none */ }
        for (const c of cardSet) {
          if (haveCards.includes(c)) continue;
          const holder = dupCards.get(c);
          if (holder) await isapi.deleteCard(dev, c).catch(() => {});
          const r = await isapi.addCard(dev, keepNo, c);
          if (r.ok || /alreadyexist|duplicate/i.test(String(r.subStatusCode || ''))) { out.steps.push(`card ${c} moved`); continue; }
          if (holder) await isapi.addCard(dev, holder, c).catch(() => {});
          fail(`card ${c}: ${isapi.describe(r)} (put back on #${holder || 'old number'})`);
          safeToDelete = false; break;
        }
      }
      // ---- face
      if (safeToDelete && faceModel && !(Number((await refetchKeep())?.numOfFace) > 0)) {
        const dupFace = dupPs.filter((p) => Number(p.numOfFace) > 0);
        for (const p of dupFace) await isapi.deleteFace(dev, String(p.employeeNo)).catch(() => {});
        const r = await isapi.addFaceByModel(dev, keepNo, faceModel);
        if (r.ok || /alreadyexist/i.test(String(r.subStatusCode || ''))) out.steps.push('face moved');
        else {
          for (const p of dupFace) await isapi.addFaceByModel(dev, String(p.employeeNo), faceModel).catch(() => {});
          if (r.duplicateKind === 'face') out.conflicts.push({ deviceId: dev.id, deviceName: dev.name, employeeNo: keepNo, duplicateWith: r.duplicateWith, kind: 'face' });
          fail(`face: ${isapi.describe(r)} (put back on the old number)`);
          safeToDelete = false;
        }
      }
    }
    // ---- finally: the duplicate person goes (its leftovers go with it)
    if (safeToDelete) {
      for (const p of dupPs) {
        const r = await isapi.deletePerson(dev, String(p.employeeNo));
        if (!r.ok && !/notExist/i.test(String(r.subStatusCode || ''))) throw new Error(`could not delete #${p.employeeNo}: ${isapi.describe(r)}`);
        out.steps.push(`deleted #${p.employeeNo}`);
      }
    } else if (dupPs.length) out.steps.push(`kept #${dupPs.map((p) => p.employeeNo).join(', #')} on this machine (unsafe to delete)`);
  } catch (e) {
    if (isUnreachableErr(e)) fail('machine stopped responding — run the merge again');
    else fail(String(e.message || e));
  }
  invalidateRoster(dev.id);
  logSync(null, dev.id, 'merge-duplicate', out.ok, { keep: keepNo, remove: dupNos, steps: out.steps, errors: out.errors, conflicts: out.conflicts });
  return out;
}

export async function mergeDevices({ keepNo, removeNos, deviceIds, onlyIds, acceptRescan }) {
  keepNo = String(keepNo); removeNos = [...new Set((removeNos || []).map(String))].filter((n) => n !== keepNo);
  const { records, devices } = await collectRecords();
  const keep = records.get(keepNo);
  if (!keep) throw new Error(`#${keepNo} is not on any machine — refusing to merge into a record that does not exist.`);
  const wantedRooms = new Set((deviceIds || []).map(Number));
  const fingers = new Map((await vaultFingers(keepNo)).map((v) => [Number(v.finger_no), v.template]));
  const faceModel = await vaultFace(keepNo);
  const cards = [...new Set([keepNo, ...removeNos].flatMap((no) => (records.get(no)?.machines || []).flatMap((m) => m.cards)))];
  const only = onlyIds ? new Set(onlyIds.map(Number)) : null;
  const sites = entranceSites([keepNo, ...removeNos].map((n) => records.get(n)), devices);
  const targets = devices.filter((d) => (!only || only.has(d.id)) && ((isEntrance(d) && sites.has(siteOf(d))) || [keepNo, ...removeNos].some((n) => records.get(n)?.machines.some((m) => m.device_id === d.id))));
  const results = [];
  const queue = [...targets];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const dev = queue.shift();
      const wanted = !!keep.machines.find((m) => m.device_id === dev.id) || isEntrance(dev) || wantedRooms.has(dev.id);
      results.push(await mergeOneDevice(dev, { keepNo, keepName: keep.name, dupNos: removeNos, wanted, fingers, faceModel, cards, rec: records, acceptRescan: !!acceptRescan }));
    }
  }));
  // A machine recognised a carried-over finger as one the kept number already
  // has: drop the spare copy so it is not offered to other machines forever.
  const spare = [...new Set(results.flatMap((r) => r.sameSlots || []))];
  for (const slot of spare) if (fingers.size > 1) { await run('DELETE FROM dbo.WN_HIK_FpVault WHERE employee_no=? AND finger_no=?', [keepNo, slot]).catch(() => {}); fingers.delete(slot); }
  return { results };
}

// ---------------------------------------------------------------- merge: step 3
// Verify the duplicate is gone from every machine, THEN clean the database.
export async function mergeFinalize({ keepNo, removeNos }) {
  keepNo = String(keepNo); removeNos = [...new Set((removeNos || []).map(String))].filter((n) => n !== keepNo);
  if (!removeNos.length) throw new Error('nothing to merge');
  if (removeNos.includes(keepNo)) throw new Error('refusing: the kept record cannot be removed');
  const devices = await getAllDevices();
  const { records } = await collectRecords({ devices });
  const keep = records.get(keepNo);
  if (!keep) throw new Error(`#${keepNo} is not on any machine — refusing to clean the database.`);

  // live sweep: is any duplicate still on a machine?
  const remaining = []; const queued = []; const unverified = [];
  const queue = [...devices];
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length) {
      const dev = queue.shift();
      for (const n of removeNos) {
        try {
          if (await isapi.getPerson(dev, n)) remaining.push({ device_id: dev.id, device: dev.name, employeeNo: n });
        } catch (e) {
          const pend = await getRow("SELECT COUNT(*) AS n FROM dbo.WN_HIK_PendingOps WHERE device_id=? AND employee_no=? AND op='delete-user'", [dev.id, n]).catch(() => null);
          if (Number(pend?.n)) queued.push({ device_id: dev.id, device: dev.name, employeeNo: n });
          else if (records.get(n)?.machines.some((m) => m.device_id === dev.id)) remaining.push({ device_id: dev.id, device: dev.name, employeeNo: n, unreachable: true });
          else unverified.push(dev.name);
        }
      }
    }
  }));
  if (remaining.length) {
    logSync(null, null, 'merge-duplicate', false, { step: 'finalize', keep: keepNo, remove: removeNos, remaining });
    return { ok: false, remaining, queued, error: `The duplicate is still on ${remaining.length} machine(s): ${[...new Set(remaining.map((r) => r.device))].join(', ')}. Run the merge again.` };
  }

  const keepName = keep.name;
  const done = [];
  await withTransaction(async (q) => {
    for (const dup of removeNos) {
      // 1) fingerprint vault: the "prepare" step already stored every distinct finger under the kept
      //    number; copying again here would bring back other encodings of the same finger. Only when
      //    the kept number has nothing at all are the duplicate's templates carried over.
      const keepFp = await q('SELECT finger_no FROM dbo.WN_HIK_FpVault WHERE employee_no=?', [keepNo]);
      if (!keepFp.length) {
        const taken = new Set();
        for (const r of await q('SELECT finger_no, template FROM dbo.WN_HIK_FpVault WHERE employee_no=? ORDER BY updated_at DESC', [dup])) {
          const s = Number(r.finger_no) || 1; if (taken.has(s)) continue;
          taken.add(s);
          await q('INSERT INTO dbo.WN_HIK_FpVault (employee_no, name, finger_no, template) VALUES (?,?,?,?)', [keepNo, keepName, s, r.template]);
        }
      }
      await q('DELETE FROM dbo.WN_HIK_FpVault WHERE employee_no=?', [dup]);
      // 2) face vault
      const keepFace = await q('SELECT 1 AS x FROM dbo.WN_HIK_FaceVault WHERE employee_no=?', [keepNo]);
      if (!keepFace.length) {
        const f = await q('SELECT TOP 1 model_data FROM dbo.WN_HIK_FaceVault WHERE employee_no=? ORDER BY updated_at DESC', [dup]);
        if (f.length) await q('INSERT INTO dbo.WN_HIK_FaceVault (employee_no, name, model_data) VALUES (?,?,?)', [keepNo, keepName, f[0].model_data]);
      }
      await q('DELETE FROM dbo.WN_HIK_FaceVault WHERE employee_no=?', [dup]);
      // 3) members table: carry CNIC / tag to the kept row, then drop the duplicate's
      const dupU = await q('SELECT TOP 1 cnic, tag_id FROM dbo.WN_HIK_Users WHERE employee_no=? ORDER BY (CASE WHEN cnic IS NULL THEN 1 ELSE 0 END)', [dup]);
      const keepU = await q('SELECT 1 AS x FROM dbo.WN_HIK_Users WHERE employee_no=?', [keepNo]);
      if (keepU.length) await q('UPDATE dbo.WN_HIK_Users SET cnic=COALESCE(cnic,?), tag_id=COALESCE(tag_id,?) WHERE employee_no=?', [dupU[0]?.cnic ?? null, dupU[0]?.tag_id ?? null, keepNo]);
      else await q('INSERT INTO dbo.WN_HIK_Users (employee_no, name, machines, machine_count, cnic, tag_id) VALUES (?,?,?,?,?,?)', [keepNo, keepName, '[]', 0, dupU[0]?.cnic ?? null, dupU[0]?.tag_id ?? null]);
      await q('DELETE FROM dbo.WN_HIK_Users WHERE employee_no=?', [dup]);
      // 4) known users (activity log): merge into the kept row, drop the duplicate's
      const dupK = await q('SELECT TOP 1 cnic, first_seen, last_seen, last_device FROM dbo.WN_HIK_KnownUsers WHERE employee_no=?', [dup]);
      if (dupK.length) {
        const keepK = await q('SELECT 1 AS x FROM dbo.WN_HIK_KnownUsers WHERE employee_no=?', [keepNo]);
        if (keepK.length) {
          await q("UPDATE dbo.WN_HIK_KnownUsers SET cnic=COALESCE(NULLIF(cnic,''),?) WHERE employee_no=?", [dupK[0].cnic ?? null, keepNo]);
          if (dupK[0].first_seen) await q('UPDATE dbo.WN_HIK_KnownUsers SET first_seen=? WHERE employee_no=? AND (first_seen IS NULL OR first_seen > ?)', [dupK[0].first_seen, keepNo, dupK[0].first_seen]);
          if (dupK[0].last_seen) await q('UPDATE dbo.WN_HIK_KnownUsers SET last_seen=?, last_device=? WHERE employee_no=? AND (last_seen IS NULL OR last_seen < ?)', [dupK[0].last_seen, dupK[0].last_device ?? null, keepNo, dupK[0].last_seen]);
          await q('DELETE FROM dbo.WN_HIK_KnownUsers WHERE employee_no=?', [dup]);
        } else {
          await q('UPDATE dbo.WN_HIK_KnownUsers SET employee_no=?, name=? WHERE employee_no=?', [keepNo, keepName, dup]);
        }
      }
      // 5) card records held by the duplicate now belong to the kept record
      await q('UPDATE dbo.WN_HIK_Cards SET Employee_no=?, Employee_name=? WHERE Employee_no=?', [keepNo, keepName, dup]);
      // 6) queued operations that would re-create or re-enrol the duplicate (the delete-user ops stay)
      await q("DELETE FROM dbo.WN_HIK_PendingOps WHERE employee_no=? AND op<>'delete-user'", [dup]);
      // 7) booking-system link and archived door events follow the kept number
      await q('UPDATE dbo.WN_HIK_PersonMap SET MachineID=? WHERE MachineID=?', [keepNo, dup]).catch(() => {});
      await q('UPDATE dbo.WN_HIK_Events SET employee_no=?, name=? WHERE employee_no=?', [keepNo, keepName, dup]);
      done.push(dup);
    }
  });
  // machine snapshots: drop the duplicate so the dashboard stops listing it at once
  for (const dev of devices) {
    try {
      const snap = await getRow('SELECT Users_snapshot, Cards_snapshot FROM dbo.WN_HIK_DevCache WHERE Device_id=?', [dev.id]);
      if (snap?.Users_snapshot) {
        const users = JSON.parse(snap.Users_snapshot); const left = users.filter((u) => !removeNos.includes(String(u.employeeNo)));
        if (left.length !== users.length) await run('UPDATE dbo.WN_HIK_DevCache SET Users_snapshot=? WHERE Device_id=?', [JSON.stringify(left), dev.id]);
      }
      if (snap?.Cards_snapshot) {
        const cs = JSON.parse(snap.Cards_snapshot); const left = cs.filter((c) => !removeNos.includes(String(c.employeeNo)));
        if (left.length !== cs.length) await run('UPDATE dbo.WN_HIK_DevCache SET Cards_snapshot=? WHERE Device_id=?', [JSON.stringify(left), dev.id]);
      }
    } catch { /* snapshots refresh on their own */ }
  }
  invalidateRoster();
  logSync(null, null, 'merge-duplicate', true, { step: 'finalize', keep: keepNo, keepName, removed: done, queued: queued.length });
  return { ok: true, removed: done, queued, unverified: [...new Set(unverified)] };
}

// ---------------------------------------------------------------- messages
// Name of whoever holds an employee number, from the machine roster snapshots.
let _nameCache = { at: 0, map: new Map() };
export async function holderName(no) {
  if (Date.now() - _nameCache.at > 60000) {
    const map = new Map();
    try {
      for (const r of await getRows('SELECT Users_snapshot AS roster FROM dbo.WN_HIK_DevCache WITH (NOLOCK) WHERE Users_snapshot IS NOT NULL')) {
        let users; try { users = JSON.parse(r.roster); } catch { continue; }
        for (const u of users) if (u.name && !map.has(String(u.employeeNo))) map.set(String(u.employeeNo), String(u.name).trim());
      }
    } catch { /* names are best-effort */ }
    _nameCache = { at: Date.now(), map };
  }
  return _nameCache.map.get(String(no)) || null;
}

// "This fingerprint is already registered under ID #1054 (Waleed Arshad)."
// result = an isapi add* result that carries duplicateWith / duplicateKind.
export async function duplicateMessage(result) {
  const kind = result?.duplicateKind === 'face' ? 'face' : 'fingerprint';
  if (!result?.duplicateWith) return `This ${kind} is already registered under another ID.`;
  const nm = await holderName(result.duplicateWith);
  return `This ${kind} is already registered under ID #${result.duplicateWith}${nm ? ` (${nm})` : ''}.`;
}
