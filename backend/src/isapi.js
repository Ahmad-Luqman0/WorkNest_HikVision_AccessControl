// Hikvision ISAPI wrapper for access-control terminals (DS-K1T320 / MinMoe family).
// All person/credential operations go through here. Devices enforce Valid Period
// natively, so time-limited access is reliable even if this server is offline.
import { digestRequest } from './digestClient.js';

function deviceBaseUrl(device, host = device.host) {
  const proto = device.use_https ? 'https' : 'http';
  const port = device.port || (device.use_https ? 443 : 80);
  return `${proto}://${host}:${port}`;
}

// ---- WAN failover ----------------------------------------------------------
// The site publishes every machine on two WAN links (device.host primary,
// device.host2 failover — same port). Requests try the last-known-good link
// first and fall over to the other on a NETWORK failure; a machine counts as
// unreachable only when every link has failed. The preference is remembered
// per machine for a few minutes so a dead primary doesn't cost a timeout on
// every single request.
const preferredWan = new Map(); // device.id -> { host, at }
const WAN_PREFER_TTL = 5 * 60000;
function candidateHosts(device) {
  const hosts = [device.host, device.host2].filter(Boolean);
  const pref = device.id != null ? preferredWan.get(device.id) : null;
  if (pref && Date.now() - pref.at < WAN_PREFER_TTL && hosts.includes(pref.host) && hosts[0] !== pref.host) {
    return [pref.host, ...hosts.filter((h) => h !== pref.host)];
  }
  return hosts;
}

// Hardware safety: limit concurrency to prevent saturating embedded Linux web servers on Hikvision units
const MAX_PER_DEVICE = 2;
const MAX_FLEET = 6;
const activePerDevice = new Map();
let activeFleet = 0;
const waitQueue = [];

function acquireSlot(host, priority = false) {
  const curDev = activePerDevice.get(host) || 0;
  if (curDev < MAX_PER_DEVICE && activeFleet < MAX_FLEET) {
    activePerDevice.set(host, curDev + 1);
    activeFleet++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (priority) {
      waitQueue.unshift({ host, resolve });
    } else {
      waitQueue.push({ host, resolve });
    }
  });
}

function releaseSlot(host) {
  const curDev = activePerDevice.get(host) || 1;
  activePerDevice.set(host, Math.max(0, curDev - 1));
  activeFleet = Math.max(0, activeFleet - 1);

  for (let i = 0; i < waitQueue.length; i++) {
    const item = waitQueue[i];
    const devCnt = activePerDevice.get(item.host) || 0;
    if (devCnt < MAX_PER_DEVICE && activeFleet < MAX_FLEET) {
      waitQueue.splice(i, 1);
      activePerDevice.set(item.host, devCnt + 1);
      activeFleet++;
      item.resolve();
      break;
    }
  }
}

async function req(device, method, path, { json, xml, headers, timeout, attempts = 2, priority = false } = {}) {
  let body;
  const h = { ...(headers || {}) };
  if (json !== undefined) {
    body = JSON.stringify(json);
    h['Content-Type'] = 'application/json';
  } else if (xml !== undefined) {
    // A function is evaluated AFTER the concurrency slot is acquired — so a
    // time-setting body carries the moment of SENDING, not of queueing.
    body = typeof xml === 'function' ? null : xml;
    h['Content-Type'] = 'application/xml';
  }

  // Deliberately keyed by host WITHOUT port: the whole fleet sits behind one
  // public IP, and keeping at most 2 connections to that IP is what the office
  // router tolerates. Keying per machine opened 6 parallel connections across
  // many ports at once — to the router that looks like a port scan, and it
  // responds by blackholing the source (which froze the cloud deployment).
  const host = device.host || 'default';
  await acquireSlot(host, priority);
  if (typeof xml === 'function') body = xml();

  try {
    let lastErr = null;
    const maxAttempts = Math.max(1, attempts || 2);
    const wans = candidateHosts(device);
    for (const wanHost of wans) {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const res = await digestRequest({
            baseUrl: deviceBaseUrl(device, wanHost),
            username: device.username,
            password: device.password,
            method,
            path,
            body,
            headers: h,
            timeout,
          });
          if (device.id != null) preferredWan.set(device.id, { host: wanHost, at: Date.now() });
          return res;
        } catch (err) {
          lastErr = err;
          const msg = String(err.message || err);
          const isTransient = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|timeout/i.test(msg);
          if (attempt < maxAttempts - 1 && isTransient) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          break; // give the next WAN a chance
        }
      }
    }
    const hostStr = device.name ? `${device.name} (${wans.join(' / ')})` : wans.join(' / ');
    throw new Error(`Device unreachable [${hostStr}]: ${lastErr.message || String(lastErr)}`);
  } finally {
    releaseSlot(host);
  }
}

// ---- Connectivity / device info -------------------------------------------

export async function getDeviceInfo(device, { timeout = 2500, attempts = 2, priority = false } = {}) {
  const res = await req(device, 'GET', '/ISAPI/System/deviceInfo?format=json', { timeout, attempts, priority });
  if (!res.ok) throw new Error(`deviceInfo failed (${res.status}): ${res.text.slice(0, 200)}`);
  // Many MinMoe units ignore ?format=json and return XML — parse either shape.
  const j = res.json();
  const info = j?.DeviceInfo || {};
  const xml = (tag) => (info[tag] !== undefined ? info[tag] : xmlTag(res.text, tag));
  return {
    deviceName: xml('deviceName'),
    model: xml('model'),
    serialNumber: xml('serialNumber'),
    firmwareVersion: xml('firmwareVersion'),
    macAddress: xml('macAddress'),
  };
}

// Map Hik ISAPI status codes to human-readable messages for the dashboard.
const HIK_MESSAGES = {
  employeeNoAlreadyExist: 'That employee number already exists on this machine.',
  employeeNoNotExist: 'That user does not exist on this machine.',
  userExceedLimit: 'This machine has reached its user capacity limit.',
  cardNoAlreadyExist: 'This card is already assigned to another user on this machine.',
  duplicateCardNo: 'This card is already registered on this machine.',
  cardNoExist: 'This card is already assigned on this machine.',
  cardNumOverLimit: 'This machine has reached its maximum card limit.',
  cardNumFull: 'This machine has reached its maximum card limit.',
  fingerPrintDataExist: 'This fingerprint is already enrolled on this machine.',
  duplicateFingerPrint: 'This fingerprint is already enrolled for another user.',
  fingerPrintNumOverLimit: 'This machine has reached its fingerprint capacity limit.',
  fingerPrintNumFull: 'This machine has reached its fingerprint capacity limit.',
  faceDataExist: 'A face is already enrolled for this user.',
  duplicateFace: 'This face is already enrolled for another user.',
  faceNumOverLimit: 'This machine has reached its face recognition capacity limit.',
  faceNumFull: 'This machine has reached its face recognition capacity limit.',
  noFaceDetected: 'No clear face was detected. Ensure proper lighting and face the camera directly.',
  faceQualityTooLow: 'Face image quality is too low. Please look directly into the camera.',
  deviceError: 'Nothing was presented at the reader, or the device reported an error. Please try again.',
  deviceBusy: 'The machine is busy with another operation. Please wait 15 seconds and try again.',
  timeOut: 'Operation timed out — no credential was presented at the reader in time.',
  methodNotAllowed: 'This operation is not supported by this machine firmware.',
  notSupport: 'This machine model does not support that operation.',
  badJsonContent: 'The machine rejected the request parameters.',
  badXmlContent: 'The machine rejected the request format.',
  invalidContent: 'The machine rejected the payload content.',
  notActivated: 'The terminal is not activated.',
  riskPassword: 'The terminal reports a weak or risky password.',
  permissionDenied: 'Terminal access denied (insufficient privileges).',
};

// Turn an interpret()/capture result into a friendly, machine-aware message.
export function describe(result) {
  if (!result) return 'Unknown device error';
  if (result.duplicateWith) {
    return `This ${result.duplicateKind === 'face' ? 'face' : 'fingerprint'} is already registered under ID #${result.duplicateWith}.`;
  }
  if (result.duplicateKind === 'face') return 'This face is already registered under another ID.';
  if (result.errorMsg) return result.errorMsg;
  if (result.error) return result.error;
  const sub = result.subStatusCode;
  if (sub && HIK_MESSAGES[sub]) return HIK_MESSAGES[sub];
  const st = String(result.statusString || '');
  if (/cardReaderRecvStatus.*5/i.test(st)) return 'Duplicate fingerprint — already enrolled for another user.';
  if (/cardReaderRecvStatus.*4/i.test(st)) return 'Fingerprint already exists for this member.';
  if (/cardReaderRecvStatus.*3/i.test(st)) return 'Terminal fingerprint capacity full.';
  if (/cardReaderRecvStatus.*2/i.test(st)) return 'Poor scan quality. Please press finger firmly on the sensor.';
  if (/cardReaderRecvStatus.*6/i.test(st)) return 'Failed to write fingerprint template to card reader.';
  if (st && st !== 'Invalid Operation' && !st.startsWith('cardReaderRecvStatus')) return st;
  return sub || (result.httpStatus ? `Device returned HTTP ${result.httpStatus}` : 'Device communication error');
}

// Extract the text of the first <tag>…</tag> from a (namespaced) XML string.
function xmlTag(text, tag) {
  if (!text) return undefined;
  const m = text.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'i'));
  return m ? m[1].trim() : undefined;
}

// Read the device's current time to detect clock drift before access is denied.
export async function getDeviceTime(device, { timeout = 2500 } = {}) {
  try {
    const res = await req(device, 'GET', '/ISAPI/System/time', { timeout });
    if (!res.ok) return null;
    const local = xmlTag(res.text, 'localTime');
    return local ? new Date(local) : null;
  } catch {
    return null;
  }
}

// Write the server's current time + timezone to the device. Prevents the
// "expired" false-positives caused by drifted terminal clocks.
// The fleet lives in Pakistan (UTC+5, no DST). The zone is PINNED instead of
// taken from the server's own clock: the hosted deployment runs in UTC, and
// using ITS wall time would set every machine five hours off. Override with
// DEVICE_TZ_OFFSET_MIN (minutes east of UTC) if the fleet ever moves.
const DEVICE_TZ_OFFSET_MIN = Number(process.env.DEVICE_TZ_OFFSET_MIN ?? 300);
export async function setDeviceTime(device) {
  const p = (n) => String(n).padStart(2, '0');
  const offMin = DEVICE_TZ_OFFSET_MIN;
  const abs = Math.abs(offMin);
  const oh = p(Math.floor(abs / 60));
  const om = p(abs % 60);
  const sign = offMin >= 0 ? '+' : '-';
  // Hikvision's timeZone string is inverted: CST-5:00:00 means UTC+5.
  const tz = `CST${offMin >= 0 ? '-' : '+'}${Math.floor(abs / 60)}:${om}:00`;
  // Built lazily so each machine receives the time of its own send moment —
  // one shared timestamp written across a queued fleet leaves each machine
  // behind by its queue wait (that was the -17s…-52s ladder on the fleet).
  const xml = () => {
    const t = new Date(Date.now() + offMin * 60000);
    const local = `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}${sign}${oh}:${om}`;
    return `<Time><timeMode>manual</timeMode><localTime>${local}</localTime><timeZone>${tz}</timeZone></Time>`;
  };
  const res = await req(device, 'PUT', '/ISAPI/System/time', { xml });
  return interpret(res, 'setDeviceTime');
}

// Prompt the terminal to capture a face with its own camera (it shows the face
// enrollment UI). Each round long-polls ~8s; returns the JPEG on success.
export async function captureFace(device, { rounds = 4, timeout = 20000 } = {}) {
  const xml =
    '<CaptureFaceDataCond version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
    '<captureInfrared>false</captureInfrared><dataType>binary</dataType></CaptureFaceDataCond>';
  for (let i = 0; i < rounds; i++) {
    const res = await digestRequest({
      baseUrl: deviceBaseUrl(device),
      username: device.username,
      password: device.password,
      method: 'POST',
      path: '/ISAPI/AccessControl/CaptureFaceData',
      body: xml,
      headers: { 'Content-Type': 'application/xml' },
      timeout,
    });
    // On success the body contains the raw JPEG (possibly inside multipart).
    const buf = res.body;
    const start = buf.indexOf(Buffer.from([0xff, 0xd8]));
    const end = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (start !== -1 && end > start) return { ok: true, jpeg: buf.subarray(start, end + 2) };
    const sub = xmlTag(res.text, 'subStatusCode');
    if (sub && !['deviceError', 'ok'].includes(sub)) return { ok: false, error: describe({ subStatusCode: sub }) };
    // captureProgress 0 → nobody presented a face this round; keep waiting.
  }
  return { ok: false, error: 'No face was captured — stand in front of the machine camera and try again.' };
}

export async function getCapabilities(device) {
  // Reports whether the unit supports face / fingerprint / card, and person counts.
  const res = await req(device, 'GET', '/ISAPI/AccessControl/capabilities?format=json');
  return res.ok ? res.json() : null;
}

// ---- Person (UserInfo) -----------------------------------------------------

/**
 * Create or update a person on the device.
 * validBegin/validEnd are ISO-ish local strings "YYYY-MM-DDTHH:mm:ss".
 */
export async function upsertPerson(device, person, mode = 'add') {
  const record = {
    UserInfo: {
      employeeNo: String(person.employeeNo),
      name: person.name,
      userType: 'normal',
      Valid: {
        // enabled:false blocks the person at the door while keeping their
        // profile, cards and fingerprints enrolled on the machine.
        enable: person.enabled === false ? false : true,
        beginTime: person.validBegin,
        endTime: person.validEnd,
        timeType: 'local',
      },
      // localUIRight = access level: true → admin (can enter the terminal menu),
      // false → normal user (door access only).
      localUIRight: !!person.admin,
      doorRight: person.doorRight || '1',
      RightPlan: person.rightPlan || [{ doorNo: 1, planTemplateNo: '1' }],
    },
  };
  // Add uses POST /Record; Modify uses PUT /Modify (POST → methodNotAllowed).
  const path =
    mode === 'add'
      ? '/ISAPI/AccessControl/UserInfo/Record?format=json'
      : '/ISAPI/AccessControl/UserInfo/Modify?format=json';
  const method = mode === 'add' ? 'POST' : 'PUT';
  const res = await req(device, method, path, { json: record });
  return interpret(res, `upsertPerson(${mode})`);
}

export async function deletePerson(device, employeeNo) {
  const body = {
    UserInfoDelCond: {
      EmployeeNoList: [{ employeeNo: String(employeeNo) }],
    },
  };
  const res = await req(device, 'PUT', '/ISAPI/AccessControl/UserInfo/Delete?format=json', {
    json: body,
  });
  return interpret(res, 'deletePerson');
}

export async function getPerson(device, employeeNo) {
  const body = {
    UserInfoSearchCond: {
      searchID: '1',
      searchResultPosition: 0,
      maxResults: 1,
      EmployeeNoList: [{ employeeNo: String(employeeNo) }],
    },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/UserInfo/Search?format=json', {
    json: body,
  });
  const j = res.json();
  return j?.UserInfoSearch?.UserInfo?.[0] || null;
}

// Page through the persons enrolled ON the device. Returns one page.
export async function searchPersons(device, position = 0, maxResults = 30, { timeout = 2500 } = {}) {
  const body = {
    UserInfoSearchCond: { searchID: 'hik-dash', searchResultPosition: position, maxResults },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/UserInfo/Search?format=json', {
    json: body,
    timeout,
  });
  if (!res.ok) throw new Error(`user search failed (${res.status}): ${res.text.slice(0, 160)}`);
  const s = (res.json() || {}).UserInfoSearch || {};
  return {
    total: Number(s.totalMatches || 0),
    status: s.responseStatusStrg,
    list: s.UserInfo || [],
  };
}

// Page through the terminal's own access-event log (entries, door events),
// oldest first. startTime ("2026-12-29T12:00:00+05:00") skips earlier events.
export async function searchEvents(device, position = 0, maxResults = 30, { timeout = 2500, startTime } = {}) {
  const body = {
    AcsEventCond: { searchID: 'hik-dash-ev', searchResultPosition: position, maxResults, major: 5, minor: 0, ...(startTime ? { startTime } : {}) },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', { json: body, timeout });
  if (!res.ok) throw new Error(`event search failed (${res.status}): ${res.text.slice(0, 160)}`);
  const s = (res.json() || {}).AcsEvent || {};
  return { total: Number(s.totalMatches || 0), list: s.InfoList || [] };
}

// ---- Remote door control ---------------------------------------------------

// cmd: open | close | alwaysOpen | alwaysClose. Door endpoints speak XML.
// The terminal serves one request at a time, so a busy device can time out a
// first attempt — retry once before reporting failure.
export async function remoteControlDoor(device, cmd = 'open', doorNo = 1) {
  const xml = `<RemoteControlDoor><cmd>${cmd}</cmd></RemoteControlDoor>`;
  const path = `/ISAPI/AccessControl/RemoteControl/door/${doorNo}`;
  try {
    const res = await req(device, 'PUT', path, { xml });
    return interpret(res, `remoteControlDoor(${cmd})`);
  } catch {
    const res = await req(device, 'PUT', path, { xml });
    return interpret(res, `remoteControlDoor(${cmd})`);
  }
}

// ---- Card ------------------------------------------------------------------

export async function addCard(device, employeeNo, cardNo) {
  const body = {
    CardInfo: {
      employeeNo: String(employeeNo),
      cardNo: String(cardNo),
      cardType: 'normalCard',
    },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/CardInfo/Record?format=json', {
    json: body,
  });
  return interpret(res, 'addCard');
}

// Read the card number(s) enrolled for one person on the device.
export async function readCards(device, employeeNo, { timeout = 2500 } = {}) {
  const body = {
    CardInfoSearchCond: {
      searchID: 'hik-dash',
      searchResultPosition: 0,
      maxResults: 30,
      EmployeeNoList: [{ employeeNo: String(employeeNo) }],
    },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/CardInfo/Search?format=json', {
    json: body,
    timeout,
  });
  const list = (res.json() || {}).CardInfoSearch?.CardInfo || [];
  return list.map((c) => String(c.cardNo));
}

// Read the fingerprint template(s) for one person (base64 fingerData).
export async function readFingerprints(device, employeeNo) {
  // NOTE: do NOT send cardReaderNo here — this firmware answers "NoFP" when it
  // is present, but returns the full template list when it's omitted.
  const body = {
    FingerPrintCond: { searchID: 'hik-dash', employeeNo: String(employeeNo) },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/FingerPrintUpload?format=json', {
    json: body,
  });
  const list = (res.json() || {}).FingerPrintInfo?.FingerPrintList || [];
  return list
    .filter((f) => f.fingerData)
    .map((f) => ({ fingerPrintID: f.fingerPrintID || 1, fingerData: f.fingerData }));
}

// Page through ALL cards enrolled on a device (cardNo + employeeNo pairs).
export async function readAllCards(device, position = 0, maxResults = 30, { timeout = 2500 } = {}) {
  const body = {
    CardInfoSearchCond: { searchID: 'hik-dash-cards', searchResultPosition: position, maxResults },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/CardInfo/Search?format=json', {
    json: body,
    timeout,
  });
  if (!res.ok) throw new Error(`card search failed (${res.status})`);
  const s = (res.json() || {}).CardInfoSearch || {};
  return { total: Number(s.totalMatches || 0), list: s.CardInfo || [] };
}

// Ask the terminal to read a card at its reader (long-poll ~10s per round), then
// return the card number. Rounds give the person time to present the card.
export async function captureCard(device, { rounds = 3, timeout = 15000 } = {}) {
  for (let i = 0; i < rounds; i++) {
    const res = await req(device, 'GET', '/ISAPI/AccessControl/CaptureCardInfo?format=json', { timeout });
    const j = res.json();
    const cardNo =
      j?.CardInfo?.cardNo || j?.CaptureCardInfo?.cardNo || j?.cardNo || xmlTag(res.text, 'cardNo');
    if (cardNo && String(cardNo).trim()) return { ok: true, cardNo: String(cardNo).trim() };
    // "deviceError" here just means no card was presented in that round — keep waiting.
    const sub = j?.subStatusCode || xmlTag(res.text, 'subStatusCode');
    if (sub && !['deviceError', 'ok'].includes(sub))
      return { ok: false, error: describe({ subStatusCode: sub, statusString: j?.statusString }) };
  }
  return { ok: false, error: 'No card was presented at the reader — tap the card and try again.' };
}

export async function deleteCard(device, cardNo) {
  const body = { CardInfoDelCond: { CardNoList: [{ cardNo: String(cardNo) }] } };
  const res = await req(device, 'PUT', '/ISAPI/AccessControl/CardInfo/Delete?format=json', {
    json: body,
  });
  return interpret(res, 'deleteCard');
}

// ---- Face ------------------------------------------------------------------

// Upload a face by binary image. faceLibType default is blackFD (access face lib).
export async function addFaceByUrl(device, employeeNo, imageUrl) {
  const body = {
    faceURL: imageUrl,
    faceLibType: 'blackFD',
    FDID: '1',
    FPID: String(employeeNo),
  };
  const res = await req(device, 'POST', '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json', {
    json: body,
  });
  return interpret(res, 'addFaceByUrl');
}

// Upload a face by raw JPEG buffer via multipart. Some firmware requires this form.
export async function addFaceByImage(device, employeeNo, jpegBuffer) {
  const boundary = '----HikBoundary' + Date.now();
  const meta = JSON.stringify({
    faceLibType: 'blackFD',
    FDID: '1',
    FPID: String(employeeNo),
  });
  const parts = [];
  parts.push(Buffer.from(`--${boundary}\r\n`));
  parts.push(
    Buffer.from(
      'Content-Disposition: form-data; name="FaceDataRecord";\r\n' +
        'Content-Type: application/json\r\n\r\n'
    )
  );
  parts.push(Buffer.from(meta + '\r\n'));
  parts.push(Buffer.from(`--${boundary}\r\n`));
  parts.push(
    Buffer.from(
      'Content-Disposition: form-data; name="FaceImage"; filename="face.jpg";\r\n' +
        'Content-Type: image/jpeg\r\n\r\n'
    )
  );
  parts.push(jpegBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  const res = await digestRequest({
    baseUrl: deviceBaseUrl(device),
    username: device.username,
    password: device.password,
    method: 'POST',
    path: '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json',
    body,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
  });
  return interpret(res, 'addFaceByImage');
}

// Read the enrolled face template(s) for one person from the device's face
// library. This firmware blocks downloading the face PICTURE, but exports the
// recognition template (modelData), which other machines accept for enrollment.
export async function readFaces(device, employeeNo) {
  const faces = [];
  let pos = 0;
  for (let i = 0; i < 20; i++) {
    const res = await req(device, 'POST', '/ISAPI/Intelligent/FDLib/FDSearch?format=json', {
      json: { searchResultPosition: pos, maxResults: 30, FDID: '1', faceLibType: 'blackFD' },
    });
    if (!res.ok) break;
    const j = res.json() || {};
    const list = j.MatchList || [];
    for (const m of list) {
      if (String(m.FPID) === String(employeeNo) && m.modelData) faces.push({ modelData: m.modelData });
    }
    pos += list.length;
    if (!list.length || pos >= Number(j.totalMatches || 0)) break;
  }
  return faces;
}

// Enroll a face on a device from a recognition template (no photo needed).
export async function addFaceByModel(device, employeeNo, modelData) {
  const res = await req(device, 'POST', '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json', {
    json: { faceLibType: 'blackFD', FDID: '1', FPID: String(employeeNo), modelData },
  });
  return interpret(res, 'addFaceByModel');
}

export async function deleteFace(device, employeeNo) {
  const body = { FPID: [{ value: String(employeeNo) }] };
  const res = await req(
    device,
    'PUT',
    '/ISAPI/Intelligent/FDLib/FDSearch/Delete?format=json&FDID=1&faceLibType=blackFD',
    { json: body }
  );
  return interpret(res, 'deleteFace');
}

// ---- Fingerprint -----------------------------------------------------------

// Push an already-captured fingerprint template (base64) to the device.
export async function addFingerprint(device, employeeNo, fingerData, fingerNo = 1) {
  const body = {
    FingerPrintCfg: {
      employeeNo: String(employeeNo),
      enableCardReader: [1],
      fingerPrintID: fingerNo,
      fingerType: 'normalFP',
      fingerData, // base64 template
    },
  };
  const res = await req(device, 'POST', '/ISAPI/AccessControl/FingerPrint/SetUp?format=json', {
    json: body,
  });
  // SetUp reports per-reader status, not the usual statusCode. cardReaderRecvStatus
  // === 1 means the template was accepted; anything else is a failure.
  const st = (res.json() || {}).FingerPrintStatus?.StatusList;
  if (Array.isArray(st)) {
    const okAll = st.length > 0 && st.every((s) => Number(s.cardReaderRecvStatus) === 1);
    const dup = st.find((s) => Number(s.cardReaderRecvStatus) === 5);
    return {
      ok: res.ok && okAll,
      op: 'addFingerprint',
      httpStatus: res.status,
      statusString: okAll ? 'OK' : `cardReaderRecvStatus ${st.map((s) => s.cardReaderRecvStatus).join(',')}`,
      duplicateWith: dup?.errorMsg ? String(dup.errorMsg) : null,
      duplicateKind: dup ? 'fingerprint' : undefined,
      errorMsg: dup ? `Duplicate fingerprint of employee #${dup.errorMsg}` : (st.map((s) => s.errorMsg).filter(Boolean).join(', ') || null),
      raw: res.json(),
    };
  }
  return interpret(res, 'addFingerprint');
}

// Ask a device to capture a fingerprint from its own sensor (enrollment helper).
// This prompts the person at the terminal to press their finger, so allow time.
// This endpoint speaks XML (JSON → badXmlContent), request and response.
export async function captureFingerprint(device, fingerNo = 1, timeout = 45000) {
  const xml = `<CaptureFingerPrintCond><fingerNo>${fingerNo}</fingerNo></CaptureFingerPrintCond>`;
  const res = await req(device, 'POST', '/ISAPI/AccessControl/CaptureFingerPrint', { xml, timeout });
  const fingerData = xmlTag(res.text, 'fingerData') || res.json()?.CaptureFingerPrint?.fingerData;
  const quality = xmlTag(res.text, 'fingerPrintQuality');
  if (fingerData) return { ok: true, fingerNo, fingerData, quality };
  return { ok: false, ...interpret(res, 'captureFingerprint') };
}

export async function deleteFingerprint(device, employeeNo) {
  const body = {
    FingerPrintDelete: {
      mode: 'byEmployeeNo',
      EmployeeNoDetail: [{ employeeNo: String(employeeNo) }],
    },
  };
  const res = await req(device, 'PUT', '/ISAPI/AccessControl/FingerPrintDelete?format=json', {
    json: body,
  });
  return interpret(res, 'deleteFingerprint');
}

// ---------------------------------------------------------------------------

function interpret(res, op) {
  const j = res.json();
  // Some endpoints (door control, and older firmware) answer in XML, not JSON.
  let statusCode = j?.statusCode;
  let statusString = j?.statusString;
  let subStatusCode = j?.subStatusCode;
  if (statusCode === undefined && res.text) {
    const sc = xmlTag(res.text, 'statusCode');
    if (sc !== undefined) statusCode = Number(sc);
    statusString = xmlTag(res.text, 'statusString') || statusString;
    subStatusCode = xmlTag(res.text, 'subStatusCode') || subStatusCode;
  }
  const ok = res.ok && (statusCode === undefined || statusCode === 1);
  const out = {
    ok,
    op,
    httpStatus: res.status,
    statusCode,
    statusString,
    subStatusCode,
    raw: j || res.text.slice(0, 300),
  };
  // A face already enrolled under ANOTHER employee number. 'AlreadyExistFace'
  // alone means the SAME user already has a face (that is success, handled by
  // callers); a duplicate-face code means a different person holds it. The
  // machine usually names the holder in errorMsg / the first employee-like field.
  if (/Face/.test(op) && !ok && /duplicate.?face|face.?duplicate|faceMatch|sameFace|faceRepeat/i.test(`${subStatusCode || ''} ${statusString || ''} ${j?.errorMsg || ''}`)) {
    const holder = String(j?.errorMsg ?? j?.duplicateFPID ?? j?.duplicatePID ?? '').match(/\d{1,10}/);
    out.duplicateKind = 'face';
    out.duplicateWith = holder ? holder[0] : null;
    out.ok = false;
  }
  return out;
}
