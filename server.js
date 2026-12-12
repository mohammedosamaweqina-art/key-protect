const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const QR = require('qrcode');
const DATA = path.join(__dirname, 'data'), PORT = process.env.PORT || 3000;
fs.mkdirSync(DATA, { recursive: true });
const keyFile = path.join(DATA, 'secret.key');
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32));
const KEY = fs.readFileSync(keyFile);
const db = new DatabaseSync(path.join(DATA, 'lifekey.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, pass TEXT, role TEXT, name TEXT, license TEXT, approved INT, profile BLOB, token TEXT UNIQUE, updated TEXT, share_docs INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, uid INT, exp INT);
CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY, uid INT, name TEXT, data BLOB, created TEXT);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY, patient INT, who TEXT, reason TEXT, ip TEXT, at TEXT);`);
const q = (s, ...a) => db.prepare(s).get(...a), all = (s, ...a) => db.prepare(s).all(...a), run = (s, ...a) => db.prepare(s).run(...a);

// admin: node server.js approve email
if (process.argv[2] === 'approve') {
  const r = run("UPDATE users SET approved=1 WHERE email=?", String(process.argv[3]).toLowerCase());
  console.log(r.changes ? 'Approved' : 'Not found'); process.exit();
}
const enc = buf => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const d = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]); };
const dec = b => { b = Buffer.from(b); const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]); };
const hash = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const profile = u => u.profile ? JSON.parse(dec(u.profile)) : {};
const now = () => new Date().toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const lanIP = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address || 'localhost';
const BASE = process.env.BASE_URL || `http://${lanIP}:${PORT}`;
const hits = new Map();
const limited = (k, max) => { const t = Date.now(), a = (hits.get(k) || []).filter(x => t - x < 60000); a.push(t); hits.set(k, a); return a.length > max; };
const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };

async function api(req, res, url) {
  const ip = req.socket.remoteAddress, p = url.pathname.slice(5);
  let body = {};
  if (req.method === 'POST') {
    if (!req.headers['content-type']?.startsWith('application/json')) fail(415, 'JSON only');
    const chunks = []; let n = 0;
    for await (const c of req) { if ((n += c.length) > 7e6) fail(413, 'File too large'); chunks.push(c); }
    body = JSON.parse(Buffer.concat(chunks) || '{}');
  }
  const sid = /sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  const me = sid && q('SELECT u.* FROM sessions s JOIN users u ON u.id=s.uid WHERE s.id=? AND s.exp>?', sha(sid), Date.now());
  const login = id => { const s = crypto.randomBytes(32).toString('hex');
    run('INSERT INTO sessions VALUES(?,?,?)', sha(s), id, Date.now() + 36e5 * 8);
    res.setHeader('Set-Cookie', `sid=${s}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${BASE.startsWith('https') ? '; Secure' : ''}`); return { ok: 1 }; };
  const need = (...roles) => { if (!me) fail(401, 'Login required'); if (!roles.includes(me.role)) fail(403, 'Not allowed'); if (!me.approved) fail(403, 'Account pending verification'); };

  if (p === 'register') {
    const { email, password, name, role, license } = body;
    if (!/^\S+@\S+\.\S+$/.test(email) || String(password).length < 8 || !name) fail(400, 'Check email, name and password (8+ characters)');
    if (!['patient', 'doctor', 'hospital'].includes(role) || (role !== 'patient' && !license)) fail(400, 'License number required');
    if (limited('reg' + ip, 5)) fail(429, 'Too many attempts');
    if (q('SELECT 1 FROM users WHERE email=?', email.toLowerCase())) fail(400, 'Email already registered');
    const r = run('INSERT INTO users(email,pass,role,name,license,approved,token,updated) VALUES(?,?,?,?,?,?,?,?)', email.toLowerCase(), hash(password), role, name, license || '', role === 'patient' ? 1 : 0, role === 'patient' ? crypto.randomBytes(24).toString('base64url') : null, now());
    return login(r.lastInsertRowid);
  }
  if (p === 'login') {
    if (limited('log' + ip, 8)) fail(429, 'Too many attempts, wait a minute');
    const u = q('SELECT * FROM users WHERE email=?', String(body.email).toLowerCase());
    if (!u || hash(String(body.password), u.pass.split(':')[0]) !== u.pass) fail(401, 'Wrong email or password');
    return login(u.id);
  }
  if (p === 'logout') { if (sid) run('DELETE FROM sessions WHERE id=?', sha(sid)); return { ok: 1 }; }
  if (p === 'me') {
    if (!me) fail(401, 'Login required');
    const out = { name: me.name, role: me.role, approved: me.approved };
    if (me.role === 'patient') Object.assign(out, { profile: profile(me), updated: me.updated, share: me.share_docs, link: `${BASE}/#e/${me.token}`, qr: await QR.toDataURL(`${BASE}/#e/${me.token}`, { width: 500 }),
      docs: all('SELECT id,name,created FROM docs WHERE uid=?', me.id), logs: all('SELECT who,reason,at FROM logs WHERE patient=? ORDER BY id DESC LIMIT 50', me.id) });
    else out.logs = all('SELECT reason,at,u.name patient FROM logs l JOIN users u ON u.id=l.patient WHERE who LIKE ? ORDER BY l.id DESC LIMIT 50', `%<${me.email}>`);
    return out;
  }
  if (p === 'profile') { need('patient'); run('UPDATE users SET profile=?,updated=?,share_docs=? WHERE id=?', enc(JSON.stringify(body.profile)), now(), body.share ? 1 : 0, me.id); return { ok: 1 }; }
  if (p === 'revoke') { need('patient'); run('UPDATE users SET token=? WHERE id=?', crypto.randomBytes(24).toString('base64url'), me.id); return { ok: 1 }; }
  if (p === 'upload') { need('patient'); const d = Buffer.from(String(body.data), 'base64'); if (!d.length || d.length > 5e6) fail(400, 'Max 5 MB');
    run('INSERT INTO docs(uid,name,data,created) VALUES(?,?,?,?)', me.id, String(body.name).slice(0, 120), enc(d), now()); return { ok: 1 }; }
  if (p === 'delete') { need('patient'); run('DELETE FROM docs WHERE id=? AND uid=?', body.id, me.id); return { ok: 1 }; }
  if (p === 'emergency') { // no login needed: treatment must never wait
    if (limited('em' + ip, 20)) fail(429, 'Too many requests');
    const u = q('SELECT * FROM users WHERE token=?', String(body.token));
    if (!u) fail(404, 'Invalid or revoked code');
    const staff = me && me.role !== 'patient' && me.approved;
    run('INSERT INTO logs(patient,who,reason,ip,at) VALUES(?,?,?,?,?)', u.id, staff ? `${me.role}: ${me.name} <${me.email}>` : 'Anonymous QR scan', String(body.reason || 'Emergency scan').slice(0, 200), ip, now());
    const pr = profile(u);
    if (!staff) delete pr.history;
    return { name: u.name, updated: u.updated, profile: pr, docs: staff && u.share_docs ? all('SELECT id,name FROM docs WHERE uid=?', u.id) : [], token: u.token };
  }
  if (p === 'doc') {
    if (!me) fail(401, 'Login required');
    const d = q('SELECT d.*,u.share_docs,u.token FROM docs d JOIN users u ON u.id=d.uid WHERE d.id=?', url.searchParams.get('id'));
    const ok = d && (d.uid === me.id || (me.role !== 'patient' && me.approved && d.share_docs && d.token === url.searchParams.get('t')));
    if (!ok) fail(403, 'Not allowed');
    if (d.uid !== me.id) run('INSERT INTO logs(patient,who,reason,ip,at) VALUES(?,?,?,?,?)', d.uid, `${me.role}: ${me.name} <${me.email}>`, 'Downloaded ' + d.name, ip, now());
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.name)}` });
    res.end(dec(d.data)); return;
  }
  fail(404, 'Not found');
}

http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      const out = await api(req, res, url);
      if (out) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  } catch (e) {
    res.writeHead(e.code >= 400 && e.code < 600 ? e.code : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: typeof e.code === 'number' ? e.message : 'Server error' }));
  }
}).listen(PORT, () => console.log(`LIFEKEY: http://localhost:${PORT}\nFrom phone (same Wi-Fi): ${BASE}`));
