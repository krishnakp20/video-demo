// Agent and supervisor logins. "admin" is a built-in supervisor whose password is ADMIN_PASSWORD in .env.
const fs = require('fs'), crypto = require('crypto'), { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const HOURS = 12, COOKIE = 'vd_session', MIN_PASSWORD = 10;
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

module.exports = function auth({ file, adminPassword, secret }) {
  const key = crypto.createHmac('sha256', secret).update('agent-sessions').digest();
  const users = Object.assign(Object.create(null), fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  const save = () => { fs.writeFileSync(file + '.tmp', JSON.stringify(users, null, 1)); fs.renameSync(file + '.tmp', file); };
  const sign = s => crypto.createHmac('sha256', key).update(s).digest('base64url');
  const adminVersion = sha('v' + adminPassword).slice(0, 16);
  // v changes with the password, which ends that user's older sessions
  const find = name => name === 'admin' ? { role: 'supervisor', v: adminVersion } : users[name];

  // failed logins, counted per user + address and per address
  const fails = new Map(), WINDOW = 15 * 60e3;
  const count = k => { const f = fails.get(k); return f && f.until > Date.now() ? f.n : 0; };
  const miss = k => fails.set(k, { n: count(k) + 1, until: Date.now() + WINDOW });
  setInterval(() => { for (const [k, f] of fails) if (f.until < Date.now()) fails.delete(k); }, WINDOW).unref();

  const cookie = (name, age = HOURS * 3600) => {
    const body = Buffer.from(JSON.stringify({ u: name, v: find(name)?.v, exp: Date.now() + HOURS * 36e5 })).toString('base64url');
    return `${COOKIE}=${age ? body + '.' + sign(body) : ''}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
  };
  return {
    cookie, clearCookie: () => cookie('', 0),
    current(req) { // the logged-in user, or null
      const m = /(?:^|;\s*)vd_session=([\w-]+)\.([\w-]+)/.exec(req.headers.cookie || '');
      if (!m || !same(sign(m[1]), m[2])) return null;
      const s = JSON.parse(Buffer.from(m[1], 'base64url')), u = find(s.u);
      return u && !u.disabled && u.v === s.v && s.exp > Date.now() ? { name: s.u, role: u.role } : null;
    },
    async login(name, password, ip) {
      name = String(name ?? '').trim().toLowerCase(); password = String(password ?? '').slice(0, 200);
      const ku = name + '|' + ip, ki = '|' + ip;
      if (count(ku) >= 8 || count(ki) >= 100) throw fail(429, 'Too many wrong passwords. Try again in 15 minutes.');
      // counted before checking, so parallel guesses cannot slip past the limit
      miss(ku); miss(ki);
      let ok;
      if (name === 'admin') ok = same(password, adminPassword);
      else { const u = users[name], h = await scrypt(password, u?.salt || 'none', 32); ok = !!u && !u.disabled && same(h.toString('hex'), u.hash); }
      if (!ok) throw fail(401, 'Wrong username or password');
      fails.delete(ku); fails.get(ki).n--;
      return name;
    },
    list: () => Object.entries(users).map(([name, u]) => ({ name, role: u.role, disabled: !!u.disabled })).sort((a, b) => a.name.localeCompare(b.name)),
    async set({ name, password, role, disabled }) { // add a user, or change the given settings
      name = String(name ?? '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.@-]{0,39}$/.test(name)) throw fail(400, 'Use letters, numbers, dot, dash, @ or underscore in the username');
      if (name === 'admin') throw fail(400, 'The admin password is set in the .env file on the server');
      if (role !== undefined && !['agent', 'supervisor'].includes(role)) throw fail(400, 'Unknown role');
      if (!users[name] && password === undefined) throw fail(400, 'Set a password for the new user');
      let secretPart = {};
      if (password !== undefined) {
        if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 200) throw fail(400, `Use a password of at least ${MIN_PASSWORD} characters`);
        const salt = crypto.randomBytes(16).toString('hex');
        secretPart = { salt, hash: (await scrypt(password, salt, 32)).toString('hex'), v: crypto.randomBytes(8).toString('hex') };
      }
      const u = { role: 'agent', ...users[name], ...secretPart };
      if (role !== undefined) u.role = role;
      if (disabled !== undefined) u.disabled = !!disabled;
      users[name] = u; save();
    },
  };
};
