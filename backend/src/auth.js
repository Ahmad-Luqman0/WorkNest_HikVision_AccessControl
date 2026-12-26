// Dashboard authentication with roles.
//
// Accounts live in dbo.WN_HIK_DashboardUsers (WN_HIK_DashUser_* procs) with a
// role of 'admin' or 'user':
//   admin — full dashboard + manage login accounts
//   user  — dashboard for the machines of their assigned location only
//           (LocationId, see access.js); may only change their own password
//
// Sessions are stateless signed cookies (payload: username, role, expiry) so
// they work on a long-running server and on serverless (Vercel) alike. The
// HMAC secret is stored in WN_HIK_Settings.
//
// If ADMIN_USER / ADMIN_PASSWORD env vars are set they act as an emergency
// admin override (e.g. reset access from Vercel settings).
import crypto from 'node:crypto';
import { Router } from 'express';
import { sp, run, getRow, getRows, logAudit, initDb } from './db.js';
import { forgetAccountScope } from './access.js';

const COOKIE = 'wn_auth';
const SESSION_DAYS = 7;
const ROLES = ['admin', 'user'];

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || req.ip || '127.0.0.1');
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${h}`;
}
function verifyPassword(password, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const candidate = crypto.scryptSync(String(password), salt, 32).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(h));
  } catch {
    return false;
  }
}

async function getSetting(key) {
  const rows = await sp('WN_HIK_Settings_Get', { key });
  return rows[0]?.value ?? null;
}
async function setSetting(key, value) {
  await sp('WN_HIK_Settings_Set', { key, value });
}

let _secret = null;
let _secretPromise = null;
async function authSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (_secret) return _secret;
  if (_secretPromise) return _secretPromise;

  _secretPromise = (async () => {
    try {
      await initDb();
      const s = await getSetting('auth_secret');
      if (s) {
        _secret = s;
        return _secret;
      }
      const newSecret = crypto.randomBytes(32).toString('hex');
      try { await setSetting('auth_secret', newSecret); } catch {}
      _secret = newSecret;
      return _secret;
    } catch (e) {
      console.warn('[auth] DB unavailable in authSecret:', e.message);
      _secretPromise = null;
      return _secret || 'worknest_auth_fallback_stable_secret_2026';
    }
  })();

  return _secretPromise;
}

// Seed a default admin account when the table is empty.
async function ensureSeedCredentials() {
  const rows = await sp('WN_HIK_DashUser_Count');
  if (!Number(rows[0]?.n)) {
    await sp('WN_HIK_DashUser_Upsert', { username: 'admin', password_hash: hashPassword('admin123'), role: 'admin' });
  }
}

async function getDashUser(username) {
  const rows = await sp('WN_HIK_DashUser_Get', { username: String(username) });
  return rows[0] || null;
}

// Returns { username, role } on success, null on bad credentials.
async function checkCredentials(username, password) {
  if (process.env.ADMIN_USER && process.env.ADMIN_PASSWORD) {
    if (username === process.env.ADMIN_USER && String(password) === process.env.ADMIN_PASSWORD) {
      return { username, role: 'admin' };
    }
  }
  try {
    await ensureSeedCredentials();
  } catch (err) {
    console.warn('[auth] DB unavailable during ensureSeedCredentials:', err.message);
  }
  const user = await getDashUser(username);
  if (user && verifyPassword(password, user.password_hash)) {
    return { username: user.username, role: ROLES.includes(user.role) ? user.role : 'user' };
  }
  return null;
}

const b64u = (s) => Buffer.from(s).toString('base64url');
async function makeToken(user) {
  const payload = b64u(JSON.stringify({ u: user.username, r: user.role, exp: Date.now() + SESSION_DAYS * 86400000 }));
  const sig = crypto.createHmac('sha256', await authSecret()).update(payload).digest('hex');
  return `${payload}.${sig}`;
}
// Returns { username, role } for a valid unexpired token, else null.
async function tokenInfo(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expect = crypto.createHmac('sha256', await authSecret()).update(payload).digest('hex');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.u || Number(data.exp) < Date.now()) return null;
    return { username: String(data.u), role: ROLES.includes(data.r) ? data.r : 'user' };
  } catch {
    return null;
  }
}

function readCookies(req) {
  const raw = req.headers.cookie || '';
  const matches = [...raw.matchAll(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`, 'g'))];
  return matches.map((m) => decodeURIComponent(m[1]));
}
function setCookie(res, req, value, maxAgeSeconds) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie',
    `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`);
}

async function sessionOf(req) {
  try {
    const tokens = readCookies(req);
    if (!tokens.length) return null;
    for (const token of tokens) {
      const info = await tokenInfo(token);
      if (info) return info;
    }
    return null;
  } catch {
    return null;
  }
}

// Guard for the dashboard APIs (the external /api/ext API has its own key).
export async function requireAuth(req, res, next) {
  const auth = await sessionOf(req);
  if (auth) { req.auth = auth; return next(); }
  res.status(401).json({ error: 'authentication required' });
}

export const authRouter = Router();

authRouter.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  const userTrimmed = String(username || '').trim();
  const passStr = String(password || '');

  // 1. Input validation
  if (!userTrimmed || !passStr) {
    return res.status(400).json({ ok: false, error: 'Please enter both username and password.' });
  }

  try {
    await initDb();
    const user = await checkCredentials(userTrimmed, passStr);
    if (!user) {
      try { logAudit('guest', 'LOGIN_FAILED', userTrimmed, getClientIp(req), 'Invalid credentials'); } catch {}
      return res.status(401).json({ ok: false, error: 'Wrong username or password' });
    }
    if (user.status !== undefined && Number(user.status) === 0) {
      try { logAudit('guest', 'LOGIN_DISABLED', userTrimmed, getClientIp(req), 'Account disabled'); } catch {}
      return res.status(403).json({ ok: false, error: 'This account is disabled — contact an admin.' });
    }
    setCookie(res, req, await makeToken(user), SESSION_DAYS * 86400);
    try { logAudit(user.username, 'LOGIN_SUCCESS', user.username, getClientIp(req), `Logged in as ${user.role}`); } catch {}
    res.json({ ok: true, username: user.username, role: user.role });
  } catch (e) {
    console.error('[auth] login error:', e.message);
    const isConnErr = /Failed to connect|ETIMEOUT|ECONNREFUSED|ENOTFOUND|timeout|closed|119\.159\./i.test(e.message || '');
    const friendlyMsg = isConnErr
      ? 'Database service is currently unreachable. Please check your network or try again shortly.'
      : 'Sign-in service encountered an error. Please try again.';
    res.status(503).json({ ok: false, error: friendlyMsg });
  }
});

authRouter.post('/logout', async (req, res) => {
  const auth = await sessionOf(req);
  if (auth) logAudit(auth.username, 'LOGOUT', auth.username, getClientIp(req), 'Signed out');
  setCookie(res, req, '', 0);
  res.json({ ok: true });
});

authRouter.get('/me', async (req, res) => {
  const auth = await sessionOf(req);
  if (!auth) return res.json({ ok: false });
  let loc = null;
  if (auth.role !== 'admin') {
    loc = await getRow('SELECT l.Id AS id, l.Name AS name FROM dbo.WN_HIK_DashboardUsers u JOIN dbo.WN_Locations l ON l.Id = u.LocationId WHERE u.Username = ?', [auth.username]).catch(() => null);
  }
  res.json({ ok: true, username: auth.username, role: auth.role, location: loc || null });
});

// Change a password. Regular users may only change their OWN password (current
// password required). Admins may also RESET any other account's password
// without knowing its current one.
authRouter.post('/change-password', async (req, res) => {
  const auth = await sessionOf(req);
  if (!auth) return res.status(401).json({ error: 'authentication required' });
  const { current, next: nextPassword } = req.body || {};
  const username = String(req.body?.username || auth.username).trim();
  if (!nextPassword || String(nextPassword).length < 6) {
    return res.status(400).json({ ok: false, error: 'New password must be at least 6 characters' });
  }
  try {
    if (process.env.ADMIN_USER && process.env.ADMIN_PASSWORD && username === process.env.ADMIN_USER) {
      return res.status(400).json({ ok: false, error: 'Credentials are set via environment variables — change them there' });
    }
    if (auth.role !== 'admin' && username !== auth.username) {
      return res.status(403).json({ ok: false, error: 'Only admins can change other accounts' });
    }
    const user = await getDashUser(username);
    if (!user) return res.status(404).json({ ok: false, error: `No account "${username}"` });
    const isSelf = username === auth.username;
    if (isSelf && !verifyPassword(String(current || ''), user.password_hash)) {
      return res.status(401).json({ ok: false, error: 'Current password is wrong' });
    }
    const actor = await getDashUser(auth.username).catch(() => null);
    await sp('WN_HIK_DashUser_Upsert', { username, password_hash: hashPassword(String(nextPassword)), role: null,
      name: null, display_password: String(nextPassword), actor_id: actor?.id ?? null });
    logAudit(auth.username, 'CHANGE_PASSWORD', username, getClientIp(req), `Password updated for account ${username}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ---- Account management (admin only) ----
async function requireAdmin(req, res) {
  const auth = await sessionOf(req);
  if (!auth) { res.status(401).json({ error: 'authentication required' }); return null; }
  if (auth.role !== 'admin') { res.status(403).json({ error: 'admin role required' }); return null; }
  return auth;
}

// Validates a location id from a request; returns { id } or { error }.
async function parseLocation(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return { error: 'Pick the location this user works at' };
  const row = await getRow('SELECT Id FROM dbo.WN_Locations WHERE Id = ?', [id]);
  return row ? { id } : { error: 'That location does not exist' };
}

authRouter.get('/users', async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    const [users, assigned, locations] = await Promise.all([
      sp('WN_HIK_DashUser_List'),
      getRows('SELECT Id AS id, LocationId AS location_id FROM dbo.WN_HIK_DashboardUsers'),
      getRows('SELECT Id AS id, Name AS name FROM dbo.WN_Locations ORDER BY Id'),
    ]);
    const locOf = new Map(assigned.map((r) => [r.id, r.location_id]));
    const nameOf = new Map(locations.map((l) => [l.id, l.name]));
    res.json({ ok: true, locations, users: users.map((u) => ({ ...u, location_id: locOf.get(u.id) ?? null, location_name: nameOf.get(locOf.get(u.id)) || null })) });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

authRouter.post('/users', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  const username = String(req.body?.username || '').trim();
  const name = String(req.body?.name || '').trim() || null;
  const password = String(req.body?.password || '');
  const role = ROLES.includes(req.body?.role) ? req.body.role : 'user';
  if (!username) return res.status(400).json({ ok: false, error: 'Username required' });
  if (password.length < 6) return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters' });
  try {
    let locationId = null; // admins work at every location
    if (role !== 'admin') {
      const loc = await parseLocation(req.body?.location_id);
      if (loc.error) return res.status(400).json({ ok: false, error: loc.error });
      locationId = loc.id;
    }
    if (await getDashUser(username)) {
      return res.status(409).json({ ok: false, error: `User "${username}" already exists` });
    }
    const actor = await getDashUser(auth.username).catch(() => null);
    await sp('WN_HIK_DashUser_Upsert', { username, password_hash: hashPassword(password), role,
      name, display_password: password, actor_id: actor?.id ?? null });
    if (locationId) await run('UPDATE dbo.WN_HIK_DashboardUsers SET LocationId = ? WHERE Username = ?', [locationId, username]);
    forgetAccountScope(username);
    logAudit(auth.username, 'CREATE_DASH_USER', username, getClientIp(req), `Created dashboard account (${role}${locationId ? `, location ${locationId}` : ''})`);
    res.json({ ok: true, username, role });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Assign the location a non-admin account works at. Applies to sessions that
// are already signed in as well (access.js re-reads it within seconds).
authRouter.post('/users/:username/location', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  const username = String(req.params.username);
  try {
    const user = await getDashUser(username);
    if (!user) return res.status(404).json({ ok: false, error: `No account "${username}"` });
    if (user.role === 'admin') return res.status(400).json({ ok: false, error: 'Admin accounts work at every location' });
    const loc = await parseLocation(req.body?.location_id);
    if (loc.error) return res.status(400).json({ ok: false, error: loc.error });
    const actor = await getDashUser(auth.username).catch(() => null);
    await run('UPDATE dbo.WN_HIK_DashboardUsers SET LocationId = ?, Updated_by = COALESCE(?, Updated_by), Updated_at = SYSDATETIME() WHERE Username = ?', [loc.id, actor?.id ?? null, username]);
    forgetAccountScope(username);
    logAudit(auth.username, 'SET_DASH_USER_LOCATION', username, getClientIp(req), `Location set to ${loc.id}`);
    res.json({ ok: true, location_id: loc.id });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// Enable / disable an account (admin; never your own — no self-lockout).
authRouter.post('/users/:username/status', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  const username = String(req.params.username);
  const status = Number(req.body?.status) === 0 ? 0 : 1;
  if (username === auth.username && status === 0) {
    return res.status(400).json({ ok: false, error: 'You cannot disable the account you are signed in with' });
  }
  try {
    if (!(await getDashUser(username))) return res.status(404).json({ ok: false, error: `No account "${username}"` });
    const actor = await getDashUser(auth.username).catch(() => null);
    await sp('WN_HIK_DashUser_SetStatus', { username, status, actor_id: actor?.id ?? null });
    forgetAccountScope(username);
    logAudit(auth.username, status ? 'ENABLE_DASH_USER' : 'DISABLE_DASH_USER', username, getClientIp(req), `Account ${status ? 'enabled' : 'disabled'}`);
    res.json({ ok: true, status });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

authRouter.delete('/users/:username', async (req, res) => {
  const auth = await requireAdmin(req, res);
  if (!auth) return;
  const username = String(req.params.username);
  if (username === auth.username) {
    return res.status(400).json({ ok: false, error: 'You cannot delete the account you are signed in with' });
  }
  try {
    await sp('WN_HIK_DashUser_Delete', { username });
    forgetAccountScope(username);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

export default authRouter;
