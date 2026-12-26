// Video call demo server. Uses only Node built-ins, no npm install needed.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pipeline } = require('stream'), { Transform } = require('stream');
const env = process.env;
for (const k of ['ADMIN_PASSWORD', 'LIVEKIT_KEY', 'LIVEKIT_SECRET', 'PUBLIC_URL'])
  if (!env[k]) { console.error('Missing setting: ' + k); process.exit(1); }
process.umask(0o077); // recordings and customer details: readable by this app only
const PORT = +(env.PORT || 3000), DATA = env.DATA_DIR || '/data', PUB = path.join(__dirname, 'public');
const LINK_HOURS = 2, KEEP_DAYS = +(env.KEEP_DAYS || 90);
const AGENT_AWAY = +(env.AGENT_AWAY_MINUTES || 5) * 60e3; // how long a dropped agent can take to rejoin
const ORIGIN = new URL(env.PUBLIC_URL).origin;
const DB = path.join(DATA, 'calls.json'), FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });
const lk = require('./livekit')({ key: env.LIVEKIT_KEY, secret: env.LIVEKIT_SECRET, url: env.LIVEKIT_URL || 'http://127.0.0.1:7880' });
const auth = require('./auth')({ file: path.join(DATA, 'users.json'), adminPassword: env.ADMIN_PASSWORD, secret: env.LIVEKIT_SECRET });
let calls = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : {};
const save = () => { fs.writeFileSync(DB + '.tmp', JSON.stringify(calls, null, 1)); fs.renameSync(DB + '.tmp', DB); };

const newName = (kind, ext) => kind + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.' + ext;
const rec = require('./recorder')({ lk, calls, save, raw: path.join(DATA, 'raw'), files: FILES, tmp: path.join(DATA, 'merge-tmp'), newName });

function cleanup() { // delete recordings and uploads after KEEP_DAYS; the report row stays
  const limit = Date.now() - KEEP_DAYS * 864e5; let changed = false;
  for (const c of Object.values(calls)) if (c.files.length && c.created < limit) {
    fs.rmSync(path.join(FILES, c.id), { recursive: true, force: true }); c.files = []; changed = true;
  }
  try { if (changed) save(); rec.cleanup(limit); } catch (e) { console.error(e); }
}
cleanup(); setInterval(cleanup, 36e5);

// ---- who is connected, and for how long both sides were ----
// LiveKit reports joins and leaves (webhooks); sweep() checks again in case a report was missed.
function presence(c, who, sid, on) {
  const p = c.online ??= {};
  if (on) p[who] = sid; else if (p[who] === sid) delete p[who]; else return; // a late "left" from an older connection
  const now = Date.now();
  if (who === 'agent') c.agentSeen = now;
  if (who === 'customer' && on && !c.joined) c.joined = now;
  if (p.agent && p.customer) c.both ??= now; else settle(c, now);
}
function settle(c, now) { if (c.both) { c.talk = (c.talk || 0) + now - c.both; c.both = null; } }
function finish(c, by) {
  if (c.ended) return;
  const now = Date.now(); settle(c, now); c.online = {}; c.ended = now; c.endedBy = by; c.open = true; c.rec = { state: 'waiting' }; save(); closeRoom(c);
}
// Removes everyone and makes old links and tokens useless. sweep() retries if LiveKit was not reachable.
const closeRoom = c => lk.close(c.id).then(() => { c.open = false; save(); }).catch(e => console.error(e.message));
async function sweep() {
  for (const c of Object.values(calls)) try {
    if (c.ended) { if (c.open) await closeRoom(c); continue; }
    const before = JSON.stringify(c.online || {}), people = await lk.people(c.id).catch(() => null);
    if (c.ended) continue;
    if (people && JSON.stringify(c.online || {}) === before) for (const who of ['agent', 'customer']) {
      const now = people.find(p => p.identity === who), was = c.online?.[who];
      if (now && now.sid !== was) presence(c, who, now.sid, true); else if (!now && was) presence(c, who, was, false);
    }
    if (people) { const ok = await rec.check(c, people).catch(e => { console.error(e.message); return false; }); if (c.ended) continue; if (ok !== c.recOk) { c.recOk = ok; save(); } }
    const quiet = Date.now() - (c.agentSeen || c.created);
    if (!c.online?.agent && quiet > AGENT_AWAY) finish(c, 'agent away');
    else if (!c.both && Date.now() - c.created > LINK_HOURS * 36e5) finish(c, 'expired');
    else if (JSON.stringify(c.online || {}) !== before) save();
  } catch (e) { console.error(e); }
}
let sweeping = false;
setInterval(() => { rec.next(); if (!sweeping) { sweeping = true; sweep().finally(() => sweeping = false); } }, +(env.SWEEP_SECONDS || 10) * 1000);

// Makes sure the room exists (LiveKit forgets rooms when it restarts), then returns a token for it
async function admit(c, who, name) {
  try { await lk.open(c.id, LINK_HOURS * 3600); } catch (e) { console.error(e.message); throw fail(503, 'The video service is not ready. Please try again.'); }
  if (c.ended) { closeRoom(c); throw fail(410, 'This call has ended.'); }
  return lk.join(c.id, who, name);
}

const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp' };
const EXT = Object.fromEntries(Object.entries(TYPES).map(([a, b]) => [b, a]));
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const page = (res, f) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); fs.createReadStream(path.join(PUB, f)).pipe(res); };
const fail = (code, msg) => Object.assign(new Error(msg), { code });
async function json(req) {
  let s = ''; for await (const d of req) { s += d; if (s.length > 1e4) throw fail(413, 'Too large'); }
  try { return JSON.parse(s || '{}') || {}; } catch { throw fail(400, 'Bad request'); }
}
const MAX_FILES = 40, RESERVE = 2 * 1024 ** 3; // customer uploads must leave this much disk free
const uploading = {}; // uploads in progress, per call and kind
function store(req, c, kind, maxMB) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim(), ext = TYPES[type];
  if (!ext) return Promise.reject(fail(415, 'Please send a photo or video file'));
  const key = c.id + kind, busy = uploading[key] || 0;
  if (c.files.filter(f => f.kind === kind).length + busy >= MAX_FILES) return Promise.reject(fail(429, 'Too many files for this call'));
  if (kind === 'customer') { const d = fs.statfsSync(FILES);
    if (d.bavail * d.bsize < RESERVE) return Promise.reject(fail(507, 'The server is out of space. Please tell the agent.')); }
  const name = newName(kind, ext);
  const dir = path.join(FILES, c.id), out = path.join(dir, name); fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const cap = new Transform({ transform(d, _, cb) { n += d.length; cb(n > maxMB * 1048576 ? fail(413, 'File is over ' + maxMB + ' MB') : null, d); } });
  uploading[key] = busy + 1;
  return new Promise((ok, no) => pipeline(req, cap, fs.createWriteStream(out), e => {
    if (!--uploading[key]) delete uploading[key];
    const f = { name, kind, size: n, at: Date.now() };
    try { // an error thrown here would stop the whole server
      if (!e) { c.files.push(f); save(); return ok({ ok: true, name }); }
    } catch (x) { e = x; c.files = c.files.filter(y => y !== f); }
    fs.rm(out, { force: true }, () => no(e));
  }));
}
function serveFile(req, res, file, type) {
  const size = fs.statSync(file).size, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let s = 0, e = size - 1, code = 200; const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private' };
  if (m && (m[1] || m[2])) {
    if (m[1]) { s = +m[1]; if (m[2]) e = Math.min(+m[2], e); } else s = Math.max(0, size - +m[2]);
    if (s > e) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
    code = 206; h['Content-Range'] = `bytes ${s}-${e}/${size}`;
  }
  h['Content-Length'] = e - s + 1; res.writeHead(code, h);
  if (size) pipeline(fs.createReadStream(file, { start: s, end: e }), res, () => {}); else res.end();
}
const clean = v => String(v ?? '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 80);
const PAGES = { '/agent': 'agent.html', '/reports': 'reports.html' };
const body = async req => { const a = []; let n = 0; for await (const d of req) { n += d.length; if (n > 1e6) throw fail(413, 'Too large'); a.push(d); } return Buffer.concat(a); };
// What the browser may see: no internal connection ids
const view = c => ({ id: c.id, created: c.created, agent: c.agent, campaign: c.campaign, lead_id: c.lead_id, name: c.name, phone: c.phone, joined: c.joined, ended: c.ended,
  endedBy: c.endedBy, files: c.files, recording: c.ended ? c.rec?.state : c.recOk, partial: !!c.rec?.partial, live: !!c.both, agentOnline: !!c.online?.agent,
  // calls made before talk time was tracked only have start and end
  talk: c.user === undefined ? (c.joined && c.ended ? c.ended - c.joined : 0) : (c.talk || 0) + (c.both ? Date.now() - c.both : 0) });

// Node's default limit is 5 minutes per request, too short for a customer's video on a slow connection
http.createServer({ requestTimeout: 2 * 36e5 }, async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const p = new URL(req.url, 'http://x').pathname, post = req.method === 'POST'; let m;
    if (post && p === '/hook') { // from LiveKit
      const e = lk.webhook(req.headers.authorization, await body(req)); if (!e) throw fail(401, 'Bad signature');
      const c = calls[e.room?.name], who = e.participant?.identity;
      if (c && !c.ended && ['agent', 'customer'].includes(who) && ['participant_joined', 'participant_left'].includes(e.event)) { presence(c, who, e.participant.sid, e.event === 'participant_joined'); save(); }
      return send(res, 200, { ok: true });
    }
    if (post && req.headers.origin !== ORIGIN) throw fail(403, 'Wrong origin');
    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/livekit.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return fs.createReadStream(path.join(PUB, 'livekit-client.umd.js')).pipe(res); }
    if (p === '/style.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return fs.createReadStream(path.join(PUB, 'style.css')).pipe(res); }
    if (p === '/common.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return fs.createReadStream(path.join(PUB, 'common.js')).pipe(res); }

    // customer side: the long random call id in the link is the key
    if (/^\/j\/[\w-]{22}$/.test(p)) return page(res, 'customer.html');
    if (post && (m = /^\/api\/j\/([\w-]{22})\/(token|upload)$/.exec(p))) {
      const c = calls[m[1]];
      if (!c || c.ended || (!c.both && Date.now() - c.created > LINK_HOURS * 36e5)) throw fail(410, 'This link has ended. Please ask for a new one.');
      if (m[2] === 'token') return send(res, 200, { token: await admit(c, 'customer', c.name || 'Customer') });
      return send(res, 200, await store(req, c, 'customer', 50));
    }

    if (post && p === '/login') {
      const b = await json(req), ip = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      res.setHeader('Set-Cookie', auth.cookie(await auth.login(b.user, b.password, ip))); return send(res, 200, { ok: true });
    }
    if (post && p === '/logout') { res.setHeader('Set-Cookie', auth.clearCookie()); return send(res, 200, { ok: true }); }

    // everything below needs a login. The login page keeps the address, so customer details from ViciBox are not lost.
    const me = auth.current(req), boss = me?.role === 'supervisor';
    if (!me) { if (!post && (PAGES[p] || p === '/' || p === '/users')) return page(res, 'login.html'); throw fail(401, 'Please log in again'); }
    if (p === '/') { res.writeHead(302, { Location: '/agent' }); return res.end(); }
    if (PAGES[p]) { res.setHeader('Set-Cookie', auth.cookie(me.name)); return page(res, PAGES[p]); }
    if (p === '/api/me') return send(res, 200, me);
    if (p === '/users' || p === '/api/users') {
      if (!boss) throw fail(403, 'Only supervisors can manage users');
      if (p === '/users') return page(res, 'users.html');
      if (post) await auth.set(await json(req));
      return send(res, 200, auth.list());
    }

    // agents see their own calls, supervisors see all
    const mine = c => boss || c.user === me.name;
    if (p === '/api/calls' && !post) {
      const q = new URL(req.url, 'http://x').searchParams, from = +(q.get('from') || 0), to = +(q.get('to') || Infinity);
      return send(res, 200, Object.values(calls).filter(c => mine(c) && c.created >= from && c.created < to).sort((a, b) => b.created - a.created).map(view));
    }
    if (p === '/api/open') return send(res, 200, Object.values(calls).filter(c => c.user === me.name && !c.ended).map(view));
    if (p === '/api/calls') {
      const b = await json(req), open = Object.values(calls).filter(c => c.user === me.name && !c.ended);
      if (open.some(c => c.online?.agent)) throw fail(409, 'You are already in a video call. End it first.');
      const id = crypto.randomBytes(16).toString('base64url'), c = { id, created: Date.now(), joined: null, ended: null, files: [], user: me.name, agent: me.name, talk: 0 };
      for (const k of ['campaign', 'lead_id', 'name', 'phone']) c[k] = clean(b[k]);
      const token = await admit(c, 'agent', me.name);
      open.forEach(o => finish(o, 'new call')); calls[id] = c; save();
      return send(res, 200, { id, url: ORIGIN + '/j/' + id, token });
    }
    if (m = /^\/api\/calls\/([\w-]{22})(?:\/(end|token))?$/.exec(p)) {
      const c = calls[m[1]]; if (!c || !mine(c)) throw fail(404, 'Call not found');
      if (!m[2]) return send(res, 200, view(c));
      if (post && m[2] === 'end') { finish(c, me.name); return send(res, 200, view(c)); }
      if (post && c.user !== me.name) throw fail(403, 'This is another agent\'s call');
      if (post && m[2] === 'token') {
        if (c.ended) throw fail(410, 'This call has ended.');
        return send(res, 200, { id: c.id, url: ORIGIN + '/j/' + c.id, token: await admit(c, 'agent', me.name) });
      }
    }
    if (m = /^\/files\/([\w-]{22})\/([\w.-]+)$/.exec(p)) {
      const c = calls[m[1]], f = c && mine(c) && c.files.find(x => x.name === m[2]); if (!f) throw fail(404, 'File not found');
      return serveFile(req, res, path.join(FILES, m[1], f.name), EXT[f.name.split('.').pop()]);
    }
    throw fail(404, 'Not found');
  } catch (e) {
    if (typeof e.code !== 'number') console.error(e);
    if (!res.headersSent) send(res, typeof e.code === 'number' ? e.code : 500, { error: typeof e.code === 'number' ? e.message : 'Server error' });
  }
}).listen(PORT, '127.0.0.1', () => console.log('Demo app ready on port ' + PORT));
