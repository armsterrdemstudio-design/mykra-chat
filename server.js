'use strict';
// RSA Chat - zero-dependency Node server (http, crypto, fs only). This file is being rebuilt from scratch
// after a full container/disk reset destroyed the previous git repository (local git commits protect
// against a soft pause/resume of this sandbox, but not against the underlying disk itself being replaced -
// see README for the full account). Phase 1-2 (this file, so far): auth, wallet, friends, chat (DMs/
// groups), SSE push. Everything else is being rebuilt phase by phase afterwards, same order as before.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const DIR = __dirname;
const DATA_FILE = path.join(DIR, 'data.json');
const PUBLIC_DIR = path.join(DIR, 'public');

// ---------- small helpers ----------
function id() { return crypto.randomBytes(12).toString('hex'); }
function clean(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, max || 1000); }
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(pw, salt, 64).toString('hex');
  try { return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex')); } catch { return false; }
}
function hashPin(pin) { return hashPassword(pin); }
function verifyPin(pin, stored) { return verifyPassword(pin, stored); }

// ---------- rate limiting: a simple sliding counter per key, in-memory only (never needs to survive a
// restart - at worst someone gets a fresh window a little early) ----------
const hits = new Map(); // key -> { count, reset }
function hit(key, n, ms) {
  const now = Date.now(); const rec = hits.get(key);
  if (!rec || now > rec.reset) { hits.set(key, { count: 1, reset: now + ms }); return true; }
  if (rec.count >= n) return false;
  rec.count++; return true;
}

// ---------- persistence ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch {
    return { users: {}, rooms: {}, friends: {}, pending: [], blocks: {}, follows: {}, ledger: {} };
  }
}
const db = loadDb();
for (const k of ['users', 'rooms', 'friends', 'pending', 'blocks', 'follows', 'ledger']) if (db[k] === undefined) db[k] = (k === 'pending') ? [] : {};
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {} }, 150); }
// Anything that moves money is written to disk immediately, not on the small debounce above - a transfer a
// client was already told succeeded must not be silently lost to a restart in that narrow window.
function saveSync() { clearTimeout(saveTimer); try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {} }
process.on('SIGTERM', () => { saveSync(); process.exit(0); });
process.on('SIGINT', () => { saveSync(); process.exit(0); });

// ---------- users ----------
function getUser(name) { return db.users[String(name || '').toLowerCase()]; }
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

// ---------- sessions ----------
const SESS = new Map(); // sid -> { user, created, lastActive, publicId, meta }
function startSession(user, meta) {
  const sid = crypto.randomBytes(24).toString('hex');
  SESS.set(sid, { user, created: Date.now(), lastActive: Date.now(), publicId: id(), meta: meta || {} });
  return sid;
}
function endSession(sid) { SESS.delete(sid); for (const s of streams.get(SESS.get(sid)?.user) || []) {} }
function parseCookies(req) {
  const h = req.headers.cookie; if (!h) return {};
  const out = {};
  for (const part of h.split(';')) { const i = part.indexOf('='); if (i < 0) continue; out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
function userFor(req) {
  const sid = parseCookies(req).sid; const s = sid && SESS.get(sid); if (!s) return null;
  s.lastActive = Date.now(); return s.user;
}
function sidFor(req) { return parseCookies(req).sid; }

// ---------- wallet ----------
const WELCOME_BONUS = Number(process.env.DEMO_MODE) === 0 ? 0 : 50000; // demo-mode starting balance, R500
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 500000; // R5000/day, in cents
const PIN_THRESHOLD = Number(process.env.PIN_THRESHOLD) || 20000; // R200+ needs the payment PIN
function A(name) { return 'u:' + String(name).toLowerCase(); }
const ledger = db.ledger;
const spendToday = new Map(); // username -> { cents, day }
function dailySpend(u) {
  const day = new Date().toISOString().slice(0, 10);
  let sp = spendToday.get(u); if (!sp || sp.day !== day) { sp = { cents: 0, day }; spendToday.set(u, sp); }
  return sp;
}
const bank = {
  balance(acct) { return ledger[acct] || 0; },
  transfer(from, to, cents, ref) {
    if (cents <= 0) throw new Error('Invalid amount');
    if ((ledger[from] || 0) < cents) throw new Error('Insufficient funds');
    ledger[from] = (ledger[from] || 0) - cents;
    ledger[to] = (ledger[to] || 0) + cents;
    audit('transfer', { from, to, cents, ref });
  },
  credit(acct, cents, ref) { ledger[acct] = (ledger[acct] || 0) + cents; audit('credit', { acct, cents, ref }); },
};
function pay(u, b, to, cents, ref, from = A(u)) {
  const usr = getUser(u);
  cents = Math.round(Number(cents));
  if (!Number.isFinite(cents) || cents <= 0) throw new Error('Enter a valid amount');
  if (cents > DAILY_LIMIT) throw new Error('That is more than the daily spending limit of R' + (DAILY_LIMIT / 100));
  if (cents >= PIN_THRESHOLD) {
    if (!usr.pin) throw new Error('Set up a payment PIN first (Profile > Set payment PIN) to send R' + (PIN_THRESHOLD / 100) + ' or more');
    if (!verifyPin(String(b.pin || ''), usr.pin)) throw new Error('Wrong PIN');
  }
  const sp = dailySpend(u);
  if (sp.cents + cents > DAILY_LIMIT) throw new Error('Daily spending limit of R' + (DAILY_LIMIT / 100) + ' reached');
  bank.transfer(from, to, cents, ref);
  sp.cents += cents;
  saveSync();
  return true;
}
function pushBalance(...ns) { ns.forEach(n => { if (getUser(n)) push(n, { t: 'balance', balance: bank.balance(A(n)) }); }); }

// ---------- audit log (append-only, in memory + a rolling file; never user-facing) ----------
const AUDIT_FILE = path.join(DIR, 'audit.log');
function audit(action, data) {
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify({ ts: Date.now(), action, ...data }) + '\n'); } catch {}
}

// ---------- social graph ----------
function friendsOf(u) { return db.friends[u] || []; }
function areFriends(a, b) { return friendsOf(a).includes(b); }
function blocksOf(u) { return db.blocks[u] || []; }
function blockedEither(a, b) { return blocksOf(a).includes(b) || blocksOf(b).includes(a); }
function socialState(u) {
  return {
    friends: friendsOf(u),
    incoming: db.pending.filter(p => p.to === u).map(p => p.from),
    outgoing: db.pending.filter(p => p.from === u).map(p => p.to),
  };
}
function pushSocial(...ns) { ns.forEach(n => push(n, { t: 'social', ...socialState(n) })); }

// ---------- rooms (chat) ----------
function mkRoom(kind, owner, members, name) {
  const r = { id: id(), kind, owner, admins: kind === 'group' ? [owner] : [], members: [...new Set(members)], name: clean(name, 60), msgs: [], created: Date.now() };
  db.rooms[r.id] = r; return r;
}
function dmRoomFor(a, b) {
  for (const r of Object.values(db.rooms)) if (r.kind === 'dm' && [a, b].sort().join('|') === r.members.slice().sort().join('|')) return r;
  return mkRoom('dm', null, [a, b], null);
}
function roomFor(u, rid) {
  const r = db.rooms[String(rid || '')]; if (!r) throw new Error('No such chat');
  if (!r.members.includes(u)) throw new Error('Not a member of this chat');
  return r;
}
function roomView(r, u) {
  const peer = r.kind === 'dm' ? r.members.find(m => m !== u) : null;
  return { id: r.id, kind: r.kind, name: r.name || (r.kind === 'dm' ? peer : ''), members: r.members, owner: r.owner, admins: r.admins || [], lastTs: r.msgs.length ? r.msgs[r.msgs.length - 1].ts : r.created };
}
function post(roomId, from, text, extra = {}) {
  const r = db.rooms[roomId]; if (!r) return null;
  const m = { id: id(), from, text: clean(text, 8000), ts: Date.now(), ...extra };
  r.msgs.push(m); if (r.msgs.length > 2000) r.msgs.shift();
  save();
  for (const member of r.members) {
    if (from !== 'system' && blockedEither(member, from)) continue;
    push(member, { t: 'msg', room: r.id, msg: m });
  }
  return m;
}

// ---------- streams (SSE push) ----------
const streams = new Map(); // username -> Set<res>
function push(name, ev) { for (const r of streams.get(name) || []) { try { r.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {} } }

function initPayload(u) {
  const rooms = {}; for (const r of Object.values(db.rooms)) if (r.members.includes(u)) rooms[r.id] = roomView(r, u);
  const usr = getUser(u);
  return { t: 'init', me: u, rooms, balance: bank.balance(A(u)), hasPin: !!usr.pin, ...socialState(u) };
}

// ---------- action handlers ----------
const ACTIONS = {
  register(u, b, sendSid, sid, meta) {
    const name = String(b.username || '').trim();
    if (!USERNAME_RE.test(name)) throw new Error('Pick a username of 3-20 letters, numbers or underscores');
    if (getUser(name)) throw new Error('That username is taken');
    const pw = String(b.password || '');
    if (pw.length < 8) throw new Error('Password must be at least 8 characters');
    if (!hit('register', 100, 60 * 60e3)) throw new Error('Too many sign-ups right now, try again later');
    const key = name.toLowerCase();
    db.users[key] = { username: name, pass: hashPassword(pw), created: Date.now(), bio: '', photo: null, pin: null };
    if (WELCOME_BONUS) bank.credit(A(key), WELCOME_BONUS, 'demo welcome bonus');
    saveSync(); audit('register', { user: key });
    sendSid(startSession(key, meta));
    return { ok: true, me: key };
  },
  login(u, b, sendSid, sid, meta) {
    const name = String(b.username || '').trim().toLowerCase();
    if (!hit('login:' + name, 10, 60e3)) throw new Error('Too many attempts, slow down');
    const usr = getUser(name); if (!usr || !verifyPassword(String(b.password || ''), usr.pass)) throw new Error('Wrong username or password');
    audit('login', { user: name });
    sendSid(startSession(name, meta));
    return { ok: true, me: name };
  },
  logout(u, b, sendSid, sid) { endSession(sid); return { ok: true }; },
  whoami(u) { return { ok: true, me: u }; },

  // --- social ---
  friend_request(u, b) {
    const to = String(b.to || '').toLowerCase().trim(); if (!getUser(to)) throw new Error('No such user');
    if (to === u) throw new Error('That is you'); if (blockedEither(u, to)) throw new Error('Not available');
    if (areFriends(u, to)) throw new Error('Already friends');
    if (db.pending.some(p => p.from === u && p.to === to)) throw new Error('Request already sent');
    if (db.pending.some(p => p.from === to && p.to === u)) {
      db.pending = db.pending.filter(p => !(p.from === to && p.to === u));
      db.friends[u] = [...new Set([...(db.friends[u] || []), to])];
      db.friends[to] = [...new Set([...(db.friends[to] || []), u])];
      save(); pushSocial(u, to); return { ok: true, accepted: true };
    }
    db.pending.push({ from: u, to, ts: Date.now() }); save(); pushSocial(u, to);
    return { ok: true };
  },
  friend_accept(u, b) {
    const from = String(b.from || '').toLowerCase().trim();
    if (!db.pending.some(p => p.from === from && p.to === u)) throw new Error('No such request');
    db.pending = db.pending.filter(p => !(p.from === from && p.to === u));
    db.friends[u] = [...new Set([...(db.friends[u] || []), from])];
    db.friends[from] = [...new Set([...(db.friends[from] || []), u])];
    save(); pushSocial(u, from); return { ok: true };
  },
  friend_decline(u, b) {
    const from = String(b.from || '').toLowerCase().trim();
    db.pending = db.pending.filter(p => !(p.from === from && p.to === u));
    save(); pushSocial(u, from); return { ok: true };
  },
  friend_remove(u, b) {
    const who = String(b.who || '').toLowerCase().trim();
    db.friends[u] = (db.friends[u] || []).filter(x => x !== who);
    db.friends[who] = (db.friends[who] || []).filter(x => x !== u);
    save(); pushSocial(u, who); return { ok: true };
  },
  block(u, b) {
    const who = String(b.who || '').toLowerCase().trim();
    db.blocks[u] = [...new Set([...(db.blocks[u] || []), who])]; save(); return { ok: true };
  },
  unblock(u, b) { const who = String(b.who || '').toLowerCase(); db.blocks[u] = blocksOf(u).filter(x => x !== who); save(); return { ok: true }; },

  // --- chat ---
  open_dm(u, b) {
    const who = String(b.who || '').toLowerCase(); if (!getUser(who)) throw new Error('No such user');
    if (who === u) throw new Error('That is you'); if (blockedEither(u, who)) throw new Error('Not available');
    if (!areFriends(u, who)) throw new Error('You can only message friends');
    const r = dmRoomFor(u, who); save(); push(who, { t: 'room', room: roomView(r, who) });
    return { ok: true, room: roomView(r, u) };
  },
  new_group(u, b) {
    const name = clean(b.name, 60) || 'New group'; const who = (Array.isArray(b.members) ? b.members : []).map(m => String(m).toLowerCase()).filter(m => getUser(m) && m !== u);
    const r = mkRoom('group', u, [u, ...who], name); save();
    for (const m of who) push(m, { t: 'room', room: roomView(r, m) });
    return { ok: true, room: roomView(r, u) };
  },
  room_leave(u, b) {
    const r = roomFor(u, b.room); r.members = r.members.filter(m => m !== u); r.admins = (r.admins || []).filter(m => m !== u);
    save(); post(r.id, 'system', `${u} left`); return { ok: true };
  },
  history(u, b) {
    const r = roomFor(u, b.room); const before = Number(b.before) || Date.now();
    const list = r.msgs.filter(m => m.ts < before && !blockedEither(u, m.from)).slice(-50);
    return { list };
  },
  msg(u, b) {
    const r = roomFor(u, b.room);
    if (!hit('msg:' + u, 20, 10000)) throw new Error('Slow down a little');
    const text = clean(b.text, 4000).trim(); if (!text) throw new Error('Empty message');
    const m = post(r.id, u, text); return { ok: true, msg: m };
  },

  // --- wallet ---
  send_money(u, b) {
    const to = String(b.to || '').toLowerCase(); if (!getUser(to)) throw new Error('No such user');
    if (to === u) throw new Error('That is you'); if (blockedEither(u, to)) throw new Error('Not available');
    const cents = Math.round(Number(b.cents));
    pay(u, b, A(to), cents, 'send money');
    const r = dmRoomFor(u, to); const m = post(r.id, u, '', { type: 'transfer', cents });
    pushBalance(u, to); return { ok: true, msg: m };
  },
  set_pin(u, b) {
    const pin = String(b.pin || ''); if (!/^\d{4,6}$/.test(pin)) throw new Error('PIN must be 4-6 digits');
    getUser(u).pin = hashPin(pin); save(); audit('pin_set', { user: u }); return { ok: true };
  },
  save_profile(u, b) { const usr = getUser(u); usr.bio = clean(b.bio, 160); save(); return { ok: true }; },
  profile(u, b) {
    const name = String(b.who || u).toLowerCase(); const usr = getUser(name); if (!usr) throw new Error('No such user');
    return { username: usr.username, bio: usr.bio || '', areFriends: areFriends(u, name) };
  },
};

// ---------- HTTP ----------
function json(res, code, obj) { const body = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); }
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let chunks = [], len = 0;
    req.on('data', c => { len += c.length; if (len > maxBytes) { reject(new Error('Payload too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const u0 = new URL(req.url, 'http://x'); const pth = u0.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self'; script-src 'self'");

  if (pth === '/api/act' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'rsa') return json(res, 400, { error: 'Bad request' });
    let body; try { body = JSON.parse((await readBody(req, 2_000_000)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'Bad JSON' }); }
    const t = String(body.t || ''); const fn = ACTIONS[t]; if (!fn) return json(res, 400, { error: 'Unknown action' });
    const needsAuth = t !== 'register' && t !== 'login';
    const u = userFor(req);
    if (needsAuth && !u) return json(res, 401, { error: 'Please log in' });
    let setSid = null;
    const sendSid = sid => { setSid = sid; };
    try {
      const meta = { ua: req.headers['user-agent'] || '', ip: req.socket.remoteAddress || '' };
      const result = fn(u, body, sendSid, sidFor(req), meta);
      if (setSid) res.setHeader('Set-Cookie', `sid=${setSid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
      return json(res, 200, { ok: true, ...result });
    } catch (e) { return json(res, 400, { error: e.message || 'Something went wrong' }); }
  }

  if (pth === '/api/stream' && req.method === 'GET') {
    const u = userFor(req); if (!u) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(initPayload(u))}\n\n`);
    if (!streams.has(u)) streams.set(u, new Set()); streams.get(u).add(res);
    const keepalive = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
    req.on('close', () => { clearInterval(keepalive); const set = streams.get(u); if (set) { set.delete(res); if (!set.size) streams.delete(u); } });
    return;
  }

  // static files
  let fp = pth === '/' ? '/index.html' : pth;
  fp = path.normalize(fp).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(PUBLIC_DIR, fp);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(full); res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' }); res.end(data);
  });
});

server.listen(PORT, () => console.log('RSA Chat listening on :' + PORT));
