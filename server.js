'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { q, tx, migrate } = require('./lib/db');
const T = require('./lib/tournament');
const X = require('./lib/exports');

const PORT = process.env.PORT || 3000;
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const SESSION_DAYS = 14;

const DEFAULT_SETTINGS = {
  name: process.env.TOURNAMENT_NAME || 'Badminton Tournament',
  eyebrow: 'Annual company tournament',
  tagline: 'Three days of rallies, smashes and drop shots. Open to every team member and their families.',
  startDate: '', dateText: 'Dates to be announced', venue: 'Venue to be announced', regDeadline: '',
  fee: 'Entry fee per event: to be announced',
  about: 'Describe who can play, the spirit of the event and anything players should bring. Edit this from Admin → Settings.',
  rules: 'League: round robin inside each group\nKnockouts: top finishers from each group\nRally scoring, 2-point lead, capped\nNon-marking sports shoes required',
  schedule: 'Day 1 · League matches\nDay 2 · Knockouts\nDay 3 · Finals and prize ceremony',
  prizes: 'Winners · Trophy and medals\nRunners-up · Medals',
  contactName: 'Tournament committee', contactPhone: '', upiId: '',
  footerEmail: process.env.FOOTER_EMAIL || 'varadarajrv@gmail.com',
  payNote: 'Pay the entry fee by UPI, then upload the screenshot below.',
  qrId: '', gifId: '', regOpen: true,
  // Daily practice poll
  practiceEnabled: false, practiceFor: 'today', practiceCutoff: '20:00', practiceNote: 'Evening practice at the venue.', timeZone: 'Asia/Kolkata',
  feeBasis: 'player', // doubles: 'player' (each pays) or 'team' (one payment)
  fees: {}, // entry fee by event, e.g. { 'Men Singles': 300 }
  events: T.CATEGORIES,
  formats: {},
};

// ---------- helpers ----------
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const digits = (v) => String(v ?? '').replace(/[^\d+]/g, '').slice(0, 16);

function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.ip);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(req.ip, h); }
    if (++h.n > max) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
    next();
  };
}

function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

async function saveFile(file, isPrivate, db = { query: q }) {
  const mime = sniffImage(file && file.buffer);
  if (!mime) throw bad('Images must be JPG, PNG, GIF or WebP.');
  const id = crypto.randomUUID();
  await db.query('INSERT INTO files (id, mime, data, private) VALUES ($1,$2,$3,$4)', [id, mime, file.buffer, isPrivate]);
  return id;
}

async function getSettings() {
  const r = await q("SELECT value FROM settings WHERE key='tournament'");
  const s = { ...DEFAULT_SETTINGS, ...(r.rows[0] ? r.rows[0].value : {}) };
  s.events = T.normalizeEvents(s.events);
  return s;
}
async function saveSettings(s) {
  await q("INSERT INTO settings (key, value) VALUES ('tournament', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [s]);
}

// ---------- live updates (Server-Sent Events) ----------
// Each open page holds one stream. We also track which tab it is on, to show how many are watching.
const clients = new Map(); // res -> { cid, view }
let pending = null;
function broadcast() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    for (const res of clients.keys()) res.write(`event: state\ndata: ${Date.now()}\n\n`);
  }, 120);
}
setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 25000).unref();

// ---------- audience: watching now + page views ----------
const stats = { views: 0, visitors: 0 };
async function loadStats() {
  const r = await q('SELECT (SELECT COALESCE(sum(views),0) FROM page_views)::int AS views, (SELECT count(*) FROM visitors)::int AS visitors');
  Object.assign(stats, r.rows[0]);
}
function presence() {
  const tabs = new Set(), live = new Set();
  for (const c of clients.values()) { tabs.add(c.cid); if (c.view === 'live' || c.view === 'fixtures') live.add(c.cid); }
  return { online: tabs.size, live: live.size, views: stats.views, visitors: stats.visitors };
}
let presTimer = null;
function broadcastPresence() {
  if (presTimer) return;
  presTimer = setTimeout(() => {
    presTimer = null;
    const msg = `event: presence\ndata: ${JSON.stringify(presence())}\n\n`;
    for (const res of clients.keys()) res.write(msg);
  }, 1000);
}
const VIEW_NAMES = ['home', 'register', 'fixtures', 'live', 'practice', 'score', 'admin'];
const cleanId = (v) => (/^[a-z0-9]{8,40}$/.test(String(v || '')) ? String(v) : null);

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});
app.use(express.json({ limit: '200kb' }));

// CSRF guard: every state-changing API call must come from our own fetch() with this header.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('X-Requested-With') !== 'fetch') return res.status(403).json({ error: 'Request blocked.' });
  next();
});

// Session
function parseCookies(h) {
  const out = {};
  (h || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
app.use(ah(async (req, res, next) => {
  const sid = parseCookies(req.headers.cookie).sid;
  req.user = null;
  if (sid) {
    const r = await q('SELECT u.id, u.username, u.role, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash=$1 AND s.expires_at > now()', [sha256(sid)]);
    req.user = r.rows[0] || null;
  }
  next();
}));
const needRole = (role) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' });
  if (role === 'admin' && req.user.role !== 'admin') return res.status(403).json({ error: 'Only admins can do this.' });
  next();
};
function setSession(req, res, token) {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_DAYS * 864e5, path: '/' });
}
async function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await q(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '${SESSION_DAYS} days')`, [sha256(token), userId]);
  setSession(req, res, token);
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 2, fields: 30 } });
const uploadOne = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------- setup & auth ----------
app.get('/api/setup/status', ah(async (req, res) => {
  const r = await q('SELECT count(*)::int AS n FROM users');
  res.json({ needsSetup: r.rows[0].n === 0, tokenRequired: !!SETUP_TOKEN });
}));

app.post('/api/setup', limiter(10, 15 * 60e3), ah(async (req, res) => {
  const { username, password, setupToken, tournamentName } = req.body || {};
  if (SETUP_TOKEN && setupToken !== SETUP_TOKEN) throw new HttpError(403, 'The setup token is not correct.');
  const u = str(username, 40).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(u)) throw bad('Username: 3–40 letters, numbers, dots, dashes or underscores.');
  if (String(password || '').length < 10) throw bad('Use a password of at least 10 characters.');
  const hash = await bcrypt.hash(String(password), 12);
  const created = await tx(async (c) => {
    await c.query('LOCK TABLE users IN EXCLUSIVE MODE');
    const n = (await c.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    if (n > 0) return null;
    return (await c.query("INSERT INTO users (username, password_hash, role) VALUES ($1,$2,'admin') RETURNING id", [u, hash])).rows[0];
  });
  if (!created) throw new HttpError(409, 'Setup is already complete. Sign in instead.');
  const s = await getSettings();
  if (tournamentName) s.name = str(tournamentName, 80);
  await saveSettings(s);
  await createSession(req, res, created.id);
  broadcast();
  res.json({ ok: true });
}));

app.post('/api/auth/login', limiter(10, 15 * 60e3), ah(async (req, res) => {
  const u = str(req.body && req.body.username, 40).toLowerCase();
  const r = await q('SELECT id, password_hash FROM users WHERE username=$1', [u]);
  const ok = r.rows[0] && (await bcrypt.compare(String((req.body && req.body.password) || ''), r.rows[0].password_hash));
  if (!ok) throw new HttpError(401, 'Username or password is not correct.');
  await createSession(req, res, r.rows[0].id);
  res.json({ ok: true });
}));
app.post('/api/auth/logout', ah(async (req, res) => {
  const sid = parseCookies(req.headers.cookie).sid;
  if (sid) await q('DELETE FROM sessions WHERE token_hash=$1', [sha256(sid)]);
  res.clearCookie('sid', { path: '/' });
  res.json({ ok: true });
}));
app.get('/api/auth/me', (req, res) => res.json({ user: req.user }));
app.post('/api/auth/password', needRole('official'), ah(async (req, res) => {
  const { current, next } = req.body || {};
  const r = await q('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
  if (!(await bcrypt.compare(String(current || ''), r.rows[0].password_hash))) throw bad('Current password is not correct.');
  if (String(next || '').length < 10) throw bad('Use a new password of at least 10 characters.');
  await q('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(String(next), 12), req.user.id]);
  res.json({ ok: true });
}));

// ---------- public data ----------
async function loadAll() {
  const [settings, teams, matches, regs] = await Promise.all([
    getSettings(),
    q('SELECT id, event_key, names, reg_ids, grp FROM teams ORDER BY id'),
    q('SELECT id, event_key, stage, grp, round, round_name, slot, team_a, team_b, court, start_time, status, games, winner, server, points, best_of, cap, next_match_id, next_slot, seq, finished_at, updated_at, umpire_id, result_note FROM matches ORDER BY seq, id'),
    q("SELECT id, first_name, last_name, category, event, event_key, has_partner, partner_name, about, photo_id, status, team_id, created_at FROM registrations WHERE status <> 'rejected' ORDER BY id"),
  ]);
  return { settings, teams: teams.rows, matches: matches.rows, regs: regs.rows };
}

function computeStandings(teams, matches) {
  const out = {};
  for (const ek of T.EVENT_KEYS) {
    const evTeams = teams.filter((t) => t.event_key === ek && t.grp);
    const groups = [...new Set(evTeams.map((t) => t.grp))].sort();
    if (!groups.length) continue;
    out[ek] = {};
    for (const g of groups) {
      const ids = evTeams.filter((t) => t.grp === g).map((t) => t.id);
      const ms = matches.filter((m) => m.event_key === ek && m.stage === 'league' && m.grp === g);
      out[ek][g] = T.standings(ids, ms);
    }
  }
  return out;
}

function qualifierMap(settings, teams, matches) {
  const st = computeStandings(teams, matches), out = {};
  for (const ek of Object.keys(st)) out[ek] = T.selectQualifiers(st[ek], T.formatFor(settings, ek).knockout);
  return out;
}
app.get('/api/state', ah(async (req, res) => {
  const { settings, teams, matches, regs } = await loadAll();
  const formats = {};
  for (const ek of T.EVENT_KEYS) formats[ek] = T.formatFor(settings, ek);
  const { formats: _f, ...pub } = settings;
  res.set('Cache-Control', 'no-store');
  const officials = {};
  (await q("SELECT id, username, display_name FROM users WHERE role IN ('umpire','scorer')")).rows.forEach((u) => { officials[u.id] = u.display_name || u.username; });
  // Player registration details (names, photos, about, partners) are only for admins and scorers.
  // Everyone else gets counts per event for the home page.
  const canSeePlayers = !!(req.user && (req.user.role === 'admin' || req.user.role === 'scorer'));
  const regCounts = {};
  for (const r of regs) regCounts[r.event_key] = (regCounts[r.event_key] || 0) + 1;
  res.json({ settings: pub, formats, teams, matches, players: canSeePlayers ? regs : [], regCounts, regTotal: regs.length, canSeePlayers, standings: computeStandings(teams, matches), eventKeys: T.EVENT_KEYS, categories: T.CATEGORIES, categoryLabels: T.CATEGORY_LABELS, officials, presence: presence(), qualifiers: qualifierMap(settings, teams, matches), startLabels: T.START_LABELS });
}));

// ---------- daily practice poll ----------
// A separate list of people the admin adds by name and mobile (not tournament registrations).
// Everyone gets the same link (shared on WhatsApp) and identifies with their mobile number once;
// each person can also get a personal link that signs them in directly.
// They vote Yes / No for the day's practice until the cut-off time (default 8 PM, India time).
let VOTE_SECRET = process.env.VOTE_SECRET || null;
async function voteSecret() {
  if (VOTE_SECRET) return VOTE_SECRET;
  const r = await q("SELECT value FROM settings WHERE key='vote_secret'");
  if (r.rows[0]) VOTE_SECRET = r.rows[0].value.s;
  else {
    VOTE_SECRET = crypto.randomBytes(32).toString('hex');
    await q("INSERT INTO settings (key, value) VALUES ('vote_secret', $1) ON CONFLICT (key) DO NOTHING", [{ s: VOTE_SECRET }]);
    VOTE_SECRET = (await q("SELECT value FROM settings WHERE key='vote_secret'")).rows[0].value.s;
  }
  return VOTE_SECRET;
}
const last10 = (m) => String(m || '').replace(/\D/g, '').slice(-10);
function localNow(tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}
const addDays = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function pollWindow(s) {
  const tz = s.timeZone || 'Asia/Kolkata';
  const now = localNow(tz);
  const day = s.practiceFor === 'tomorrow' ? addDays(now.date, 1) : now.date;
  const open = !!s.practiceEnabled && now.time < s.practiceCutoff;
  return { day, today: now.date, now: now.time, cutoff: s.practiceCutoff, open, tz, enabled: !!s.practiceEnabled, for: s.practiceFor };
}
const memberKey = (id) => 'm' + id;
async function pollMembers(includeInactive) {
  return (await q(`SELECT id, name, mobile, active FROM poll_members ${includeInactive ? '' : 'WHERE active'} ORDER BY lower(name), id`)).rows;
}
const signVoter = async (key) => `${key}.${crypto.createHmac('sha256', await voteSecret()).update('voter:' + key).digest('hex').slice(0, 32)}`;
async function voterFromToken(token) {
  const t = String(token || '');
  const [key, sig] = t.split('.');
  if (!/^m\d+$/.test(key || '') || !sig) return null;
  const good = await signVoter(key);
  if (good.length !== t.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(t))) return null;
  const m = (await q('SELECT id, name, active FROM poll_members WHERE id=$1', [+key.slice(1)])).rows[0];
  return m && m.active ? { id: m.id, name: m.name, voter: key } : null;
}
const prettyMobile = (m) => (m.length === 10 ? `${m.slice(0, 5)} ${m.slice(5)}` : m);

app.get('/api/practice', ah(async (req, res) => {
  const s = await getSettings();
  const w = pollWindow(s);
  const members = await pollMembers(false);
  const votes = (await q('SELECT voter, name, vote FROM practice_votes WHERE day=$1 ORDER BY updated_at', [w.day])).rows;
  const activeKeys = new Set(members.map((m) => memberKey(m.id)));
  const live = votes.filter((v) => activeKeys.has(v.voter));
  let me = null;
  const v = await voterFromToken(req.get('X-Voter-Token'));
  if (v) { const mine = live.find((x) => x.voter === v.voter); me = { name: v.name, vote: mine ? mine.vote : null }; }
  res.set('Cache-Control', 'no-store');
  res.json({
    ...w, note: s.practiceNote, title: s.name, members: members.length,
    yes: live.filter((x) => x.vote === 'yes').map((x) => x.name), no: live.filter((x) => x.vote === 'no').map((x) => x.name),
    notVoted: Math.max(0, members.length - live.length), me,
  });
}));

app.post('/api/practice/identify', limiter(10, 15 * 60e3), ah(async (req, res) => {
  const mobile = last10(req.body && req.body.mobile);
  if (mobile.length !== 10) throw bad('Enter your 10-digit mobile number.');
  const m = (await q('SELECT id, name FROM poll_members WHERE mobile=$1 AND active', [mobile])).rows[0];
  if (!m) throw new HttpError(403, "This number isn't on the practice list. Ask the organiser to add you.");
  res.json({ token: await signVoter(memberKey(m.id)), name: m.name });
}));

app.post('/api/practice/vote', limiter(60, 60e3), ah(async (req, res) => {
  const s = await getSettings();
  const w = pollWindow(s);
  if (!w.enabled) throw bad('The practice poll is turned off.');
  if (!w.open) throw new HttpError(403, `Voting closed at ${w.cutoff}. You can vote again tomorrow.`);
  const v = await voterFromToken(req.body.token);
  if (!v) throw new HttpError(401, 'Enter your mobile number again, then vote.');
  const vote = req.body.vote === 'yes' ? 'yes' : req.body.vote === 'no' ? 'no' : null;
  if (!vote) throw bad('Choose Yes or No.');
  await q(`INSERT INTO practice_votes (day, voter, reg_id, name, vote) VALUES ($1,$2,NULL,$3,$4)
           ON CONFLICT (day, voter) DO UPDATE SET vote=EXCLUDED.vote, name=EXCLUDED.name, updated_at=now()`, [w.day, v.voter, v.name, vote]);
  broadcast();
  res.json({ ok: true, vote, day: w.day });
}));

// ---- admin: the voter list ----
app.get('/api/admin/poll-members', needRole('admin'), ah(async (req, res) => {
  const rows = await pollMembers(true);
  res.json(await Promise.all(rows.map(async (m) => ({ ...m, mobilePretty: prettyMobile(m.mobile), token: await signVoter(memberKey(m.id)) }))));
}));
// Add one ({name, mobile}) or many ({lines: "Name, mobile\n..."}). Existing numbers are updated, not duplicated.
app.post('/api/admin/poll-members', needRole('admin'), ah(async (req, res) => {
  const b = req.body || {};
  const input = typeof b.lines === 'string'
    ? b.lines.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      const mob = (l.match(/(\+?\d[\d\s-]{8,}\d)/) || [])[1] || '';
      return { name: l.replace(mob, '').replace(/[,;\t|-]+\s*$/, '').replace(/^\s*[,;\t|-]+/, '').trim(), mobile: mob, line: l };
    })
    : [{ name: b.name, mobile: b.mobile, line: `${b.name || ''} ${b.mobile || ''}` }];
  const added = [], skipped = [];
  for (const it of input.slice(0, 500)) {
    const name = str(it.name, 60), mobile = last10(it.mobile);
    if (!name || mobile.length !== 10) { skipped.push(it.line.slice(0, 80)); continue; }
    await q(`INSERT INTO poll_members (name, mobile) VALUES ($1,$2)
             ON CONFLICT (mobile) DO UPDATE SET name=EXCLUDED.name, active=true`, [name, mobile]);
    added.push(name);
  }
  if (!added.length) throw bad(skipped.length ? `Could not read: ${skipped.slice(0, 3).join(' | ')}. Use one person per line: Name, 10-digit mobile.` : 'Enter a name and a 10-digit mobile number.');
  broadcast();
  res.json({ ok: true, added: added.length, skipped });
}));
app.patch('/api/admin/poll-members/:id', needRole('admin'), ah(async (req, res) => {
  const b = req.body || {}, id = +req.params.id;
  if ('name' in b) { const n = str(b.name, 60); if (!n) throw bad('Enter a name.'); await q('UPDATE poll_members SET name=$1 WHERE id=$2', [n, id]); }
  if ('mobile' in b) {
    const m = last10(b.mobile); if (m.length !== 10) throw bad('Enter a 10-digit mobile number.');
    try { await q('UPDATE poll_members SET mobile=$1 WHERE id=$2', [m, id]); } catch (e) { if (e.code === '23505') throw bad('Someone else on the list has that number.'); throw e; }
  }
  if ('active' in b) await q('UPDATE poll_members SET active=$1 WHERE id=$2', [!!b.active, id]);
  broadcast();
  res.json({ ok: true });
}));
app.delete('/api/admin/poll-members/:id', needRole('admin'), ah(async (req, res) => {
  await q('DELETE FROM poll_members WHERE id=$1', [+req.params.id]);
  broadcast();
  res.json({ ok: true });
}));

// Admin: who is coming, who said no, who hasn't voted, plus recent days.
app.get('/api/admin/practice', needRole('admin'), ah(async (req, res) => {
  const s = await getSettings();
  const w = pollWindow(s);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || '')) ? req.query.day : w.day;
  const members = await pollMembers(false);
  const votes = (await q('SELECT voter, name, vote, updated_at FROM practice_votes WHERE day=$1', [day])).rows;
  const byVoter = new Map(votes.map((v) => [v.voter, v]));
  const history = (await q("SELECT to_char(day,'YYYY-MM-DD') AS day, count(*) FILTER (WHERE vote='yes')::int AS yes, count(*) FILTER (WHERE vote='no')::int AS no FROM practice_votes GROUP BY day ORDER BY day DESC LIMIT 30")).rows;
  res.json({
    ...w, viewDay: day, total: members.length,
    rows: members.map((m) => { const v = byVoter.get(memberKey(m.id)); return { name: m.name, mobile: prettyMobile(m.mobile), vote: v ? v.vote : null, at: v ? v.updated_at : null }; }),
    history,
  });
}));

// ---------- exports (Excel / PDF) ----------
async function exportData() {
  const { settings, teams, matches } = await loadAll();
  const formats = {};
  for (const ek of T.EVENT_KEYS) formats[ek] = T.formatFor(settings, ek);
  const officials = {};
  (await q("SELECT id, username, display_name FROM users WHERE role IN ('umpire','scorer','admin')")).rows.forEach((u) => { officials[u.id] = u.display_name || u.username; });
  return { settings, teams, matches, formats, officials, standings: computeStandings(teams, matches), qualifiers: qualifierMap(settings, teams, matches), categoryLabels: T.CATEGORY_LABELS };
}
const slug = (s) => String(s || 'tournament').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'tournament';
const today = () => new Date().toISOString().slice(0, 10);
function pickEvents(req, present) {
  const ev = req.query.event;
  if (ev && ev !== 'all') { if (!T.EVENT_KEYS.includes(ev)) throw bad('Unknown event.'); return [ev]; }
  return T.EVENT_KEYS.filter((k) => present.has(k));
}
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// All downloads are admin-only.
app.get('/api/admin/export/fixtures.:fmt(xlsx|pdf)', needRole('admin'), limiter(30, 60e3), ah(async (req, res) => {
  const d = await exportData();
  const events = pickEvents(req, new Set([...d.teams.map((t) => t.event_key), ...d.matches.map((m) => m.event_key)]));
  const name = `${slug(d.settings.name)}-fixtures-${req.query.event && req.query.event !== 'all' ? slug(req.query.event) : 'all'}-${today()}`;
  if (req.params.fmt === 'pdf') return X.fixturesPdf(res, d, events, name + '.pdf');
  const buf = await X.fixturesXlsx(d, events);
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': `attachment; filename="${name}.xlsx"` }).send(Buffer.from(buf));
}));

// Registrations contain phone numbers, so they are admin-only. ?contacts=0 gives a printable list without them.
app.get('/api/admin/export/registrations.:fmt(xlsx|pdf)', needRole('admin'), ah(async (req, res) => {
  const d = await exportData();
  let regs = (await q('SELECT * FROM registrations ORDER BY event_key, created_at')).rows;
  if (req.query.status && ['pending', 'approved', 'rejected'].includes(req.query.status)) regs = regs.filter((r) => r.status === req.query.status);
  const events = pickEvents(req, new Set(regs.map((r) => r.event_key)));
  regs = regs.filter((r) => events.includes(r.event_key));
  const name = `${slug(d.settings.name)}-registrations-${req.query.event && req.query.event !== 'all' ? slug(req.query.event) : 'all'}${req.query.status ? '-' + req.query.status : ''}-${today()}`;
  if (req.params.fmt === 'pdf') return X.registrationsPdf(res, d, regs, events, name + '.pdf', req.query.contacts !== '0');
  const buf = await X.registrationsXlsx(d, regs, events);
  res.set({ 'Content-Type': XLSX_TYPE, 'Content-Disposition': `attachment; filename="${name}.xlsx"`, 'Cache-Control': 'private, no-store' }).send(Buffer.from(buf));
}));

app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const cid = cleanId(req.query.cid) || crypto.randomBytes(8).toString('hex');
  const view = VIEW_NAMES.includes(req.query.view) ? req.query.view : 'home';
  clients.set(res, { cid, view });
  res.write(`event: presence\ndata: ${JSON.stringify(presence())}\n\n`);
  broadcastPresence();
  req.on('close', () => { clients.delete(res); broadcastPresence(); });
});

// The page tells us when the viewer switches tab, so "watching live" stays accurate.
app.post('/api/presence', limiter(240, 60e3), (req, res) => {
  const cid = cleanId(req.body && req.body.cid), view = req.body && req.body.view;
  if (cid && VIEW_NAMES.includes(view)) {
    for (const c of clients.values()) if (c.cid === cid) c.view = view;
    broadcastPresence();
  }
  res.json({ ok: true });
});

// One page view per page load; a random browser id (no personal data) counts unique visitors.
app.post('/api/hit', limiter(60, 60e3), ah(async (req, res) => {
  const vid = cleanId(req.body && req.body.vid);
  await q("INSERT INTO page_views (day, views) VALUES (CURRENT_DATE, 1) ON CONFLICT (day) DO UPDATE SET views = page_views.views + 1");
  stats.views++;
  if (vid) {
    const r = await q('INSERT INTO visitors (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET last_seen = now() RETURNING (xmax = 0) AS inserted', [vid]);
    if (r.rows[0] && r.rows[0].inserted) stats.visitors++;
  }
  broadcastPresence();
  res.json(presence());
}));

app.get('/api/files/:id', ah(async (req, res) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(404).end();
  const r = await q('SELECT mime, data, private, EXISTS (SELECT 1 FROM registrations WHERE photo_id = files.id) AS is_photo FROM files WHERE id=$1', [req.params.id]);
  const f = r.rows[0];
  if (!f) return res.status(404).end();
  const role = req.user && req.user.role;
  // Payment screenshots: admins only. Player photos: admins and scorers. Everything else (GIF, QR code) is public.
  if (f.private && role !== 'admin') return res.status(403).end();
  if (f.is_photo && role !== 'admin' && role !== 'scorer') return res.status(403).end();
  const restricted = f.private || f.is_photo;
  res.set({ 'Content-Type': f.mime, 'Cache-Control': restricted ? 'private, no-store' : 'public, max-age=31536000, immutable', 'Content-Disposition': 'inline' });
  res.send(f.data);
}));

// ---------- registration ----------
app.post('/api/register', limiter(20, 60 * 60e3), upload.fields([{ name: 'photo', maxCount: 1 }, { name: 'payment', maxCount: 1 }]), ah(async (req, res) => {
  const s = await getSettings();
  if (!s.regOpen) throw bad('Registrations are closed.');
  if (s.regDeadline && new Date(`${s.regDeadline}T23:59:59`) < new Date()) throw bad('The registration deadline has passed.');
  const b = req.body || {};
  const category = str(b.category, 20), event = str(b.event, 20);
  if (!T.eventAllowed(category, event) || !(s.events[category] || []).includes(event)) throw bad('Pick a category and an event that are open for registration.');
  const first = str(b.firstName, 60), last = str(b.lastName, 60);
  if (!first || !last) throw bad('Enter your first and last name.');
  const mobile = digits(b.mobile);
  if (mobile.replace(/\D/g, '').length < 10) throw bad('Enter a mobile number with at least 10 digits.');
  const doubles = event !== 'Singles';
  const hasPartner = doubles && b.hasPartner === 'yes';
  if (doubles && !['yes', 'no'].includes(b.hasPartner)) throw bad('Tell us whether you have a partner.');
  const partnerName = hasPartner ? str(b.partnerName, 120) : '';
  const partnerMobile = hasPartner ? digits(b.partnerMobile) : '';
  if (hasPartner && (!partnerName || partnerMobile.replace(/\D/g, '').length < 10)) throw bad("Enter your partner's name and a 10-digit mobile number.");
  const photo = req.files && req.files.photo && req.files.photo[0];
  const pay = req.files && req.files.payment && req.files.payment[0];
  if (!photo) throw bad('Add your photo.');
  if (!pay) throw bad('Add the payment screenshot.');
  const row = await tx(async (c) => {
    const photoId = await saveFile(photo, false, c);
    const payId = await saveFile(pay, true, c);
    return (await c.query(
      `INSERT INTO registrations (first_name,last_name,mobile,category,event,event_key,has_partner,partner_name,partner_mobile,about,photo_id,payment_id,amount_due)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [first, last, mobile, category, event, T.eventKey(category, event), hasPartner, partnerName, partnerMobile, str(b.about, 500), photoId, payId,
        Number.isFinite((s.fees || {})[T.eventKey(category, event)]) ? s.fees[T.eventKey(category, event)] : null],
    )).rows[0];
  });
  broadcast();
  res.json({ ok: true, id: row.id, eventKey: T.eventKey(category, event), amountDue: (s.fees || {})[T.eventKey(category, event)] ?? null });
}));

// ---------- admin: settings, files, users ----------
const admin = express.Router();
admin.use(needRole('admin'));

const TEXT_FIELDS = ['name', 'eyebrow', 'tagline', 'startDate', 'dateText', 'venue', 'regDeadline', 'fee', 'about', 'rules', 'schedule', 'prizes', 'contactName', 'contactPhone', 'footerEmail', 'upiId', 'payNote', 'qrId', 'gifId'];
admin.put('/settings', ah(async (req, res) => {
  const s = await getSettings();
  const b = req.body || {};
  for (const k of TEXT_FIELDS) if (k in b) s[k] = str(b[k], 4000);
  if ('regOpen' in b) s.regOpen = !!b.regOpen;
  if ('feeBasis' in b) s.feeBasis = b.feeBasis === 'team' ? 'team' : 'player';
  if ('practiceEnabled' in b) s.practiceEnabled = !!b.practiceEnabled;
  if ('practiceFor' in b) s.practiceFor = b.practiceFor === 'tomorrow' ? 'tomorrow' : 'today';
  if ('practiceCutoff' in b) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.practiceCutoff))) throw bad('Voting closes at must be a time like 20:00.');
    s.practiceCutoff = b.practiceCutoff;
  }
  if ('practiceNote' in b) s.practiceNote = str(b.practiceNote, 300);
  if (b.fees && typeof b.fees === 'object') {
    const fees = {};
    for (const ek of T.EVENT_KEYS) {
      const v = b.fees[ek];
      if (v === '' || v === null || v === undefined) continue;
      const n = Math.round(Number(v));
      if (!Number.isFinite(n) || n < 0 || n > 100000) throw bad(`Fee for ${ek} must be a whole amount between 0 and 100000.`);
      fees[ek] = n;
    }
    s.fees = fees;
  }
  if (b.events && typeof b.events === 'object') {
    const ev = {};
    for (const [cat, list] of Object.entries(T.CATEGORIES)) ev[cat] = list.filter((e) => (b.events[cat] || []).includes(e));
    s.events = ev;
  }
  if (s.regOpen && !Object.values(s.events || {}).some((l) => l.length)) throw bad('Tick at least one event under "Events open for registration", or turn off Registrations open.');
  await saveSettings(s);
  broadcast();
  res.json({ ok: true });
}));

admin.put('/formats/:ek', ah(async (req, res) => {
  const ek = req.params.ek;
  if (!T.EVENT_KEYS.includes(ek)) throw bad('Unknown event.');
  const s = await getSettings();
  const targets = req.body.applyToAll ? T.EVENT_KEYS : [ek];
  const f = T.normalizeFormat(req.body.format);
  s.formats = { ...(s.formats || {}) };
  for (const k of targets) s.formats[k] = f;
  await saveSettings(s);
  // Matches that have not started pick up the new scoring format.
  for (const k of targets) {
    await q("UPDATE matches SET points=$1, best_of=$2, cap=$3 WHERE event_key=$4 AND stage='league' AND status='scheduled'", [f.league.points, f.league.bestOf, f.league.cap, k]);
    await q("UPDATE matches SET points=$1, best_of=$2, cap=$3 WHERE event_key=$4 AND stage='knockout' AND status='scheduled'", [f.knockout.points, f.knockout.bestOf, f.knockout.cap, k]);
  }
  broadcast();
  res.json({ ok: true, format: f });
}));

// ---------- admin: new tournament (wipe data) and test players ----------
// Deletes every registration, team, match and player upload. Logins are kept.
admin.post('/reset', limiter(5, 15 * 60e3), ah(async (req, res) => {
  const b = req.body || {};
  if (b.confirm !== 'DELETE') throw bad('Type DELETE to confirm.');
  const me = (await q('SELECT password_hash FROM users WHERE id=$1', [req.user.id])).rows[0];
  if (!me || !(await bcrypt.compare(String(b.password || ''), me.password_hash))) throw new HttpError(403, 'Your password is not correct.');
  const old = await getSettings();
  const keepSettings = !!b.keepSettings;
  const next = keepSettings ? { ...old } : { ...DEFAULT_SETTINGS, events: T.normalizeEvents(DEFAULT_SETTINGS.events) };
  if (b.newName) next.name = str(b.newName, 80);
  const keepFiles = keepSettings ? [old.gifId, old.qrId].filter(Boolean) : [];
  const counts = await tx(async (c) => {
    const n = (await c.query("SELECT (SELECT count(*) FROM registrations)::int AS regs, (SELECT count(*) FROM teams)::int AS teams, (SELECT count(*) FROM matches)::int AS matches")).rows[0];
    await c.query('TRUNCATE matches, registrations, teams RESTART IDENTITY CASCADE');
    if (b.resetViews !== false) await c.query('TRUNCATE page_views, visitors');
    await c.query('TRUNCATE practice_votes');
    await c.query('DELETE FROM files WHERE NOT (id::text = ANY($1::text[]))', [keepFiles]);
    await c.query("INSERT INTO settings (key, value) VALUES ('tournament', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [next]);
    return n;
  });
  await loadStats(); broadcastPresence();
  console.log(`Tournament reset by ${req.user.username}: removed ${counts.regs} registrations, ${counts.teams} teams, ${counts.matches} matches.`);
  broadcast();
  res.json({ ok: true, removed: counts });
}));

// Adds confirmed test entries to an event so groups, league and knockouts can be tried without real sign-ups.
const TEST_FIRST = ['Arjun', 'Priya', 'Rahul', 'Sneha', 'Karthik', 'Divya', 'Vikram', 'Ananya', 'Rohan', 'Meera', 'Aditya', 'Kavya', 'Nikhil', 'Ishita', 'Suresh', 'Pooja', 'Manoj', 'Lakshmi', 'Ravi', 'Neha'];
admin.post('/test-players', ah(async (req, res) => {
  const ek = req.body.eventKey;
  if (!T.EVENT_KEYS.includes(ek)) throw bad('Unknown event.');
  const count = Math.max(2, Math.min(32, parseInt(req.body.count, 10) || 8));
  const existing = (await q('SELECT count(*)::int AS n FROM teams WHERE event_key=$1', [ek])).rows[0].n;
  const pair = /Doubles/.test(ek);
  await tx(async (c) => {
    for (let i = 0; i < count; i++) {
      const k = existing + i;
      const nm = (j) => `Test ${TEST_FIRST[(k * 2 + j) % TEST_FIRST.length]} ${k + 1}${pair ? String.fromCharCode(65 + j) : ''}`;
      await c.query('INSERT INTO teams (event_key, names) VALUES ($1,$2)', [ek, JSON.stringify(pair ? [nm(0), nm(1)] : [nm(0)])]);
    }
  });
  broadcast();
  res.json({ ok: true, added: count });
}));

admin.post('/files', uploadOne.single('file'), ah(async (req, res) => {
  if (!req.file) throw bad('Choose a file.');
  res.json({ id: await saveFile(req.file, false) });
}));

admin.get('/users', ah(async (req, res) => {
  res.json((await q('SELECT id, username, display_name, role, created_at FROM users ORDER BY id')).rows);
}));
const ROLES = ['admin', 'scorer', 'umpire'];
admin.post('/users', ah(async (req, res) => {
  const u = str(req.body.username, 40).toLowerCase();
  const role = ROLES.includes(req.body.role) ? req.body.role : 'umpire';
  const displayName = str(req.body.displayName, 60);
  if (!/^[a-z0-9._-]{3,40}$/.test(u)) throw bad('Username: 3–40 letters, numbers, dots, dashes or underscores.');
  if (String(req.body.password || '').length < 10) throw bad('Use a password of at least 10 characters.');
  try {
    await q('INSERT INTO users (username, password_hash, role, display_name) VALUES ($1,$2,$3,$4)', [u, await bcrypt.hash(String(req.body.password), 12), role, displayName]);
  } catch (e) {
    if (e.code === '23505') throw bad('That username is taken.');
    throw e;
  }
  res.json({ ok: true });
}));
admin.patch('/users/:id', ah(async (req, res) => {
  const id = +req.params.id, b = req.body || {};
  if ('role' in b) {
    if (!ROLES.includes(b.role)) throw bad('Unknown role.');
    if (id === req.user.id && b.role !== 'admin') throw bad('You cannot remove your own admin access.');
    await q('UPDATE users SET role=$1 WHERE id=$2', [b.role, id]);
  }
  if ('displayName' in b) await q('UPDATE users SET display_name=$1 WHERE id=$2', [str(b.displayName, 60), id]);
  if (b.password) {
    if (String(b.password).length < 10) throw bad('Use a password of at least 10 characters.');
    await q('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(String(b.password), 12), id]);
    await q('DELETE FROM sessions WHERE user_id=$1', [id]);
  }
  broadcast();
  res.json({ ok: true });
}));
admin.delete('/users/:id', ah(async (req, res) => {
  const id = +req.params.id;
  if (id === req.user.id) throw bad('You cannot remove your own account.');
  await q('DELETE FROM users WHERE id=$1', [id]);
  res.json({ ok: true });
}));

// ---------- admin: registrations & teams ----------
admin.get('/registrations', ah(async (req, res) => {
  res.json((await q('SELECT * FROM registrations ORDER BY id DESC')).rows);
}));

admin.post('/registrations/:id/approve', ah(async (req, res) => {
  await tx(async (c) => {
    const r = (await c.query('SELECT * FROM registrations WHERE id=$1 FOR UPDATE', [+req.params.id])).rows[0];
    if (!r) throw new HttpError(404, 'Registration not found.');
    let teamId = r.team_id;
    if (!teamId && (r.event === 'Singles' || r.has_partner)) {
      const names = r.event === 'Singles' ? [`${r.first_name} ${r.last_name}`] : [`${r.first_name} ${r.last_name}`, r.partner_name];
      teamId = (await c.query('INSERT INTO teams (event_key, names, reg_ids) VALUES ($1,$2,$3) RETURNING id', [r.event_key, JSON.stringify(names), JSON.stringify([r.id])])).rows[0].id;
    }
    await c.query("UPDATE registrations SET status='approved', team_id=$1 WHERE id=$2", [teamId, r.id]);
  });
  broadcast();
  res.json({ ok: true });
}));

// Edit a registration (fix a typo, a wrong number, the wrong event, the partner, the fee due).
// Team names follow the edit, and moving to another event moves the player's team if it has no results yet.
async function syncTeamNames(c, teamId) {
  const t = (await c.query('SELECT id, reg_ids FROM teams WHERE id=$1', [teamId])).rows[0];
  if (!t || !(t.reg_ids || []).length) return;
  const regs = (await c.query('SELECT id, first_name, last_name, event, has_partner, partner_name FROM registrations WHERE id = ANY($1)', [t.reg_ids])).rows;
  const byId = new Map(regs.map((r) => [r.id, r]));
  const names = t.reg_ids.map((id) => byId.get(id)).filter(Boolean).map((r) => `${r.first_name} ${r.last_name}`.trim());
  const only = t.reg_ids.length === 1 && byId.get(t.reg_ids[0]);
  if (only && only.event !== 'Singles' && only.has_partner && only.partner_name) names.push(only.partner_name);
  await c.query('UPDATE teams SET names=$1 WHERE id=$2', [JSON.stringify(names), t.id]);
}
admin.patch('/registrations/:id', ah(async (req, res) => {
  const b = req.body || {};
  const s = await getSettings();
  await tx(async (c) => {
    const r = (await c.query('SELECT * FROM registrations WHERE id=$1 FOR UPDATE', [+req.params.id])).rows[0];
    if (!r) throw new HttpError(404, 'Registration not found.');
    const n = { ...r };
    if ('firstName' in b) n.first_name = str(b.firstName, 60);
    if ('lastName' in b) n.last_name = str(b.lastName, 60);
    if (!n.first_name || !n.last_name) throw bad('Enter a first and last name.');
    if ('mobile' in b) { n.mobile = digits(b.mobile); if (n.mobile.replace(/\D/g, '').length < 10) throw bad('Enter a mobile number with at least 10 digits.'); }
    if ('category' in b) n.category = str(b.category, 20);
    if ('event' in b) n.event = str(b.event, 20);
    if (!T.eventAllowed(n.category, n.event)) throw bad(`${T.CATEGORY_LABELS[n.category] || n.category} cannot enter ${n.event}.`);
    n.event_key = T.eventKey(n.category, n.event);
    if ('hasPartner' in b) n.has_partner = n.event !== 'Singles' && !!b.hasPartner;
    if (n.event === 'Singles') n.has_partner = false;
    if ('partnerName' in b) n.partner_name = str(b.partnerName, 120);
    if ('partnerMobile' in b) n.partner_mobile = digits(b.partnerMobile);
    if (!n.has_partner) { n.partner_name = ''; n.partner_mobile = ''; }
    if (n.has_partner && !n.partner_name) throw bad("Enter the partner's name, or untick 'Has a partner'.");
    if ('about' in b) n.about = str(b.about, 500);
    if ('amountDue' in b) {
      if (b.amountDue === '' || b.amountDue === null) n.amount_due = null;
      else { const a = Math.round(Number(b.amountDue)); if (!Number.isFinite(a) || a < 0 || a > 100000) throw bad('Fee due must be a whole amount between 0 and 100000.'); n.amount_due = a; }
    }

    // Moving to another event
    if (n.event_key !== r.event_key && r.team_id) {
      const t = (await c.query('SELECT reg_ids FROM teams WHERE id=$1', [r.team_id])).rows[0];
      const played = (await c.query("SELECT count(*)::int AS n FROM matches WHERE (team_a=$1 OR team_b=$1) AND status <> 'scheduled'", [r.team_id])).rows[0].n;
      if (played) throw new HttpError(409, 'This player already has match results in ' + r.event_key + '. Correct or reset those matches first, or remove the team in Event setup.');
      if (t && t.reg_ids.length > 1) throw new HttpError(409, 'This player is paired with someone else in ' + r.event_key + '. Remove that team in Event setup first, then move the player.');
      await c.query("DELETE FROM matches WHERE (team_a=$1 OR team_b=$1) AND status='scheduled' AND stage='league'", [r.team_id]);
      await c.query("UPDATE matches SET team_a = CASE WHEN team_a=$1 THEN NULL ELSE team_a END, team_b = CASE WHEN team_b=$1 THEN NULL ELSE team_b END WHERE team_a=$1 OR team_b=$1", [r.team_id]);
      await c.query("UPDATE teams SET event_key=$1, grp='' WHERE id=$2", [n.event_key, r.team_id]);
    }
    if (n.event_key !== r.event_key && b.recalcFee) n.amount_due = Number.isFinite((s.fees || {})[n.event_key]) ? s.fees[n.event_key] : null;

    await c.query(
      `UPDATE registrations SET first_name=$1, last_name=$2, mobile=$3, category=$4, event=$5, event_key=$6, has_partner=$7, partner_name=$8, partner_mobile=$9, about=$10, amount_due=$11 WHERE id=$12`,
      [n.first_name, n.last_name, n.mobile, n.category, n.event, n.event_key, n.has_partner, n.partner_name, n.partner_mobile, n.about, n.amount_due, r.id],
    );
    // A confirmed singles player, or a doubles player who now names a partner, gets an entry if they had none.
    if (r.status === 'approved' && !r.team_id && (n.event === 'Singles' || n.has_partner)) {
      const t = (await c.query('INSERT INTO teams (event_key, names, reg_ids) VALUES ($1,$2,$3) RETURNING id', [n.event_key, '[]', JSON.stringify([r.id])])).rows[0];
      await c.query('UPDATE registrations SET team_id=$1 WHERE id=$2', [t.id, r.id]);
      await syncTeamNames(c, t.id);
    } else if (r.team_id) await syncTeamNames(c, r.team_id);
  });
  broadcast();
  res.json({ ok: true });
}));

// Replace the player's photo or payment screenshot.
admin.post('/registrations/:id/file', uploadOne.single('file'), ah(async (req, res) => {
  const kind = req.query.kind === 'payment' ? 'payment' : 'photo';
  if (!req.file) throw bad('Choose an image.');
  const r = (await q('SELECT id, photo_id, payment_id FROM registrations WHERE id=$1', [+req.params.id])).rows[0];
  if (!r) throw new HttpError(404, 'Registration not found.');
  const id = await saveFile(req.file, kind === 'payment');
  await q(`UPDATE registrations SET ${kind === 'payment' ? 'payment_id' : 'photo_id'}=$1 WHERE id=$2`, [id, r.id]);
  const old = kind === 'payment' ? r.payment_id : r.photo_id;
  if (old) await q('DELETE FROM files WHERE id=$1', [old]);
  broadcast();
  res.json({ ok: true, id });
}));

admin.post('/registrations/:id/reject', ah(async (req, res) => {
  await tx(async (c) => {
    const r = (await c.query('SELECT * FROM registrations WHERE id=$1 FOR UPDATE', [+req.params.id])).rows[0];
    if (!r) throw new HttpError(404, 'Registration not found.');
    if (r.team_id) await removeTeam(c, r.team_id);
    await c.query("UPDATE registrations SET status='rejected', team_id=NULL WHERE id=$1", [r.id]);
  });
  broadcast();
  res.json({ ok: true });
}));

admin.post('/teams/pair', ah(async (req, res) => {
  const ids = (req.body.regIds || []).map(Number);
  if (ids.length !== 2) throw bad('Pick exactly two players.');
  await tx(async (c) => {
    const rs = (await c.query('SELECT * FROM registrations WHERE id = ANY($1) FOR UPDATE', [ids])).rows;
    if (rs.length !== 2) throw bad('Registration not found.');
    if (rs[0].event_key !== rs[1].event_key) throw bad('Both players must be in the same event.');
    if (rs.some((r) => r.team_id)) throw bad('One of these players already has a team.');
    const names = rs.map((r) => `${r.first_name} ${r.last_name}`);
    const t = (await c.query('INSERT INTO teams (event_key, names, reg_ids) VALUES ($1,$2,$3) RETURNING id', [rs[0].event_key, JSON.stringify(names), JSON.stringify(ids)])).rows[0];
    await c.query("UPDATE registrations SET status='approved', team_id=$1 WHERE id = ANY($2)", [t.id, ids]);
  });
  broadcast();
  res.json({ ok: true });
}));

admin.post('/teams', ah(async (req, res) => {
  const ek = req.body.eventKey;
  if (!T.EVENT_KEYS.includes(ek)) throw bad('Unknown event.');
  const names = (req.body.names || []).map((n) => str(n, 80)).filter(Boolean).slice(0, 2);
  if (!names.length) throw bad('Enter at least one player name.');
  await q('INSERT INTO teams (event_key, names, grp) VALUES ($1,$2,$3)', [ek, JSON.stringify(names), str(req.body.group, 4).toUpperCase()]);
  broadcast();
  res.json({ ok: true });
}));

admin.patch('/teams/:id', ah(async (req, res) => {
  const b = req.body || {};
  if ('group' in b) await q('UPDATE teams SET grp=$1 WHERE id=$2', [str(b.group, 4).toUpperCase(), +req.params.id]);
  if (Array.isArray(b.names)) await q('UPDATE teams SET names=$1 WHERE id=$2', [JSON.stringify(b.names.map((n) => str(n, 80)).filter(Boolean).slice(0, 2)), +req.params.id]);
  broadcast();
  res.json({ ok: true });
}));

async function removeTeam(c, id) {
  await c.query("DELETE FROM matches WHERE stage='league' AND (team_a=$1 OR team_b=$1) AND status='scheduled'", [id]);
  await c.query("UPDATE registrations SET team_id=NULL, status=CASE WHEN status='approved' THEN 'pending' ELSE status END WHERE team_id=$1", [id]);
  await c.query('DELETE FROM teams WHERE id=$1', [id]);
}
admin.delete('/teams/:id', ah(async (req, res) => {
  await tx((c) => removeTeam(c, +req.params.id));
  broadcast();
  res.json({ ok: true });
}));

// ---------- admin: groups, league, knockout ----------
function evParam(req) {
  const ek = req.params.ek;
  if (!T.EVENT_KEYS.includes(ek)) throw bad('Unknown event.');
  return ek;
}
const LETTERS = 'ABCDEFGHIJKLMNOP';

admin.post('/events/:ek/draw', ah(async (req, res) => {
  const ek = evParam(req);
  const s = await getSettings();
  const n = Math.max(1, Math.min(16, parseInt(req.body.groups, 10) || T.formatFor(s, ek).groups));
  const teams = (await q('SELECT id FROM teams WHERE event_key=$1', [ek])).rows.map((r) => r.id);
  if (teams.length < 2) throw bad('Confirm at least two teams or players before drawing groups.');
  if (n > teams.length) throw bad(`You have ${teams.length} entries, so use ${teams.length} groups or fewer.`);
  const started = (await q("SELECT count(*)::int AS n FROM matches WHERE event_key=$1 AND stage='league' AND status<>'scheduled'", [ek])).rows[0].n;
  if (started && !req.body.force) throw new HttpError(409, 'League matches have already started. Redrawing will discard those results.');
  // Fisher–Yates shuffle, then deal round the groups
  for (let i = teams.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [teams[i], teams[j]] = [teams[j], teams[i]]; }
  await tx(async (c) => {
    for (let i = 0; i < teams.length; i++) await c.query('UPDATE teams SET grp=$1 WHERE id=$2', [LETTERS[i % n], teams[i]]);
    await c.query("DELETE FROM matches WHERE event_key=$1 AND stage='league'", [ek]);
  });
  s.formats = { ...(s.formats || {}), [ek]: { ...T.formatFor(s, ek), groups: n } };
  await saveSettings(s);
  broadcast();
  res.json({ ok: true });
}));

admin.post('/events/:ek/league', ah(async (req, res) => {
  const ek = evParam(req);
  const s = await getSettings();
  const f = T.formatFor(s, ek).league;
  const teams = (await q("SELECT id, grp FROM teams WHERE event_key=$1 AND grp<>'' ORDER BY id", [ek])).rows;
  const groups = [...new Set(teams.map((t) => t.grp))].sort();
  if (!groups.length) throw bad('Put teams into groups first, by auto draw or by hand.');
  const started = (await q("SELECT count(*)::int AS n FROM matches WHERE event_key=$1 AND stage='league' AND status<>'scheduled'", [ek])).rows[0].n;
  if (started && !req.body.force) throw new HttpError(409, 'Some league matches have results. Regenerating will discard them.');
  let created = 0;
  await tx(async (c) => {
    await c.query("DELETE FROM matches WHERE event_key=$1 AND stage='league'", [ek]);
    let seq = 0;
    const perGroup = groups.map((g) => T.roundRobin(teams.filter((t) => t.grp === g).map((t) => t.id)).map((m) => ({ ...m, g })));
    // Interleave groups round by round so the order of play alternates between groups.
    const maxRound = Math.max(0, ...perGroup.flat().map((m) => m.round));
    for (let r = 1; r <= maxRound; r++) {
      for (const list of perGroup) {
        for (const m of list.filter((x) => x.round === r)) {
          await c.query(
            `INSERT INTO matches (event_key, stage, grp, round, round_name, team_a, team_b, points, best_of, cap, seq)
             VALUES ($1,'league',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [ek, m.g, r, `Group ${m.g} · Round ${r}`, m.a, m.b, f.points, f.bestOf, f.cap, ++seq],
          );
          created++;
        }
      }
    }
  });
  broadcast();
  res.json({ ok: true, created });
}));

admin.post('/events/:ek/knockout', ah(async (req, res) => {
  const ek = evParam(req);
  const s = await getSettings();
  const f = T.formatFor(s, ek).knockout;
  const { teams, matches } = await loadAll();
  const st = computeStandings(teams, matches)[ek];
  if (!st) throw bad('This event has no groups yet.');
  const league = matches.filter((m) => m.event_key === ek && m.stage === 'league');
  const unfinished = league.filter((m) => m.status !== 'done').length;
  if (unfinished && !req.body.force) throw new HttpError(409, `${unfinished} league match(es) are not finished. Standings may still change.`);
  const qualifiers = T.selectQualifiers(st, f);
  const bracket = T.buildBracket(qualifiers);
  const wanted = T.START_ROUNDS[f.startRound];
  if (wanted && qualifiers.length < wanted && !req.body.force) throw new HttpError(409, `Only ${qualifiers.length} entries are in groups, fewer than the ${wanted} needed to start at the ${T.START_LABELS[f.startRound].replace(/ \(.*\)/, '')}. The draw will start at a later round${qualifiers.length < wanted ? ' or use byes' : ''}.`);
  if (!bracket) throw bad('At least two qualifiers are needed for a knockout.');
  await tx(async (c) => {
    await c.query("DELETE FROM matches WHERE event_key=$1 AND stage='knockout'", [ek]);
    const ids = [];
    const base = 10000;
    for (let r = bracket.rounds.length - 1; r >= 0; r--) {
      ids[r] = [];
      for (let i = 0; i < bracket.rounds[r].length; i++) {
        const m = bracket.rounds[r][i];
        const next = r < bracket.rounds.length - 1 ? ids[r + 1][Math.floor(i / 2)] : null;
        const row = (await c.query(
          `INSERT INTO matches (event_key, stage, round, round_name, slot, team_a, team_b, points, best_of, cap, next_match_id, next_slot, seq)
           VALUES ($1,'knockout',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [ek, r + 1, m.name, i, m.a, m.b, f.points, f.bestOf, f.cap, next, next ? (i % 2 ? 'b' : 'a') : null, base + (r + 1) * 100 + i],
        )).rows[0];
        ids[r][i] = row.id;
      }
    }
    // Byes: a lone first-round team goes straight through.
    for (let i = 0; i < bracket.rounds[0].length; i++) {
      const m = bracket.rounds[0][i];
      if ((m.a && !m.b) || (!m.a && m.b)) {
        const w = m.a || m.b;
        await c.query("UPDATE matches SET status='bye', winner=$1, finished_at=now() WHERE id=$2", [w, ids[0][i]]);
        await propagate(c, ids[0][i], w);
      }
    }
  });
  broadcast();
  res.json({ ok: true, qualifiers: qualifiers.length, size: bracket.size });
}));

admin.delete('/events/:ek/knockout', ah(async (req, res) => {
  await q("DELETE FROM matches WHERE event_key=$1 AND stage='knockout'", [evParam(req)]);
  broadcast();
  res.json({ ok: true });
}));

async function propagate(c, matchId, winner) {
  const m = (await c.query('SELECT next_match_id, next_slot FROM matches WHERE id=$1', [matchId])).rows[0];
  if (!m || !m.next_match_id) return;
  const col = m.next_slot === 'b' ? 'team_b' : 'team_a';
  await c.query(`UPDATE matches SET ${col}=$1, updated_at=now() WHERE id=$2 AND status='scheduled'`, [winner, m.next_match_id]);
}

// ---------- admin: matches ----------
// Manual scheduling: admins can add league or knockout matches by hand, and edit any match
// (sides, group, round, court, time, umpire, scoring format, where the winner goes, and the result).
const ROUND_ORDER = { 'Round of 32': 1, 'Round of 16': 2, Quarterfinal: 3, Semifinal: 4, 'Third place': 5, Final: 6 };
function readFormat(b, fallback) {
  const points = parseInt(b.points, 10), bestOf = parseInt(b.bestOf, 10), cap = parseInt(b.cap, 10);
  const f = { ...fallback };
  if (Number.isFinite(points) && points >= 5 && points <= 51) { f.points = points; f.cap = Math.max(points, T.capFor(points)); }
  if ([1, 3, 5].includes(bestOf)) f.bestOf = bestOf;
  if (Number.isFinite(cap) && cap >= f.points && cap <= 99) f.cap = cap;
  return f;
}
async function checkTeams(c, ek, a, bb) {
  if (a && bb && a === bb) throw bad('A side cannot play itself.');
  for (const id of [a, bb].filter(Boolean)) {
    const t = (await c.query('SELECT event_key FROM teams WHERE id=$1', [id])).rows[0];
    if (!t || t.event_key !== ek) throw bad('Both sides must be entries in ' + ek + '.');
  }
}
async function checkNext(c, m, nextId) {
  if (!nextId) return null;
  const n = (await c.query('SELECT id, event_key, stage FROM matches WHERE id=$1', [nextId])).rows[0];
  if (!n || n.id === m.id || n.event_key !== m.event_key || n.stage !== 'knockout') throw bad('The winner can only move into another knockout match in the same event.');
  return n.id;
}

admin.post('/matches', ah(async (req, res) => {
  const b = req.body || {};
  if (!T.EVENT_KEYS.includes(b.eventKey)) throw bad('Unknown event.');
  const stage = b.stage === 'league' ? 'league' : 'knockout';
  const grp = str(b.group, 4).toUpperCase();
  if (stage === 'league' && !grp) throw bad('Pick the group this league match belongs to.');
  const f = readFormat(b, T.formatFor(await getSettings(), b.eventKey)[stage]);
  const roundName = str(b.roundName, 40) || (stage === 'knockout' ? 'Knockout' : `Group ${grp}`);
  const teamA = b.teamA ? +b.teamA : null, teamB = b.teamB ? +b.teamB : null;
  const id = await tx(async (c) => {
    await checkTeams(c, b.eventKey, teamA, teamB);
    const seqBase = stage === 'knockout' ? 20000 + (ROUND_ORDER[roundName] || 3) * 1000 : 30000;
    const seq = seqBase + (await c.query('SELECT count(*)::int AS n FROM matches WHERE event_key=$1', [b.eventKey])).rows[0].n;
    const row = (await c.query(
      `INSERT INTO matches (event_key, stage, grp, round_name, team_a, team_b, court, start_time, points, best_of, cap, seq, umpire_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [b.eventKey, stage, stage === 'league' ? grp : '', roundName, teamA, teamB, str(b.court, 20), str(b.startTime, 30), f.points, f.bestOf, f.cap, seq, b.umpireId ? +b.umpireId : null],
    )).rows[0];
    if (stage === 'knockout' && b.nextMatchId) {
      const nid = await checkNext(c, { id: row.id, event_key: b.eventKey }, +b.nextMatchId);
      await c.query('UPDATE matches SET next_match_id=$1, next_slot=$2 WHERE id=$3', [nid, b.nextSlot === 'b' ? 'b' : 'a', row.id]);
    }
    return row.id;
  });
  broadcast();
  res.json({ ok: true, id });
}));

admin.patch('/matches/:id', ah(async (req, res) => {
  const b = req.body || {};
  let warning = '';
  await tx(async (c) => {
    const m = (await c.query('SELECT * FROM matches WHERE id=$1 FOR UPDATE', [+req.params.id])).rows[0];
    if (!m) throw new HttpError(404, 'Match not found.');
    const next = { ...m };
    if ('court' in b) next.court = str(b.court, 20);
    if ('startTime' in b) next.start_time = str(b.startTime, 30);
    if ('roundName' in b) next.round_name = str(b.roundName, 40);
    if ('group' in b && m.stage === 'league') next.grp = str(b.group, 4).toUpperCase() || m.grp;
    if ('teamA' in b) next.team_a = b.teamA ? +b.teamA : null;
    if ('teamB' in b) next.team_b = b.teamB ? +b.teamB : null;
    if ('umpireId' in b) next.umpire_id = b.umpireId ? +b.umpireId : null;
    await checkTeams(c, m.event_key, next.team_a, next.team_b);
    if ('points' in b || 'bestOf' in b || 'cap' in b) Object.assign(next, (({ points, bestOf, cap }) => ({ points, best_of: bestOf, cap }))(readFormat(b, { points: m.points, bestOf: m.best_of, cap: m.cap })));
    if (m.stage === 'knockout' && 'nextMatchId' in b) {
      next.next_match_id = await checkNext(c, m, b.nextMatchId ? +b.nextMatchId : null);
      next.next_slot = next.next_match_id ? (b.nextSlot === 'b' ? 'b' : 'a') : null;
    }
    if (b.reset) {
      // Back to not played: clears the score and result.
      Object.assign(next, { games: [], history: [], winner: null, status: 'scheduled', result_note: '', server: null });
    } else if (Array.isArray(b.games) || b.winner !== undefined) {
      if (Array.isArray(b.games)) next.games = b.games.map((g) => [Math.max(0, Math.min(99, +g[0] || 0)), Math.max(0, Math.min(99, +g[1] || 0))]).slice(0, 5);
      next.history = [];
      // winner: 'auto' (from the score), 'a' / 'b' (override, e.g. walkover or retired), or '' (no result yet)
      const w = b.winner === 'a' ? next.team_a : b.winner === 'b' ? next.team_b : b.winner === '' ? null : T.winnerFromGames(next, next.games);
      if ((b.winner === 'a' || b.winner === 'b') && !w) throw bad('Pick both sides before setting a winner.');
      next.winner = w;
      next.status = w ? 'done' : next.games.length ? 'live' : 'scheduled';
      next.result_note = w ? str(b.resultNote, 40) : '';
      if (b.winner === 'auto' && next.games.length && !w) warning = 'The score does not decide a winner yet, so the match is marked as in play.';
    }
    await c.query(
      `UPDATE matches SET court=$1, start_time=$2, round_name=$3, team_a=$4, team_b=$5, games=$6, history=$7, winner=$8, status=$9,
       finished_at=CASE WHEN $9='done' THEN COALESCE(finished_at, now()) ELSE NULL END, umpire_id=$11, result_note=$12, scored_by=$13,
       grp=$14, points=$15, best_of=$16, cap=$17, next_match_id=$18, next_slot=$19, server=$20, updated_at=now() WHERE id=$10`,
      [next.court, next.start_time, next.round_name, next.team_a, next.team_b, JSON.stringify(next.games), JSON.stringify(next.history || []), next.winner, next.status, m.id,
        next.umpire_id, next.result_note || '', req.user.id, next.grp, next.points, next.best_of, next.cap, next.next_match_id, next.next_slot, next.server],
    );
    // Keep the knockout bracket in step when a corrected result changes who goes through.
    if (next.next_match_id && next.winner !== m.winner) {
      const nm = (await c.query('SELECT status FROM matches WHERE id=$1', [next.next_match_id])).rows[0];
      if (nm && nm.status !== 'scheduled') warning = 'The next-round match has already started, so it was not changed. Edit it by hand if the wrong side is in it.';
      await propagate(c, m.id, next.status === 'done' ? next.winner : null);
    }
  });
  broadcast();
  res.json({ ok: true, warning });
}));

admin.delete('/matches/:id', ah(async (req, res) => {
  await q('DELETE FROM matches WHERE id=$1', [+req.params.id]);
  broadcast();
  res.json({ ok: true });
}));

app.use('/api/admin', admin);

// ---------- scoring (admins, scorers and umpires) ----------
// Admins and scorers can score any match. Umpires score matches assigned to them,
// or claim an unassigned match by starting it.
const score = express.Router();
score.use(needRole('official'));
function checkOfficial(user, m) {
  if (user.role === 'admin' || user.role === 'scorer') return;
  if (m.umpire_id && m.umpire_id !== user.id) throw new HttpError(403, 'This match is assigned to another umpire.');
}
async function withMatch(req, fn) {
  return tx(async (c) => {
    const m = (await c.query('SELECT * FROM matches WHERE id=$1 FOR UPDATE', [+req.params.id])).rows[0];
    if (!m) throw new HttpError(404, 'Match not found.');
    checkOfficial(req.user, m);
    return fn(c, m);
  });
}
async function writeScore(c, m, u, user) {
  const note = u.result_note || '';
  await c.query(
    "UPDATE matches SET games=$1, history=$2, status=$3, winner=$4, server=$5, result_note=$6, scored_by=$7, umpire_id=$8, finished_at=CASE WHEN $3='done' THEN now() ELSE NULL END, updated_at=now() WHERE id=$9",
    [JSON.stringify(u.games), JSON.stringify(u.history), u.status, u.winner, u.server ?? m.server, note, user.id, u.umpire_id !== undefined ? u.umpire_id : m.umpire_id, m.id],
  );
  if (u.status === 'done' && u.winner) await propagate(c, m.id, u.winner);
  if (m.status === 'done' && u.status !== 'done') await propagate(c, m.id, null);
  return { ...m, ...u, result_note: note };
}
const scoreRoute = (name, fn) => score.post('/:id/' + name, ah(async (req, res) => {
  const m = await withMatch(req, (c, m) => fn(req, c, m));
  broadcast();
  res.json(m);
}));
scoreRoute('start', (req, c, m) => {
  if (!m.team_a || !m.team_b) throw bad('Both sides must be known before the match starts.');
  if (m.status === 'done' || m.status === 'bye') throw bad('This match is finished. Ask an admin to correct the score.');
  const claim = req.user.role === 'umpire' && !m.umpire_id ? req.user.id : undefined;
  const server = req.body.server === 'b' ? 1 : req.body.server === 'a' ? 0 : m.server;
  return writeScore(c, m, { games: m.games.length ? m.games : [[0, 0]], history: m.history, status: 'live', winner: null, server, umpire_id: claim }, req.user);
});
scoreRoute('point', (req, c, m) => {
  if (m.status !== 'live') throw bad('Start the match before scoring.');
  return writeScore(c, m, T.applyPoint(m, req.body.side === 'b' ? 'b' : 'a'), req.user);
});
scoreRoute('undo', (req, c, m) => {
  const u = T.undoPoint(m);
  if (!u) throw bad('Nothing to undo.');
  return writeScore(c, m, u, req.user);
});
scoreRoute('server', (req, c, m) => {
  if (m.status !== 'live') throw bad('The match is not in play.');
  return writeScore(c, m, { games: m.games, history: m.history, status: 'live', winner: null, server: req.body.side === 'b' ? 1 : 0 }, req.user);
});
// End early: walkover (opponent did not show) or retired (injury mid-match).
scoreRoute('end', (req, c, m) => {
  const reason = req.body.reason === 'walkover' ? 'walkover' : 'retired';
  if (!m.team_a || !m.team_b) throw bad('Both sides must be known.');
  if (m.status === 'done' || m.status === 'bye') throw bad('This match is already finished.');
  const side = req.body.winner === 'b' ? 'b' : 'a';
  const winner = side === 'a' ? m.team_a : m.team_b;
  const loserName = req.body.winner === 'b' ? 'A' : 'B';
  const games = (m.games || []).filter((g) => g[0] || g[1]);
  return writeScore(c, m, {
    games, history: [...(m.history || []), m.games || []], status: 'done', winner,
    result_note: reason === 'walkover' ? 'Walkover' : `Retired (side ${loserName})`,
  }, req.user);
});
app.use('/api/score', score);

// ---------- static & errors ----------
// index.html is served with the configured tournament name filled in, so the tab title and header are right before the page script runs.
// Each deploy gets a new version tag so browsers fetch the new app.js and styles.css instead of a cached copy.
const BUILD = Date.now().toString(36);
const INDEX_TEMPLATE = require('fs').readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
  .replace('src="/app.js"', `src="/app.js?v=${BUILD}"`)
  .replace('href="/styles.css"', `href="/styles.css?v=${BUILD}"`);
const htmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sendIndex = ah(async (req, res) => {
  const s = await getSettings();
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.send(INDEX_TEMPLATE.split('{{TOURNAMENT_NAME}}').join(htmlEsc(s.name || DEFAULT_SETTINGS.name))
    .split('{{YEAR}}').join(String(new Date().getFullYear()))
    .split('{{FOOTER_EMAIL}}').join(htmlEsc(s.footerEmail || DEFAULT_SETTINGS.footerEmail)));
});
app.get(['/', '/index.html'], sendIndex);
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '1h' }));
app.get(/^\/(?!api\/).*/, sendIndex);

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That image is too large. Use one under 8 MB.' : 'Upload failed.' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server. Try again.' : err.message });
});

migrate()
  .then(loadStats)
  .then(() => app.listen(PORT, () => console.log(`Badminton portal listening on :${PORT}`)))
  .catch((e) => { console.error('Database setup failed:', e); process.exit(1); });
