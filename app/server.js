// Video call demo server. Uses only Node built-ins, no npm install needed.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pipeline } = require('stream'), { Transform } = require('stream');
const env = process.env;
for (const k of ['AGENT_PASSWORD', 'LIVEKIT_KEY', 'LIVEKIT_SECRET', 'PUBLIC_URL'])
  if (!env[k]) { console.error('Missing setting: ' + k); process.exit(1); }
const PORT = +(env.PORT || 3000), DATA = env.DATA_DIR || '/data', PUB = path.join(__dirname, 'public');
const LINK_HOURS = 2, KEEP_DAYS = +(env.KEEP_DAYS || 90);
const DB = path.join(DATA, 'calls.json'), FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });
let calls = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : {};
const save = () => { fs.writeFileSync(DB + '.tmp', JSON.stringify(calls, null, 1)); fs.renameSync(DB + '.tmp', DB); };

function cleanup() { // delete recordings and uploads after KEEP_DAYS; the report row stays
  const limit = Date.now() - KEEP_DAYS * 864e5; let changed = false;
  for (const c of Object.values(calls)) if (c.files.length && c.created < limit) {
    fs.rmSync(path.join(FILES, c.id), { recursive: true, force: true }); c.files = []; changed = true;
  }
  if (changed) try { save(); } catch (e) { console.error(e); }
}
cleanup(); setInterval(cleanup, 36e5);

const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function token(room, identity, name) {
  const now = Math.floor(Date.now() / 1000);
  const t = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ iss: env.LIVEKIT_KEY, sub: identity, name, nbf: now - 10,
    exp: now + LINK_HOURS * 3600, video: { room, roomJoin: true, canPublish: true, canSubscribe: true } });
  return t + '.' + crypto.createHmac('sha256', env.LIVEKIT_SECRET).update(t).digest('base64url');
}
const hash = s => crypto.createHash('sha256').update(s).digest();
const WANT = hash('agent:' + env.AGENT_PASSWORD);
const isAgent = req => { const h = req.headers.authorization || '';
  return h.startsWith('Basic ') && crypto.timingSafeEqual(hash(Buffer.from(h.slice(6), 'base64').toString()), WANT); };

const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp' };
const EXT = Object.fromEntries(Object.entries(TYPES).map(([a, b]) => [b, a]));
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const page = (res, f) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); fs.createReadStream(path.join(PUB, f)).pipe(res); };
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
  const name = kind + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.' + ext;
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
const finish = c => { if (!c.ended) { c.ended = Date.now(); save(); } };

// Node's default limit is 5 minutes per request, too short for a long recording on a slow connection
http.createServer({ requestTimeout: 2 * 36e5 }, async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const p = new URL(req.url, 'http://x').pathname, post = req.method === 'POST'; let m;
    if (post && req.headers.origin && req.headers.origin !== new URL(env.PUBLIC_URL).origin) throw fail(403, 'Wrong origin');
    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/livekit.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return fs.createReadStream(path.join(PUB, 'livekit-client.umd.js')).pipe(res); }
    if (p === '/style.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return fs.createReadStream(path.join(PUB, 'style.css')).pipe(res); }

    // customer side: the long random call id in the link is the key
    if (/^\/j\/[\w-]{22}$/.test(p)) return page(res, 'customer.html');
    if (post && (m = /^\/api\/j\/([\w-]{22})\/(token|joined|upload)$/.exec(p))) {
      const c = calls[m[1]];
      if (!c || c.ended || Date.now() - c.created > LINK_HOURS * 36e5) throw fail(410, 'This link has ended. Please ask for a new one.');
      if (m[2] === 'token') return send(res, 200, { token: token(c.id, 'customer', c.name || 'Customer') });
      if (m[2] === 'joined') { if (!c.joined) { c.joined = Date.now(); save(); } return send(res, 200, { ok: true }); }
      return send(res, 200, await store(req, c, 'customer', 50));
    }

    // everything below needs the agent password
    if (!isAgent(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Agent login"' }); return res.end('Agent login needed'); }
    if (p === '/') { res.writeHead(302, { Location: '/agent' }); return res.end(); }
    if (p === '/agent') return page(res, 'agent.html');
    if (p === '/reports') return page(res, 'reports.html');
    if (p === '/api/calls' && !post) return send(res, 200, Object.values(calls).sort((a, b) => b.created - a.created).slice(0, 500));
    if (p === '/api/calls') {
      const b = await json(req), id = crypto.randomBytes(16).toString('base64url');
      calls[id] = { id, created: Date.now(), joined: null, ended: null, files: [] };
      for (const k of ['agent', 'campaign', 'lead_id', 'name', 'phone']) calls[id][k] = clean(b[k]);
      save(); return send(res, 200, { id, url: env.PUBLIC_URL + '/j/' + id, token: token(id, 'agent', calls[id].agent || 'Agent') });
    }
    if (m = /^\/api\/calls\/([\w-]{22})(?:\/(end|recording))?$/.exec(p)) {
      const c = calls[m[1]]; if (!c) throw fail(404, 'Call not found');
      if (!m[2]) return send(res, 200, c);
      if (post && m[2] === 'end') { finish(c); return send(res, 200, c); }
      if (post) return send(res, 200, await store(req, c, 'recording', 2048));
    }
    if (m = /^\/files\/([\w-]{22})\/([\w.-]+)$/.exec(p)) {
      const f = calls[m[1]]?.files.find(x => x.name === m[2]); if (!f) throw fail(404, 'File not found');
      return serveFile(req, res, path.join(FILES, m[1], f.name), EXT[f.name.split('.').pop()]);
    }
    throw fail(404, 'Not found');
  } catch (e) {
    if (typeof e.code !== 'number') console.error(e);
    if (!res.headersSent) send(res, typeof e.code === 'number' ? e.code : 500, { error: typeof e.code === 'number' ? e.message : 'Server error' });
  }
}).listen(PORT, '127.0.0.1', () => console.log('Demo app ready on port ' + PORT));
