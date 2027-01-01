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
    return { users: {}, rooms: {}, friends: {}, pending: [], blocks: {}, follows: {}, ledger: {}, walletTx: [], bankTx: [], shops: {}, orders: {}, rides: {}, statuses: {}, circles: {}, circleInvites: [], reports: {} };
  }
}
const db = loadDb();
for (const k of ['users', 'rooms', 'friends', 'pending', 'blocks', 'follows', 'ledger', 'walletTx', 'bankTx', 'shops', 'orders', 'rides', 'statuses', 'circles', 'circleInvites', 'reports']) if (db[k] === undefined) db[k] = (k === 'pending' || k === 'circleInvites' || k === 'walletTx' || k === 'bankTx') ? [] : {};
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
function deviceLabel(ua) {
  ua = String(ua || '');
  const os = /iphone/i.test(ua) ? 'iPhone' : /ipad/i.test(ua) ? 'iPad' : /android/i.test(ua) ? 'Android' : /windows/i.test(ua) ? 'Windows' : /macintosh|mac os/i.test(ua) ? 'Mac' : /linux/i.test(ua) ? 'Linux' : 'Unknown device';
  const browser = /edg\//i.test(ua) ? 'Edge' : /chrome\//i.test(ua) ? 'Chrome' : /firefox\//i.test(ua) ? 'Firefox' : /safari\//i.test(ua) ? 'Safari' : '';
  return browser ? `${browser} on ${os}` : os;
}
function endSession(sid) {
  const s = SESS.get(sid); if (!s) return;
  SESS.delete(sid);
  // also force-close any live SSE connection that was opened under this specific session, so a revoked
  // device stops receiving live updates immediately rather than only on its next API call
  for (const res of streams.get(s.user) || []) if (res.__sid === sid) { try { res.end(); } catch {} }
}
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

// Admins are granted out-of-band by whoever runs the server (ADMIN_USERS=alice,bob env var) - there is
// no in-app "promote to admin" flow yet, which is deliberate: that would need its own audit trail.
const ADMIN_USERS = new Set(String(process.env.ADMIN_USERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
function isAdmin(u) { return ADMIN_USERS.has(String(u || '').toLowerCase()); }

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
// ---------- wallet transaction history (Phase 7a) ----------
// Every money movement already went through the one bank.transfer()/credit() choke point and an append-only
// audit.log file - but that file isn't something a user's own "transaction history" view could query (it's
// keyed by raw internal account ids, mixed in with every OTHER account's activity, and meant for an operator
// tailing a log, not a per-person wallet statement). db.walletTx is the real, structured, queryable version of
// the same facts: one entry per transfer/credit, persisted in the same data file (so it survives a restart,
// unlike the daily-spend counter), that a person's own wallet history can actually be built from.
function walletTxAdd(entry) { db.walletTx.push({ id: id(), ts: Date.now(), ...entry }); }
// Turns an internal account id into something a person reads as "who/what this was", without exposing another
// account's raw internal id structure beyond what the person could already infer from their own history.
function humanizeAcct(acct) {
  if (!acct) return 'RSA Chat';
  if (acct.startsWith('u:')) return '@' + acct.slice(2);
  const orderM = acct.match(/^escrow:order:(.+)$/); if (orderM) return 'Order #' + orderM[1].slice(0, 6);
  const rideM = acct.match(/^escrow:ride:(.+)$/); if (rideM) return 'Ride #' + rideM[1].slice(0, 6);
  return acct;
}
// Returns this account's own history, most recent first, each entry labelled from ITS point of view (money in
// vs money out) rather than as a raw from/to pair - what a person actually wants from a statement.
function walletHistoryFor(acct, limit) {
  return db.walletTx.filter(t => t.from === acct || t.to === acct).sort((a, b) => b.ts - a.ts).slice(0, limit || 200)
    .map(t => ({
      id: t.id, ts: t.ts, ref: t.ref,
      direction: t.to === acct ? 'in' : 'out',
      cents: t.cents,
      counterparty: t.to === acct ? humanizeAcct(t.from) : humanizeAcct(t.to),
    }));
}
const bank = {
  balance(acct) { return ledger[acct] || 0; },
  transfer(from, to, cents, ref) {
    if (cents <= 0) throw new Error('Invalid amount');
    if ((ledger[from] || 0) < cents) throw new Error('Insufficient funds');
    ledger[from] = (ledger[from] || 0) - cents;
    ledger[to] = (ledger[to] || 0) + cents;
    audit('transfer', { from, to, cents, ref });
    walletTxAdd({ from, to, cents, ref });
  },
  credit(acct, cents, ref) { ledger[acct] = (ledger[acct] || 0) + cents; audit('credit', { acct, cents, ref }); walletTxAdd({ from: null, to: acct, cents, ref }); },
};

// ---------- bank-payout adapter scaffold (Phase 7b) ----------
// The goal: real money should move between this wallet and a user's ACTUAL bank account, across every South
// African bank, without writing new backend code for each bank. The way that's actually done in practice is
// NOT one integration per bank - it's one integration with a single payment aggregator/PSP (e.g. Stitch, Ozow,
// PayFast, Peach Payments) that has already built the "reaches every SA bank" part behind one API, covering
// PayShap (instant, phone-number-addressed), Instant EFT and traditional EFT. So this server only ever talks
// to ONE adapter interface - BankAdapter below - and whichever PSP is configured implements it; adding a new
// bank later is a user choosing their own bank inside the PSP's own hosted flow, never a server.js change.
//
// This sandbox's network is allow-listed to package registries only and cannot reach any real PSP's API, so
// MockBankAdapter is what's wired up for now - it behaves the way a real adapter would (pending -> a redirect
// the user approves on their side -> an async, signature-verified webhook settles it) without actually moving
// real rand. Swapping in a real PSP later means writing ONE new adapter object with this same shape and
// pointing BANK_ADAPTER at it - nothing else in this file changes.
const BANK_WEBHOOK_SECRET = process.env.BANK_WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex'); // per-boot if unset (demo only - a real deployment pins this in env so restarts don't invalidate in-flight webhooks)
function signBankRef(ref) { return crypto.createHmac('sha256', BANK_WEBHOOK_SECRET).update(ref).digest('hex'); }
function verifyBankSignature(ref, sig) {
  try { return crypto.timingSafeEqual(Buffer.from(signBankRef(ref), 'hex'), Buffer.from(String(sig || ''), 'hex')); } catch { return false; }
}
function bankTxAdd(entry) { const tx = { id: id(), ts: Date.now(), status: 'pending', ...entry }; db.bankTx.push(tx); saveSync(); return tx; }
function bankTxByRef(ref) { return db.bankTx.find(t => t.ref === ref); }
// interface: { name, initiateDeposit(u, cents) -> {tx, redirectUrl}, initiateWithdrawal(u, cents) -> {tx}, settleDeposit(ref, sig) -> tx }
const MockBankAdapter = {
  name: 'Mock PSP (sandbox - no real bank reachable from here)',
  // A deposit's cents only reach the wallet once the user "approves" on the bank side and the signed webhook
  // fires - exactly like a real PayShap/Instant EFT redirect flow, never credited up-front.
  initiateDeposit(u, cents) {
    const ref = id();
    const tx = bankTxAdd({ ref, kind: 'deposit', user: u, cents, provider: this.name });
    return { tx, redirectUrl: '/mock-bank/confirm/' + ref };
  },
  // A withdrawal leaves the user's SPENDABLE wallet immediately (money they can't still spend while "in
  // flight" to their bank) by moving it into a holding account, same as a real payout debits your balance
  // right away even though the bank transfer itself takes a little longer to land.
  initiateWithdrawal(u, cents) {
    const ref = id();
    bank.transfer(A(u), 'bank:pending', cents, 'Withdrawal to bank (pending)');
    const tx = bankTxAdd({ ref, kind: 'withdrawal', user: u, cents, provider: this.name });
    // Simulate the PSP's own async settlement webhook arriving a little later - in production this is a real
    // inbound HTTP call from the PSP, signature-verified exactly like settleDeposit below.
    setTimeout(() => { try { this.settleWithdrawal(ref, signBankRef(ref)); } catch {} }, 1500);
    return { tx };
  },
  // Called from the mock "bank approval" page below, standing in for a real PSP's server-to-server webhook.
  // The signature check is real (HMAC-SHA256, timing-safe compare) even though the caller here is mocked -
  // a real adapter swaps in the PSP's own signature scheme but keeps this same verify-then-settle shape.
  settleDeposit(ref, sig) {
    const tx = bankTxByRef(ref); if (!tx || tx.kind !== 'deposit') throw new Error('Unknown deposit reference');
    if (!verifyBankSignature(ref, sig)) throw new Error('Bad webhook signature');
    if (tx.status !== 'pending') return tx;
    bank.credit(A(tx.user), tx.cents, 'Bank deposit'); pushBalance(tx.user);
    tx.status = 'settled'; tx.settledAt = Date.now(); saveSync();
    return tx;
  },
  settleWithdrawal(ref, sig) {
    const tx = bankTxByRef(ref); if (!tx || tx.kind !== 'withdrawal') throw new Error('Unknown withdrawal reference');
    if (!verifyBankSignature(ref, sig)) throw new Error('Bad webhook signature');
    if (tx.status !== 'pending') return tx;
    ledger['bank:pending'] = (ledger['bank:pending'] || 0) - tx.cents; // money has genuinely left the system to the user's real bank
    audit('bank_payout_settled', { user: tx.user, cents: tx.cents, ref });
    tx.status = 'settled'; tx.settledAt = Date.now(); saveSync();
    return tx;
  },
};
const BANK_ADAPTER = MockBankAdapter;
function bankTxMine(u) { return db.bankTx.filter(t => t.user === u).sort((a, b) => b.ts - a.ts); }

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
// An escrow account holds money for one specific order/ride between its creation and its resolution -
// never routed through anyone's personal wallet in between, so "the merchant never actually got paid before
// delivering" and "a cancelled order's money came from nowhere" are both structurally impossible.
function escrowAcct(kind, orderId) { return 'escrow:' + kind + ':' + orderId; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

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

// ---------- stickers (Phase 4a) ----------
// A real GIF search (Giphy etc.) needs a reachable third-party API, which this sandbox's outbound
// network allowlist (package registries only) cannot reach - rather than fake that, this ships a small,
// honest, built-in sticker pack (emoji-based, no network call) instead of pretending to search the web.
const STICKERS = [
  { id: 'laugh', emoji: '😂', label: 'Laughing' }, { id: 'love', emoji: '😍', label: 'Heart eyes' },
  { id: 'thumbsup', emoji: '👍', label: 'Thumbs up' }, { id: 'fire', emoji: '🔥', label: 'Fire' },
  { id: 'clap', emoji: '👏', label: 'Clap' }, { id: 'cry', emoji: '😭', label: 'Crying' },
  { id: 'party', emoji: '🎉', label: 'Party' }, { id: 'shock', emoji: '😱', label: 'Shocked' },
  { id: 'cool', emoji: '😎', label: 'Cool' }, { id: 'wave', emoji: '👋', label: 'Wave' },
  { id: 'heart', emoji: '❤️', label: 'Red heart' }, { id: 'thinking', emoji: '🤔', label: 'Thinking' },
];
const STICKER_IDS = new Set(STICKERS.map(s => s.id));

// ---------- status updates (Phase 4b) ----------
// Text-only for now, WhatsApp-style: a short message + a background color, visible to friends for 24h.
// Photo/video status needs a media-upload pipeline this rebuild hasn't reached yet (see README) - this is
// an honestly scoped slice of the original wishlist item, not the full thing.
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const STATUS_COLORS = ['#6366f1', '#ec4899', '#22c55e', '#f59e0b', '#0ea5e9', '#ef4444'];
function pruneExpiredStatuses() { const now = Date.now(); for (const id2 of Object.keys(db.statuses)) if (db.statuses[id2].expiresAt <= now) delete db.statuses[id2]; }
function statusView(s) { return { id: s.id, owner: s.owner, text: s.text, color: s.color, createdAt: s.createdAt, expiresAt: s.expiresAt, viewerCount: s.viewers.length }; }

// ---------- calls (Phase 4c) ----------
// 1:1 only for now - group calls need a mesh or SFU, a separate later piece of work (see README). This
// server only relays WebRTC signaling (SDP offer/answer + ICE candidates) between the two peers over the
// existing SSE channel; actual audio/video goes peer-to-peer via WebRTC, never through this server.
const calls = {}; // in-memory only, not persisted - a call is a live, transient thing, not durable state
function findActiveCall(u) { return Object.values(calls).find(c => c.caller === u || c.callee === u); }
function callPeer(c, u) { return c.caller === u ? c.callee : c.caller; }

// ---------- live streaming (Phase 4e) ----------
// Friends-only for now (consistent with status/circle's social-graph-gated model) - a fully public,
// discoverable live feed is a further-out enhancement, not built here. Broadcasting uses one WebRTC peer
// connection per viewer (a mesh), fine for a handful of viewers; this server only relays signaling
// messages between the streamer and each viewer, never routes the actual audio/video.
const liveStreams = {}; // in-memory only, not persisted - same rationale as calls
function findLiveStreamByOwner(u) { return Object.values(liveStreams).find(s => s.owner === u); }
function streamView(s) { return { id: s.id, owner: s.owner, title: s.title, viewerCount: s.viewers.size, createdAt: s.createdAt }; }

// ---------- family circle (Phase 4d) ----------
// Consent-based live location sharing: an invite must be explicitly accepted before anyone's location is
// shared with anyone, and only within a circle both are members of - never a one-sided "follow".
function circlesFor(u) { return Object.values(db.circles).filter(c => c.members.includes(u)); }
function circleMembersLoc(c) {
  return c.members.map(m => { const usr = getUser(m); return { username: m, location: usr && usr.lastLocation ? usr.lastLocation : null }; });
}
function circleView(c) { return { id: c.id, name: c.name, owner: c.owner, members: circleMembersLoc(c) }; }
function pushCircleLocation(u, loc) {
  const mates = new Set();
  for (const c of circlesFor(u)) for (const m of c.members) if (m !== u) mates.add(m);
  for (const m of mates) push(m, { t: 'circle_location', username: u, location: loc });
}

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

// ---------- shops & escrowed orders ----------
const ORDER_FORWARD = { placed: ['accepted', 'rejected', 'cancelled'], accepted: ['preparing', 'cancelled'], preparing: ['ready', 'cancelled'], ready: ['out_for_delivery', 'completed'], out_for_delivery: ['completed'] };
const ORDER_CANCELLABLE_BY_BUYER = ['placed', 'accepted', 'preparing'];
const SHOP_CATEGORIES = ['food', 'grocery', 'retail', 'other'];
// ---------- merchant storefronts: a 3-tier platform ----------
// Tier 1 "template" (this is the default and the only tier built so far): a built-in layout + cosmetic
// customization (accent color from a fixed safe palette, a tagline, a banner emoji) - no custom code, so
// there is nothing to sandbox. Tier 2 "custom" and Tier 3 "api" are future, separate phases: a
// merchant-authored HTML/JS storefront in a sandboxed, no-same-origin iframe with a postMessage bridge,
// and an API-key-authenticated partner API for external systems, modeled loosely on a real marketplace
// seller API (e.g. Takealot's). The underlying items/orders/escrow model is shared across all three tiers
// unchanged - only how the storefront is presented/managed differs.
const STOREFRONT_TEMPLATES = ['classic', 'bold', 'minimal'];
const STOREFRONT_COLORS = STATUS_COLORS; // reuse the same safe, fixed color palette used for status updates
const STOREFRONT_TIERS = ['template', 'custom', 'api'];
const API_KEY_PREFIX = 'rsa_live_';
const API_LOG_MAX = 50; // keep only the most recent entries per shop - this is a glance-able activity feed, not a compliance audit log
const CUSTOM_HTML_MAX = 60000; // generous for a single storefront page, small enough to keep in the JSON db file
// A starter a merchant sees the first time they switch to tier 2, so "custom" never starts as a blank page.
// It's plain HTML/JS using the window.RSAStorefront bridge SDK (installed by the client before the iframe loads) -
// see renderCustomStorefront()/the bridge listener in app.js for what that SDK exposes and why the iframe has no
// cookies/session of its own to begin with (sandbox="allow-scripts", deliberately without allow-same-origin).
const CUSTOM_STOREFRONT_STARTER = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#fff;color:#222}
  h1{margin:0 0 4px} .item{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #eee;padding:10px 0}
  button{background:#6366f1;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-size:14px}
</style></head>
<body>
  <h1>Welcome to my shop</h1>
  <p>Edit this HTML in "Customize storefront" to make it your own - this is real, live HTML/JS.</p>
  <div id="items">Loading catalog...</div>
  <script>
    RSAStorefront.getCatalog().then(function (items) {
      document.getElementById('items').innerHTML = items.map(function (it) {
        return '<div class="item"><span>' + it.name + ' - R' + (it.priceCents / 100).toFixed(2) + '</span>' +
               '<button onclick="order(\\'' + it.id + '\\')">Add to order</button></div>';
      }).join('') || '<p>No items yet - add some from "My shop".</p>';
    });
    function order(itemId) {
      RSAStorefront.placeOrder([{ id: itemId, qty: 1 }])
        .then(function () { alert('Order placed!'); })
        .catch(function (e) { alert('Could not place order: ' + e.message); });
    }
  </script>
</body></html>`;
// Injected into a tier-2 storefront's own served response (see the /storefront-frame/ route below) before the
// merchant's own HTML, so window.RSAStorefront already exists by the time any of the merchant's own <script>
// tags run. It never gives the merchant's code a session of its own - every call is relayed, and re-authorized,
// by the logged-in shopper's own browser tab (see the window.addEventListener('message', ...) bridge in app.js).
const STOREFRONT_BRIDGE_SCRIPT = `<script>
  window.RSAStorefront = (function () {
    let seq = 0; const pending = {};
    window.addEventListener('message', function (e) {
      const d = e.data; if (!d || d.source !== 'rsa-storefront-reply') return;
      const p = pending[d.reqId]; if (!p) return; delete pending[d.reqId];
      if (d.ok) p.resolve(d.result); else p.reject(new Error(d.error || 'Request failed'));
    });
    function call(type, payload) {
      return new Promise(function (resolve, reject) {
        const reqId = 'r' + (++seq); pending[reqId] = { resolve: resolve, reject: reject };
        parent.postMessage({ source: 'rsa-storefront', type: type, reqId: reqId, payload: payload || null }, '*');
      });
    }
    return {
      getCatalog: function () { return call('getCatalog'); },
      placeOrder: function (items) { return call('placeOrder', { items: items }); },
    };
  })();
<\/script>`;
function shopView(s, viewer) {
  return {
    id: s.id, owner: s.owner, name: s.name, category: s.category, items: s.items, suspended: s.suspended, isOwner: viewer === s.owner,
    tier: s.tier || 'template', template: s.template || 'classic', tagline: s.tagline || '', accent: s.accent || STOREFRONT_COLORS[0], banner: s.banner || '',
    // customHtml is public front-end code, not secret - shoppers need it to render the storefront in their browser,
    // just like any website's HTML is visible to its visitors. Only sent when actually on tier 2, to keep payloads small.
    customHtml: (s.tier === 'custom') ? (s.customHtml || CUSTOM_STOREFRONT_STARTER) : undefined,
    // Tier 3: only the owner ever sees whether a key exists and its non-secret prefix (enough to tell keys
    // apart) - never the key itself, which only ever exists in the response to partner_key_generate, once.
    apiKeyPrefix: (viewer === s.owner && s.apiKeyHash) ? s.apiKeyPrefix : undefined,
    apiLog: (viewer === s.owner) ? (s.apiLog || []) : undefined,
  };
}
function ordersFor(u) {
  const asBuyer = Object.values(db.orders).filter(o => o.buyer === u).sort((a, b) => b.ts - a.ts);
  const asSeller = Object.values(db.orders).filter(o => o.shopOwner === u).sort((a, b) => b.ts - a.ts);
  return { asBuyer, asSeller };
}
function pushOrder(o) { push(o.buyer, { t: 'order', order: o }); push(o.shopOwner, { t: 'order', order: o }); }
// A small, glance-able activity feed for the shop owner (not a full compliance audit trail) - every partner
// API call that changes something gets one line here, so a merchant can see what their own external system
// has been doing without needing server log access.
function apiLog(s, line) {
  s.apiLog = s.apiLog || [];
  s.apiLog.unshift({ ts: Date.now(), line });
  if (s.apiLog.length > API_LOG_MAX) s.apiLog.length = API_LOG_MAX;
}
// Finds the shop whose API key hash matches the given raw key, or null. Checks the prefix first (cheap, not
// secret) to avoid running the slow scrypt hash against every shop in the database for every request.
function shopForApiKey(raw) {
  if (!raw || !raw.startsWith(API_KEY_PREFIX)) return null;
  const prefix = raw.slice(0, API_KEY_PREFIX.length + 6);
  for (const s of Object.values(db.shops)) {
    if (s.apiKeyHash && s.apiKeyPrefix === prefix && verifyPassword(raw, s.apiKeyHash)) return s;
  }
  return null;
}
function applyOrderStatus(u, o, next) {
  if (!(ORDER_FORWARD[o.status] || []).includes(next)) throw new Error('That status change is not allowed');
  if (next === 'rejected' || next === 'cancelled') { bank.transfer(escrowAcct('order', o.id), A(o.buyer), o.total, 'order ' + next); pushBalance(o.buyer); }
  if (next === 'completed') { bank.transfer(escrowAcct('order', o.id), A(o.shopOwner), o.total, 'order payout'); pushBalance(o.shopOwner); }
  o.status = next; o.history.push({ status: next, ts: Date.now() }); saveSync(); pushOrder(o);
}

// ---------- rides ----------
// No live map-tile server, geocoding or road-routing API is reachable from this sandbox (the outbound network
// allowlist is package registries only) - confirmed directly: Nominatim, tile.openstreetmap.org and OSRM all
// reject with an explicit 403 from the agent proxy, not silently. So "real maps for rides" (Phase 8a) is built
// honestly within that constraint: a rider picks from real SAVED addresses (their own home/building/etc, each
// with a real lat/lng they supplied once) instead of typing a distance estimate themselves, the straight-line
// distance between two such addresses is a REAL calculation (haversineKm below, not a guess), and a "View on
// map" link opens the real OpenStreetMap/Google Maps site directly in the rider's OWN browser (same honest
// pattern Phase 4d's family circle already uses for a shared location) - this server itself never has to
// reach a maps API to produce that link. Free-text pickup/dropoff with a rider-supplied km estimate (the
// original Phase 3b behavior) still works as a fallback when no coordinates are available.
const BASE_FARE_CENTS = 1500, PER_KM_CENTS = 800;
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function validCoord(lat, lng) { return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180; }
function mapUrl(lat, lng) { return 'https://www.google.com/maps?q=' + lat + ',' + lng; }
const RIDE_FORWARD = { matched: ['arrived', 'cancelled'], arrived: ['in_progress', 'cancelled'], in_progress: ['completed'] };
const RIDE_CANCELLABLE_BY_RIDER = ['requested', 'matched'];
function estimateFare(km) { return Math.round(BASE_FARE_CENTS + PER_KM_CENTS * km); }
function rideView(r) { return r; }
function ridesFor(u) {
  const asRider = Object.values(db.rides).filter(r => r.rider === u).sort((a, b) => b.ts - a.ts);
  const asDriver = Object.values(db.rides).filter(r => r.driver === u).sort((a, b) => b.ts - a.ts);
  return { asRider, asDriver };
}
function pushRide(r) { push(r.rider, { t: 'ride', ride: rideView(r) }); if (r.driver) push(r.driver, { t: 'ride', ride: rideView(r) }); }
function broadcastRideRequest(r) {
  for (const usr of Object.values(db.users)) if (usr.driverOnline && !usr.activeRide && usr.username.toLowerCase() !== r.rider) push(usr.username.toLowerCase(), { t: 'ride_available', ride: rideView(r) });
}
function applyRideStatus(u, r, next) {
  if (!(RIDE_FORWARD[r.status] || []).includes(next)) throw new Error('That status change is not allowed');
  if (next === 'cancelled') { bank.transfer(escrowAcct('ride', r.id), A(r.rider), r.fare, 'ride cancelled'); pushBalance(r.rider); getUser(r.driver).activeRide = null; }
  if (next === 'completed') { bank.transfer(escrowAcct('ride', r.id), A(r.driver), r.fare, 'ride fare payout'); pushBalance(r.driver); getUser(r.driver).activeRide = null; }
  r.status = next; r.history.push({ status: next, ts: Date.now() }); saveSync(); pushRide(r);
}

function initPayload(u) {
  const rooms = {}; for (const r of Object.values(db.rooms)) if (r.members.includes(u)) rooms[r.id] = roomView(r, u);
  const usr = getUser(u);
  const myShop = Object.values(db.shops).find(s => s.owner === u);
  return {
    t: 'init', me: u, rooms, balance: bank.balance(A(u)), hasPin: !!usr.pin, verifyTier: usr.verifyTier || 0,
    myShop: myShop ? shopView(myShop, u) : null, orders: ordersFor(u),
    driverOnline: !!usr.driverOnline, rides: ridesFor(u),
    isAdmin: isAdmin(u),
    ...socialState(u),
  };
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
    db.users[key] = { username: name, pass: hashPassword(pw), created: Date.now(), bio: '', photo: null, pin: null, verifyTier: 0, driverOnline: false, activeRide: null, suspended: false, e2ePub: null, e2eWrapped: null, addresses: [] };
    if (WELCOME_BONUS) bank.credit(A(key), WELCOME_BONUS, 'demo welcome bonus');
    saveSync(); audit('register', { user: key });
    sendSid(startSession(key, meta));
    return { ok: true, me: key };
  },
  login(u, b, sendSid, sid, meta) {
    const name = String(b.username || '').trim().toLowerCase();
    if (!hit('login:' + name, 10, 60e3)) throw new Error('Too many attempts, slow down');
    const usr = getUser(name); if (!usr || usr.deleted || !verifyPassword(String(b.password || ''), usr.pass)) throw new Error('Wrong username or password');
    audit('login', { user: name });
    sendSid(startSession(name, meta));
    return { ok: true, me: name };
  },
  logout(u, b, sendSid, sid) { endSession(sid); return { ok: true }; },
  whoami(u) { return { ok: true, me: u, suspended: !!(db.users[u] && db.users[u].suspended), isAdmin: isAdmin(u) }; },
  sessions_mine(u, b, sendSid, sid) {
    const list = [];
    for (const [s, data] of SESS.entries()) if (data.user === u) list.push({ publicId: data.publicId, device: deviceLabel(data.meta.ua), ip: data.meta.ip || '', created: data.created, lastActive: data.lastActive, current: s === sid });
    list.sort((a, b2) => b2.lastActive - a.lastActive);
    return { ok: true, list };
  },
  sessions_revoke(u, b, sendSid, sid) {
    const target = [...SESS.entries()].find(([s, data]) => data.user === u && data.publicId === String(b.publicId || ''));
    if (!target) throw new Error('No such session');
    endSession(target[0]);
    return { ok: true, wasCurrent: target[0] === sid };
  },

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

  // --- moderation & reporting ---
  // Reports feed an admin review queue (ADMIN_USERS env var) rather than acting automatically - a human
  // decides what, if anything, to do. The one automatic enforcement tool is suspension, and only an admin
  // can apply it. There is no in-app "promote to admin" flow (see isAdmin above) and no automated content
  // scanning - this is a reporting + human-review pipeline, not a moderation AI.
  report_submit(u, b) {
    const targetType = String(b.targetType || '');
    if (!['user', 'message', 'status', 'shop', 'ride', 'stream'].includes(targetType)) throw new Error('Invalid report type');
    let targetId = String(b.targetId || '').trim(); if (!targetId) throw new Error('Nothing to report');
    if (targetType === 'user') targetId = targetId.toLowerCase(); // usernames are keyed lowercase everywhere else (friends, blocks, suspension) - keep reports consistent
    if (targetType === 'user' && targetId === u) throw new Error('You can\'t report yourself');
    const reason = clean(b.reason, 200); if (!reason) throw new Error('Please give a reason');
    if (!hit('report:' + u, 20, 60 * 60e3)) throw new Error('Too many reports right now, try again later');
    const rid = id();
    const rep = { id: rid, reporter: u, targetType, targetId, room: b.room ? String(b.room) : null, reason, note: clean(b.note, 500), status: 'open', createdAt: Date.now(), reviewedBy: null, reviewedAt: null, resolution: null };
    db.reports[rid] = rep; save(); audit('report_submit', { by: u, targetType, targetId, reason });
    return { ok: true, report: rep };
  },
  reports_mine(u) {
    return { ok: true, list: Object.values(db.reports).filter(r => r.reporter === u).sort((a, b2) => b2.createdAt - a.createdAt) };
  },
  reports_list(u, b) {
    if (!isAdmin(u)) throw new Error('Not authorized');
    const status = b.status ? String(b.status) : null;
    const list = Object.values(db.reports).filter(r => !status || r.status === status).sort((a, b2) => b2.createdAt - a.createdAt);
    return { ok: true, list };
  },
  report_resolve(u, b) {
    if (!isAdmin(u)) throw new Error('Not authorized');
    const r = db.reports[String(b.id || '')]; if (!r) throw new Error('No such report');
    const status = String(b.status || '');
    if (!['reviewed', 'actioned', 'dismissed'].includes(status)) throw new Error('Invalid status');
    r.status = status; r.reviewedBy = u; r.reviewedAt = Date.now(); r.resolution = clean(b.resolution, 500);
    save(); audit('report_resolve', { by: u, reportId: r.id, status });
    return { ok: true, report: r };
  },
  user_suspend(u, b) {
    if (!isAdmin(u)) throw new Error('Not authorized');
    const target = String(b.username || '').toLowerCase().trim(); const tu = db.users[target]; if (!tu) throw new Error('No such user');
    if (target === u) throw new Error('You can\'t suspend yourself');
    tu.suspended = true; save(); audit('user_suspend', { by: u, target });
    // Force out every live session for this user immediately - suspension takes effect right away, not on next login.
    for (const [sid, data] of [...SESS.entries()]) if (data.user === target) endSession(sid);
    return { ok: true };
  },
  user_unsuspend(u, b) {
    if (!isAdmin(u)) throw new Error('Not authorized');
    const target = String(b.username || '').toLowerCase().trim(); const tu = db.users[target]; if (!tu) throw new Error('No such user');
    tu.suspended = false; save(); audit('user_unsuspend', { by: u, target });
    return { ok: true };
  },

  // --- POPIA data export & account deletion (Phase 5c) ---
  // "Right of access" + "right to erasure", South Africa's POPIA equivalent of GDPR Art. 15/17. The export
  // is a straight JSON dump of everything this account's data touches - no separate download/file pipeline
  // needed since the client turns the JSON into a downloadable file in the browser. Two honest, documented
  // scope limits: (1) full wallet transaction *history* isn't included because this prototype only ever
  // persisted a running balance, not a transaction ledger - see "wallet-ledger persistence hardening" on the
  // README's still-to-rebuild list; this export gives the current balance only. (2) the internal audit log
  // (audit.log) is a security/ops record, never user-facing, and is deliberately left out of a self-service
  // export - same as it's left out of every other view in this app.
  data_export(u) {
    const usr = getUser(u);
    const rooms = Object.values(db.rooms).filter(r => r.members.includes(u))
      .map(r => ({ id: r.id, kind: r.kind, name: r.name, members: r.members, messages: r.msgs }));
    const reportsFiled = Object.values(db.reports).filter(r => r.reporter === u);
    // Reports where this account was the target are included so the person can see what was reported about
    // them, but the reporter's identity is withheld - POPIA permits withholding third-party personal data
    // from a subject access request, and protecting reporters from retaliation is exactly that case.
    const reportsAboutMe = Object.values(db.reports).filter(r => r.targetType === 'user' && r.targetId === u)
      .map(r => ({ reason: r.reason, note: r.note, status: r.status, createdAt: r.createdAt, resolution: r.resolution }));
    const sessions = [...SESS.entries()].filter(([, d]) => d.user === u)
      .map(([, d]) => ({ device: deviceLabel(d.meta.ua), ip: d.meta.ip || '', created: d.created, lastActive: d.lastActive }));
    return {
      ok: true,
      exportedAt: Date.now(),
      profile: { username: usr.username, created: usr.created, bio: usr.bio, photo: usr.photo, hasPin: !!usr.pin, verifyTier: usr.verifyTier || 0, suspended: !!usr.suspended },
      addresses: usr.addresses || [],
      wallet: { balanceCents: bank.balance(A(u)), history: walletHistoryFor(A(u), 10000), bankTransfers: bankTxMine(u) },
      friends: friendsOf(u), blocked: blocksOf(u),
      friendRequests: { incoming: db.pending.filter(p => p.to === u).map(p => p.from), outgoing: db.pending.filter(p => p.from === u).map(p => p.to) },
      chats: rooms,
      shop: (() => { const s = Object.values(db.shops).find(x => x.owner === u); return s ? shopView(s, u) : null; })(),
      orders: ordersFor(u),
      rides: ridesFor(u),
      statuses: Object.values(db.statuses).filter(s => s.owner === u),
      circles: circlesFor(u).map(circleView),
      circleInvites: { incoming: db.circleInvites.filter(i => i.to === u), outgoing: db.circleInvites.filter(i => i.from === u) },
      sessions,
      reportsFiled, reportsAboutMe,
      notIncluded: ['live call signaling (not persisted - ephemeral)', 'live stream signaling (not persisted - ephemeral)', 'internal security audit log (not user-facing anywhere in this app)'],
    };
  },
  data_delete(u, b) {
    const usr = getUser(u);
    if (String(b.confirm || '') !== 'DELETE') throw new Error('Type DELETE to confirm account deletion');
    if (!verifyPassword(String(b.password || ''), usr.pass)) throw new Error('Wrong password');
    // Block deletion while money or an in-progress transaction is attached to the account - the same
    // reasoning as every escrow safeguard elsewhere in this app: better to ask the person to resolve it
    // first than to silently strand funds or leave a counterparty's order/ride dangling.
    if (bank.balance(A(u)) !== 0) throw new Error('Please withdraw your wallet balance to R0 before deleting your account');
    const ORDER_TERMINAL = ['completed', 'rejected', 'cancelled'], RIDE_TERMINAL = ['completed', 'cancelled'];
    if (Object.values(db.orders).some(o => (o.buyer === u || o.shopOwner === u) && !ORDER_TERMINAL.includes(o.status))) throw new Error('You have an order still in progress - please wait for it to finish or cancel it first');
    if (Object.values(db.rides).some(r => (r.rider === u || r.driver === u) && !RIDE_TERMINAL.includes(r.status))) throw new Error('You have a ride still in progress - please wait for it to finish or cancel it first');

    // Leave every circle (reusing the same ownership-transfer-or-delete logic as circle_leave).
    for (const c of circlesFor(u)) {
      c.members = c.members.filter(m => m !== u);
      if (c.owner === u) c.owner = c.members[0] || null;
      if (!c.members.length) delete db.circles[c.id];
    }
    db.circleInvites = db.circleInvites.filter(i => i.from !== u && i.to !== u);
    // Close the shop (deletion is already blocked above while any order against it is in progress).
    const shop = Object.values(db.shops).find(s => s.owner === u); if (shop) delete db.shops[shop.id];
    // Drop statuses (these are 24h-ephemeral anyway).
    for (const sid2 of Object.keys(db.statuses)) if (db.statuses[sid2].owner === u) delete db.statuses[sid2];
    // Clear the social graph: friends, pending requests, blocks (both directions).
    for (const other of Object.keys(db.friends)) db.friends[other] = (db.friends[other] || []).filter(x => x !== u);
    delete db.friends[u];
    db.pending = db.pending.filter(p => p.from !== u && p.to !== u);
    for (const other of Object.keys(db.blocks)) db.blocks[other] = (db.blocks[other] || []).filter(x => x !== u);
    delete db.blocks[u];
    // Anonymize (never delete outright) reports this account filed or was the target of - retaining
    // moderation history is a standard, documented carve-out from erasure for safety/compliance records.
    for (const r of Object.values(db.reports)) {
      if (r.reporter === u) r.reporter = '[deleted account]';
      if (r.targetType === 'user' && r.targetId === u) r.targetId = '[deleted account]';
    }
    // Force-close every live session immediately, same mechanism as suspension/device revocation.
    for (const [sid2, data] of [...SESS.entries()]) if (data.user === u) endSession(sid2);
    // Scrub personal fields but keep the account key allocated (rooms/orders/rides elsewhere reference it
    // by username) and make it permanently unable to log in or be found. A known, documented limitation:
    // old chat messages/order history still show the plain username to the people who shared them with
    // this account, rather than a "[deleted account]" placeholder everywhere in the UI - full tombstoning
    // of every display surface is a larger client refactor not yet done.
    Object.assign(usr, { pass: crypto.randomBytes(32).toString('hex'), pin: null, bio: '', photo: null, deleted: true, deletedAt: Date.now(), driverOnline: false, activeRide: null, e2ePub: null, e2eWrapped: null });
    saveSync(); audit('data_delete', { user: u });
    return { ok: true };
  },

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
    if (b.cipher && typeof b.cipher === 'object') {
      // End-to-end encrypted DM content (Phase 5d) - this server stores and relays ciphertext only, and
      // never sees the plaintext or either party's private key. Only possible in 1:1 DMs for now; group
      // E2E needs per-member fan-out encryption, a separate, larger feature (see README).
      if (r.kind !== 'dm') throw new Error('End-to-end encryption is only available in direct messages right now');
      const ct = clean(b.cipher.ct, 12000), iv = clean(b.cipher.iv, 64);
      if (!ct || !iv) throw new Error('Malformed encrypted message');
      const m = post(r.id, u, '', { e2e: true, ct, iv }); return { ok: true, msg: m };
    }
    const text = clean(b.text, 4000).trim(); if (!text) throw new Error('Empty message');
    const m = post(r.id, u, text); return { ok: true, msg: m };
  },
  stickers_list() { return { ok: true, list: STICKERS }; },
  msg_sticker(u, b) {
    const r = roomFor(u, b.room);
    if (!hit('msg:' + u, 20, 10000)) throw new Error('Slow down a little');
    const stickerId = String(b.stickerId || ''); if (!STICKER_IDS.has(stickerId)) throw new Error('No such sticker');
    const m = post(r.id, u, '', { type: 'sticker', stickerId }); return { ok: true, msg: m };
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
  wallet_history(u, b) {
    const limit = Math.min(500, Math.max(1, Math.round(Number(b.limit)) || 50));
    return { ok: true, list: walletHistoryFor(A(u), limit) };
  },
  bank_deposit_request(u, b) {
    const cents = Math.round(Number(b.cents));
    if (!Number.isFinite(cents) || cents <= 0) throw new Error('Enter a valid amount');
    if (cents > 5_000_000) throw new Error('Single deposits are capped at R50,000 in this demo');
    const { tx, redirectUrl } = BANK_ADAPTER.initiateDeposit(u, cents);
    return { ok: true, ref: tx.ref, status: tx.status, redirectUrl, provider: BANK_ADAPTER.name };
  },
  bank_withdraw_request(u, b) {
    const cents = Math.round(Number(b.cents));
    if (!Number.isFinite(cents) || cents <= 0) throw new Error('Enter a valid amount');
    if (bank.balance(A(u)) < cents) throw new Error('Insufficient wallet balance');
    const { tx } = BANK_ADAPTER.initiateWithdrawal(u, cents);
    pushBalance(u);
    return { ok: true, ref: tx.ref, status: tx.status, provider: BANK_ADAPTER.name };
  },
  bank_tx_mine(u) { return { ok: true, list: bankTxMine(u) }; },
  // Admin scaffold: a human operator's view onto every pending/settled/failed bank-adapter transaction across
  // every user, so once a real PSP is wired in there's already somewhere to see what it's doing and notice a
  // transfer stuck in "pending" - exactly the kind of screen a real payments integration needs from day one.
  bank_tx_list(u, b) {
    if (!isAdmin(u)) throw new Error('Not authorized');
    let list = db.bankTx.slice().sort((a, c) => c.ts - a.ts);
    const status = String(b.status || ''); if (status) list = list.filter(t => t.status === status);
    return { ok: true, list: list.slice(0, 500) };
  },
  set_pin(u, b) {
    const pin = String(b.pin || ''); if (!/^\d{4,6}$/.test(pin)) throw new Error('PIN must be 4-6 digits');
    getUser(u).pin = hashPin(pin); save(); audit('pin_set', { user: u }); return { ok: true };
  },
  save_profile(u, b) { const usr = getUser(u); usr.bio = clean(b.bio, 160); save(); return { ok: true }; },
  // Saved addresses (Phase 8a - "real maps for rides"): a real lat/lng a person entered once for somewhere
  // that matters to them (home, their building, work, ...), reused across rides instead of retyping a
  // distance estimate every time. Never shown to anyone but the owner - these aren't shared with friends the
  // way Phase 4d's live circle location is, they're purely this account's own address book.
  address_add(u, b) {
    const usr = getUser(u); if (!usr.addresses) usr.addresses = [];
    const label = clean(b.label, 40).trim() || 'Address'; const text = clean(b.text, 160).trim();
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!text) throw new Error('Enter an address or description');
    if (!validCoord(lat, lng)) throw new Error('Enter a valid latitude/longitude');
    if (usr.addresses.length >= 20) throw new Error('You can save up to 20 addresses');
    const addr = { id: id(), label, text, lat, lng };
    usr.addresses.push(addr); save();
    return { ok: true, address: addr };
  },
  address_remove(u, b) {
    const usr = getUser(u); if (!usr.addresses) usr.addresses = [];
    usr.addresses = usr.addresses.filter(a => a.id !== String(b.id || '')); save();
    return { ok: true };
  },
  addresses_mine(u) { const usr = getUser(u); return { ok: true, list: (usr.addresses || []).map(a => ({ ...a, mapUrl: mapUrl(a.lat, a.lng) })) }; },
  profile(u, b) {
    const name = String(b.who || u).toLowerCase(); const usr = getUser(name); if (!usr) throw new Error('No such user');
    return { username: usr.username, bio: usr.bio || '', areFriends: areFriends(u, name) };
  },

  // --- end-to-end encryption key management (Phase 5d) ---
  // Real client-side ECDH (P-256) + AES-256-GCM via the browser's native Web Crypto API, no crypto library
  // of our own. This server only ever stores and relays two things it cannot read: (1) each account's
  // PUBLIC key (not secret - it's a directory, like a phonebook), and (2) that same account's PRIVATE key,
  // but encrypted ("wrapped") client-side with a key derived from the account's own password, which this
  // server never has - that wrapping is solely so a second device can recover the identical private key (by
  // re-deriving the wrap key from the password the person types to log in there) and keep decrypting the
  // same conversations, without the server ever holding the plaintext private key even transiently.
  e2e_set_keys(u, b) {
    const pub = clean(b.pub, 400); if (!pub) throw new Error('Missing public key');
    const wrappedCt = clean(b.wrappedCt, 4000), wrappedIv = clean(b.wrappedIv, 64), salt = clean(b.salt, 64);
    if (!wrappedCt || !wrappedIv || !salt) throw new Error('Missing wrapped key material');
    const usr = getUser(u); usr.e2ePub = pub; usr.e2eWrapped = { ct: wrappedCt, iv: wrappedIv, salt }; save();
    return { ok: true };
  },
  e2e_get_keys(u, b) {
    const name = String(b.username || '').toLowerCase(); const usr = getUser(name); if (!usr) throw new Error('No such user');
    return { ok: true, pub: usr.e2ePub || null };
  },
  e2e_get_my_wrapped(u) {
    const usr = getUser(u);
    return { ok: true, pub: usr.e2ePub || null, wrapped: usr.e2eWrapped || null };
  },

  // --- KYC: a demo-mode instant verification tier, gating rides/shops/driving/big orders. A real
  // deployment would check this against Home Affairs/a live ID-verification provider; this sandbox has no
  // reachable provider to call, so it honestly just records that the user went through the (trivial) flow,
  // the same documented limitation as every other "would call a real provider" feature in this project. ---
  verify_start(u, b) {
    const name = clean(b.name, 80).trim(); if (!name) throw new Error('Enter the name on your ID');
    const usr = getUser(u); usr.verifyTier = 1; save(); audit('verify', { user: u });
    return { ok: true, verifyTier: 1 };
  },

  // --- shops (Phase 3) ---
  shop_open(u, b) {
    if ((getUser(u).verifyTier || 0) < 1) throw new Error('Verify your ID first to open a shop');
    if (Object.values(db.shops).some(s => s.owner === u)) throw new Error('You already have a shop');
    const name = clean(b.name, 60).trim(); if (!name) throw new Error('Enter a shop name');
    const category = SHOP_CATEGORIES.includes(b.category) ? b.category : 'other';
    const template = STOREFRONT_TEMPLATES.includes(b.template) ? b.template : 'classic';
    const accent = STOREFRONT_COLORS.includes(b.accent) ? b.accent : STOREFRONT_COLORS[0];
    const s = { id: id(), owner: u, name, category, items: [], suspended: false, created: Date.now(), tier: 'template', template, accent, tagline: clean(b.tagline, 100).trim(), banner: clean(b.banner, 8).trim(), customHtml: '' };
    db.shops[s.id] = s; save(); return { ok: true, shop: shopView(s, u) };
  },
  shop_mine(u) {
    const s = Object.values(db.shops).find(x => x.owner === u); return { ok: true, shop: s ? shopView(s, u) : null };
  },
  storefront_meta() { return { ok: true, templates: STOREFRONT_TEMPLATES, colors: STOREFRONT_COLORS }; },
  shop_set_template(u, b) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    if (b.template !== undefined) { if (!STOREFRONT_TEMPLATES.includes(b.template)) throw new Error('No such template'); s.template = b.template; }
    if (b.accent !== undefined) { if (!STOREFRONT_COLORS.includes(b.accent)) throw new Error('Pick one of the available accent colors'); s.accent = b.accent; }
    if (b.tagline !== undefined) s.tagline = clean(b.tagline, 100).trim();
    if (b.banner !== undefined) s.banner = clean(b.banner, 8).trim();
    save(); return { ok: true, shop: shopView(s, u) };
  },
  // --- tier 2: sandboxed custom HTML/JS storefront ---
  shop_set_tier(u, b) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    if (!STOREFRONT_TIERS.includes(b.tier)) throw new Error('No such storefront tier');
    s.tier = b.tier;
    if (b.tier === 'custom' && !s.customHtml) s.customHtml = CUSTOM_STOREFRONT_STARTER; // give them a working starting point, never a blank page
    save(); return { ok: true, shop: shopView(s, u) };
  },
  shop_set_custom_html(u, b) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    const html = String(b.html || '');
    if (html.length > CUSTOM_HTML_MAX) throw new Error('That storefront page is too large (max ' + CUSTOM_HTML_MAX.toLocaleString() + ' characters)');
    // Deliberately NOT sanitized/stripped here: a merchant's custom HTML/JS is untrusted by design, and this
    // server's one real safeguard is that it is only ever rendered in a sandboxed iframe with no allow-same-origin
    // (see the client), so it can run but can never read this app's cookies/session or call its API directly.
    // Trying to sanitize arbitrary HTML/JS server-side is a losing, incomplete battle - isolating where it runs is not.
    s.customHtml = html;
    save(); return { ok: true, shop: shopView(s, u) };
  },
  // --- tier 3: API-key-authenticated partner API (see the /api/partner/v1/ routes below) ---
  partner_key_generate(u) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    // The raw key is returned ONCE, here, and never again - only its scrypt hash is kept (the same scheme
    // passwords use), so even this server's own data file never holds a usable copy of a live key.
    const raw = API_KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
    s.apiKeyHash = hashPassword(raw); s.apiKeyPrefix = raw.slice(0, API_KEY_PREFIX.length + 6); s.apiKeyCreated = Date.now();
    apiLog(s, 'Generated a new API key (the previous one, if any, stopped working immediately)');
    save(); return { ok: true, shop: shopView(s, u), apiKey: raw };
  },
  partner_key_revoke(u) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    if (!s.apiKeyHash) throw new Error('No API key is currently active');
    delete s.apiKeyHash; delete s.apiKeyPrefix; delete s.apiKeyCreated;
    apiLog(s, 'Revoked the API key');
    save(); return { ok: true, shop: shopView(s, u) };
  },
  item_add(u, b) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('Open a shop first');
    const name = clean(b.name, 80).trim(); if (!name) throw new Error('Enter an item name');
    const priceCents = Math.round(Number(b.priceCents)); if (!Number.isFinite(priceCents) || priceCents <= 0) throw new Error('Enter a valid price');
    if (s.items.length >= 100) throw new Error('This shop already has the maximum number of items');
    const it = { id: id(), name, priceCents, desc: clean(b.desc, 300) };
    s.items.push(it); save(); return { ok: true, item: it };
  },
  item_remove(u, b) {
    const s = Object.values(db.shops).find(x => x.owner === u); if (!s) throw new Error('No such shop');
    s.items = s.items.filter(i => i.id !== b.id); save(); return { ok: true };
  },
  shops_browse(u, b) {
    const q = clean(b.q, 60).toLowerCase().trim(); const cat = SHOP_CATEGORIES.includes(b.category) ? b.category : null;
    const list = Object.values(db.shops).filter(s => !s.suspended && (!q || s.name.toLowerCase().includes(q)) && (!cat || s.category === cat)).map(s => shopView(s, u));
    return { ok: true, list };
  },
  shop_view(u, b) {
    const s = db.shops[String(b.id || '')]; if (!s || (s.suspended && s.owner !== u)) throw new Error('No such shop'); return { ok: true, shop: shopView(s, u) };
  },
  order_place(u, b) {
    if ((getUser(u).verifyTier || 0) < 1) throw new Error('Verify your ID first to order');
    const s = db.shops[String(b.shop || '')]; if (!s || s.suspended) throw new Error('No such shop');
    if (s.owner === u) throw new Error('You cannot order from your own shop');
    const cart = Array.isArray(b.items) ? b.items : [];
    const lines = cart.map(c => { const it = s.items.find(i => i.id === c.id); if (!it) throw new Error('Item no longer available'); const qty = Math.max(1, Math.min(20, Math.round(Number(c.qty) || 1))); return { id: it.id, name: it.name, priceCents: it.priceCents, qty }; });
    if (!lines.length) throw new Error('Your cart is empty');
    const total = lines.reduce((sum, l) => sum + l.priceCents * l.qty, 0);
    const orderId = id();
    pay(u, b, escrowAcct('order', orderId), total, 'order #' + orderId.slice(0, 6));
    const o = { id: orderId, buyer: u, shopOwner: s.owner, shopName: s.name, lines, total, status: 'placed', ts: Date.now(), history: [{ status: 'placed', ts: Date.now() }] };
    db.orders[orderId] = o; save(); pushBalance(u); pushOrder(o);
    return { ok: true, order: o };
  },
  order_status(u, b) {
    const o = db.orders[String(b.id || '')]; if (!o) throw new Error('No such order');
    const next = String(b.status || '');
    if (o.shopOwner === u) { applyOrderStatus(u, o, next); return { ok: true, order: o }; }
    if (o.buyer === u) {
      if (next !== 'cancelled' || !ORDER_CANCELLABLE_BY_BUYER.includes(o.status)) throw new Error('You cannot cancel this order now');
      applyOrderStatus(u, o, 'cancelled'); return { ok: true, order: o };
    }
    throw new Error('Not your order');
  },
  orders_mine(u) { return { ok: true, ...ordersFor(u) }; },

  // --- rides (Phase 3b) ---
  driver_toggle(u, b) {
    if ((getUser(u).verifyTier || 0) < 1) throw new Error('Verify your ID first to drive');
    const usr = getUser(u);
    if (!usr.driverOnline && usr.activeRide) throw new Error('You already have an active ride');
    usr.driverOnline = !usr.driverOnline; save(); return { ok: true, driverOnline: usr.driverOnline };
  },
  ride_request(u, b) {
    if ((getUser(u).verifyTier || 0) < 1) throw new Error('Verify your ID first to request a ride');
    if (Object.values(db.rides).some(r => r.rider === u && ['requested', 'matched', 'arrived', 'in_progress'].includes(r.status))) throw new Error('You already have an active ride');
    const pickup = clean(b.pickup, 120).trim(); const dropoff = clean(b.dropoff, 120).trim();
    if (!pickup || !dropoff) throw new Error('Enter a pickup and a dropoff');
    // Real addresses with coordinates (Phase 8a) give a REAL straight-line distance via haversineKm - strictly
    // more honest than the original rider-self-reported km, which still works as a fallback when a rider
    // hasn't saved/entered coordinates for one or both ends.
    const pickupLat = Number(b.pickupLat), pickupLng = Number(b.pickupLng), dropoffLat = Number(b.dropoffLat), dropoffLng = Number(b.dropoffLng);
    const hasCoords = validCoord(pickupLat, pickupLng) && validCoord(dropoffLat, dropoffLng);
    const km = hasCoords ? haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng) : Number(b.km);
    if (!Number.isFinite(km) || km <= 0 || km > 500) throw new Error('Enter a valid distance in km');
    const fare = estimateFare(km);
    const rideId = id();
    pay(u, b, escrowAcct('ride', rideId), fare, 'ride #' + rideId.slice(0, 6));
    const r = {
      id: rideId, rider: u, driver: null, pickup, dropoff, km: Math.round(km * 10) / 10, fare, status: 'requested', ts: Date.now(),
      history: [{ status: 'requested', ts: Date.now() }],
      ...(hasCoords ? { pickupLat, pickupLng, dropoffLat, dropoffLng, pickupMapUrl: mapUrl(pickupLat, pickupLng), dropoffMapUrl: mapUrl(dropoffLat, dropoffLng) } : {}),
    };
    db.rides[rideId] = r; save(); pushBalance(u); pushRide(r); broadcastRideRequest(r);
    return { ok: true, ride: r };
  },
  rides_available(u) {
    const usr = getUser(u); if (!usr.driverOnline) return { ok: true, list: [] };
    const list = Object.values(db.rides).filter(r => r.status === 'requested' && r.rider !== u).sort((a, b) => b.ts - a.ts);
    return { ok: true, list };
  },
  ride_accept(u, b) {
    const usr = getUser(u); if (!usr.driverOnline) throw new Error('Go online to accept rides');
    if (usr.activeRide) throw new Error('You already have an active ride');
    const r = db.rides[String(b.id || '')]; if (!r || r.status !== 'requested') throw new Error('That ride is no longer available');
    if (r.rider === u) throw new Error('You cannot drive your own ride');
    r.driver = u; r.status = 'matched'; r.history.push({ status: 'matched', ts: Date.now() });
    usr.activeRide = r.id; save(); pushRide(r);
    return { ok: true, ride: r };
  },
  ride_status(u, b) {
    const r = db.rides[String(b.id || '')]; if (!r) throw new Error('No such ride');
    const next = String(b.status || '');
    if (r.driver === u) { applyRideStatus(u, r, next); return { ok: true, ride: r }; }
    if (r.rider === u) {
      if (next !== 'cancelled' || !RIDE_CANCELLABLE_BY_RIDER.includes(r.status)) throw new Error('You cannot cancel this ride now');
      if (r.status === 'requested') { bank.transfer(escrowAcct('ride', r.id), A(r.rider), r.fare, 'ride cancelled'); pushBalance(r.rider); r.status = 'cancelled'; r.history.push({ status: 'cancelled', ts: Date.now() }); saveSync(); pushRide(r); return { ok: true, ride: r }; }
      applyRideStatus(u, r, 'cancelled'); return { ok: true, ride: r };
    }
    throw new Error('Not your ride');
  },
  rides_mine(u) { return { ok: true, ...ridesFor(u) }; },

  // --- status updates (Phase 4b) ---
  status_post(u, b) {
    pruneExpiredStatuses();
    const text = clean(b.text, 200).trim(); if (!text) throw new Error('Status text cannot be empty');
    const color = STATUS_COLORS.includes(b.color) ? b.color : STATUS_COLORS[0];
    const now = Date.now();
    const s = { id: id(), owner: u, text, color, createdAt: now, expiresAt: now + STATUS_TTL_MS, viewers: [] };
    db.statuses[s.id] = s; save();
    return { ok: true, status: statusView(s) };
  },
  status_mine(u) {
    pruneExpiredStatuses();
    const list = Object.values(db.statuses).filter(s => s.owner === u).sort((a, b) => b.createdAt - a.createdAt).map(s => ({ ...statusView(s), viewers: s.viewers }));
    return { ok: true, list };
  },
  status_feed(u) {
    pruneExpiredStatuses();
    const friends = friendsOf(u);
    const byFriend = {};
    for (const s of Object.values(db.statuses)) {
      if (!friends.includes(s.owner) || blockedEither(u, s.owner)) continue;
      (byFriend[s.owner] = byFriend[s.owner] || []).push(statusView(s));
    }
    const list = Object.entries(byFriend).map(([owner, statuses]) => ({ owner, statuses: statuses.sort((a, b) => b.createdAt - a.createdAt) }));
    return { ok: true, list };
  },
  status_view(u, b) {
    pruneExpiredStatuses();
    const s = db.statuses[String(b.id || '')]; if (!s) throw new Error('That status has expired or does not exist');
    if (s.owner !== u && !friendsOf(u).includes(s.owner)) throw new Error('You can only view friends\' statuses');
    if (blockedEither(u, s.owner)) throw new Error('Not available');
    if (s.owner !== u && !s.viewers.includes(u)) { s.viewers.push(u); save(); }
    return { ok: true, status: statusView(s) };
  },
  status_delete(u, b) {
    const s = db.statuses[String(b.id || '')]; if (!s) throw new Error('No such status');
    if (s.owner !== u) throw new Error('Not your status');
    delete db.statuses[s.id]; save();
    return { ok: true };
  },

  // --- calls (Phase 4c) ---
  call_invite(u, b) {
    const r = roomFor(u, b.room); if (r.kind !== 'dm') throw new Error('Calls are 1:1 only for now');
    const peer = r.members.find(m => m !== u); if (!peer) throw new Error('No one to call');
    if (blockedEither(u, peer)) throw new Error('Not available');
    if (findActiveCall(u)) throw new Error('You are already in a call');
    if (findActiveCall(peer)) throw new Error('That person is already in a call');
    const media = b.media === 'video' ? 'video' : 'audio';
    const sdp = b.sdp; if (!sdp) throw new Error('Missing call offer');
    const callId = id();
    calls[callId] = { id: callId, room: r.id, caller: u, callee: peer, status: 'ringing', media, createdAt: Date.now() };
    push(peer, { t: 'call_invite', callId, room: r.id, from: u, media, sdp });
    return { ok: true, callId };
  },
  call_answer(u, b) {
    const c = calls[String(b.callId || '')]; if (!c) throw new Error('That call has ended');
    if (c.callee !== u) throw new Error('Not your call to answer');
    if (!b.sdp) throw new Error('Missing call answer');
    c.status = 'active';
    push(c.caller, { t: 'call_answer', callId: c.id, sdp: b.sdp });
    return { ok: true };
  },
  call_decline(u, b) {
    const c = calls[String(b.callId || '')]; if (!c) return { ok: true };
    if (c.callee !== u && c.caller !== u) throw new Error('Not your call');
    delete calls[c.id];
    push(callPeer(c, u), { t: 'call_declined', callId: c.id });
    return { ok: true };
  },
  call_ice(u, b) {
    const c = calls[String(b.callId || '')]; if (!c) return { ok: true };
    if (c.caller !== u && c.callee !== u) throw new Error('Not your call');
    push(callPeer(c, u), { t: 'call_ice', callId: c.id, candidate: b.candidate });
    return { ok: true };
  },
  call_end(u, b) {
    const c = calls[String(b.callId || '')]; if (!c) return { ok: true };
    if (c.caller !== u && c.callee !== u) throw new Error('Not your call');
    delete calls[c.id];
    push(callPeer(c, u), { t: 'call_end', callId: c.id });
    return { ok: true };
  },
  calls_active(u) { return { ok: true, call: findActiveCall(u) || null }; },

  // --- family circle (Phase 4d) ---
  circle_create(u, b) {
    const name = clean(b.name, 60).trim() || 'My Family'; if (circlesFor(u).length >= 10) throw new Error('Too many circles');
    const c = { id: id(), name, owner: u, members: [u] };
    db.circles[c.id] = c; save();
    return { ok: true, circle: circleView(c) };
  },
  circle_invite(u, b) {
    const c = db.circles[String(b.circleId || '')]; if (!c) throw new Error('No such circle');
    if (!c.members.includes(u)) throw new Error('Not a member of this circle');
    const to = String(b.to || '').toLowerCase(); if (!getUser(to)) throw new Error('No such user');
    if (c.members.includes(to)) throw new Error('Already a member');
    if (!friendsOf(u).includes(to)) throw new Error('You can only invite friends to a family circle');
    if (db.circleInvites.some(i => i.circleId === c.id && i.to === to)) throw new Error('Already invited');
    db.circleInvites.push({ circleId: c.id, from: u, to, ts: Date.now() }); save();
    push(to, { t: 'circle_invite', circleId: c.id, circleName: c.name, from: u });
    return { ok: true };
  },
  circle_invites_mine(u) {
    const mine = db.circleInvites.filter(i => i.to === u).map(i => ({ ...i, circleName: (db.circles[i.circleId] || {}).name || '' }));
    return { ok: true, list: mine };
  },
  circle_accept(u, b) {
    const circleId = String(b.circleId || '');
    const idx = db.circleInvites.findIndex(i => i.circleId === circleId && i.to === u); if (idx < 0) throw new Error('No such invite');
    const c = db.circles[circleId]; if (!c) { db.circleInvites.splice(idx, 1); save(); throw new Error('That circle no longer exists'); }
    db.circleInvites.splice(idx, 1); if (!c.members.includes(u)) c.members.push(u); save();
    return { ok: true, circle: circleView(c) };
  },
  circle_decline(u, b) {
    const circleId = String(b.circleId || '');
    db.circleInvites = db.circleInvites.filter(i => !(i.circleId === circleId && i.to === u)); save();
    return { ok: true };
  },
  circle_leave(u, b) {
    const c = db.circles[String(b.circleId || '')]; if (!c) return { ok: true };
    c.members = c.members.filter(m => m !== u);
    if (c.owner === u) c.owner = c.members[0] || null;
    if (!c.members.length) delete db.circles[c.id];
    save();
    return { ok: true };
  },
  circle_remove_member(u, b) {
    const c = db.circles[String(b.circleId || '')]; if (!c) throw new Error('No such circle');
    if (c.owner !== u) throw new Error('Only the circle owner can remove members');
    const who = String(b.who || '').toLowerCase(); if (who === u) throw new Error('Use leave instead');
    c.members = c.members.filter(m => m !== who); save();
    return { ok: true, circle: circleView(c) };
  },
  circles_mine(u) { return { ok: true, list: circlesFor(u).map(circleView) }; },
  circle_location_update(u, b) {
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Error('Invalid coordinates');
    const usr = getUser(u); const loc = { lat, lng, ts: Date.now() };
    usr.lastLocation = loc; save();
    pushCircleLocation(u, loc);
    return { ok: true };
  },

  // --- live streaming (Phase 4e) ---
  stream_start(u, b) {
    if (findLiveStreamByOwner(u)) throw new Error('You are already live');
    const title = clean(b.title, 100).trim() || (getUser(u).username + ' is live');
    const s = { id: id(), owner: u, title, viewers: new Set(), createdAt: Date.now() };
    liveStreams[s.id] = s;
    for (const f of friendsOf(u)) if (!blockedEither(u, f)) push(f, { t: 'stream_live', stream: streamView(s) });
    return { ok: true, stream: streamView(s) };
  },
  stream_stop(u, b) {
    const s = findLiveStreamByOwner(u); if (!s) return { ok: true };
    for (const v of s.viewers) push(v, { t: 'stream_ended', streamId: s.id });
    delete liveStreams[s.id];
    return { ok: true };
  },
  streams_live(u) {
    const friends = friendsOf(u);
    const list = Object.values(liveStreams).filter(s => friends.includes(s.owner) && !blockedEither(u, s.owner)).map(streamView);
    return { ok: true, list };
  },
  stream_join(u, b) {
    const s = liveStreams[String(b.streamId || '')]; if (!s) throw new Error('That stream has ended');
    if (s.owner === u) throw new Error('You cannot watch your own stream');
    if (!friendsOf(u).includes(s.owner) || blockedEither(u, s.owner)) throw new Error('You can only watch friends\' streams');
    s.viewers.add(u);
    push(s.owner, { t: 'stream_viewer_joined', streamId: s.id, viewer: u });
    return { ok: true, stream: streamView(s) };
  },
  stream_leave(u, b) {
    const s = liveStreams[String(b.streamId || '')]; if (!s) return { ok: true };
    if (s.viewers.delete(u)) push(s.owner, { t: 'stream_viewer_left', streamId: s.id, viewer: u });
    return { ok: true };
  },
  stream_signal(u, b) {
    const s = liveStreams[String(b.streamId || '')]; if (!s) throw new Error('That stream has ended');
    const to = String(b.to || '').toLowerCase();
    const isOwnerToViewer = u === s.owner && s.viewers.has(to);
    const isViewerToOwner = to === s.owner && s.viewers.has(u);
    if (!isOwnerToViewer && !isViewerToOwner) throw new Error('Not part of this stream');
    push(to, { t: 'stream_signal', streamId: s.id, from: u, data: b.data });
    return { ok: true };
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
    // A suspended account stays logged in only enough to see why and sign out - every other action is blocked.
    if (u && db.users[u] && db.users[u].suspended && t !== 'whoami' && t !== 'logout') {
      return json(res, 403, { error: 'Your account has been suspended. Contact support if you think this is a mistake.' });
    }
    let setSid = null;
    const sendSid = sid => { setSid = sid; };
    try {
      const meta = { ua: req.headers['user-agent'] || '', ip: req.socket.remoteAddress || '' };
      const result = fn(u, body, sendSid, sidFor(req), meta);
      if (setSid) res.setHeader('Set-Cookie', `sid=${setSid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
      return json(res, 200, { ok: true, ...result });
    } catch (e) { return json(res, 400, { error: e.message || 'Something went wrong' }); }
  }

  // Tier 3 (Phase 6c): a partner API for an external system to manage a shop's products and orders directly,
  // modeled loosely on a real marketplace seller API (e.g. Takealot's) - no human ever has to click through
  // this app's own UI. Authenticated by a per-shop API key (Authorization: Bearer <key>, generated/revoked
  // from "My shop"), never by the session cookie the rest of this app uses - a leaked API key only ever
  // grants access to ONE shop's own products/orders, nothing else on the account.
  if (pth.startsWith('/api/partner/v1/')) {
    const auth = String(req.headers['authorization'] || '');
    const raw = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const s = shopForApiKey(raw);
    if (!s) return json(res, 401, { error: 'Missing or invalid API key' });
    if (!hit('partner:' + s.id, 60, 60_000)) return json(res, 429, { error: 'Too many requests - max 60 per minute per shop' });
    const sub = pth.slice('/api/partner/v1/'.length);
    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      try { body = JSON.parse((await readBody(req, 200_000)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'Bad JSON' }); }
    }
    try {
      if (sub === 'products' && req.method === 'GET') {
        return json(res, 200, { ok: true, products: s.items });
      }
      if (sub === 'products' && req.method === 'POST') {
        const name = clean(body.name, 80).trim(); if (!name) throw new Error('name is required');
        const priceCents = Math.round(Number(body.priceCents)); if (!Number.isFinite(priceCents) || priceCents <= 0) throw new Error('priceCents must be a positive integer');
        const item = { id: id(), name, priceCents, desc: clean(body.desc, 200).trim() };
        s.items.push(item); apiLog(s, 'API created product "' + name + '"'); save();
        return json(res, 200, { ok: true, product: item });
      }
      const productMatch = sub.match(/^products\/([^/]+)$/);
      if (productMatch && req.method === 'PATCH') {
        const item = s.items.find(i => i.id === productMatch[1]); if (!item) return json(res, 404, { error: 'No such product' });
        if (body.name !== undefined) { const name = clean(body.name, 80).trim(); if (!name) throw new Error('name cannot be empty'); item.name = name; }
        if (body.priceCents !== undefined) { const p = Math.round(Number(body.priceCents)); if (!Number.isFinite(p) || p <= 0) throw new Error('priceCents must be a positive integer'); item.priceCents = p; }
        if (body.desc !== undefined) item.desc = clean(body.desc, 200).trim();
        apiLog(s, 'API updated product "' + item.name + '"'); save();
        return json(res, 200, { ok: true, product: item });
      }
      if (productMatch && req.method === 'DELETE') {
        const before = s.items.length; s.items = s.items.filter(i => i.id !== productMatch[1]);
        if (s.items.length === before) return json(res, 404, { error: 'No such product' });
        apiLog(s, 'API deleted product ' + productMatch[1]); save();
        return json(res, 200, { ok: true });
      }
      if (sub === 'orders' && req.method === 'GET') {
        const status = String(u0.searchParams.get('status') || '');
        let orders = Object.values(db.orders).filter(o => o.shopOwner === s.owner);
        if (status) orders = orders.filter(o => o.status === status);
        orders.sort((a, b) => b.ts - a.ts);
        return json(res, 200, { ok: true, orders });
      }
      const orderMatch = sub.match(/^orders\/([^/]+)\/status$/);
      if (orderMatch && req.method === 'POST') {
        const o = db.orders[orderMatch[1]]; if (!o || o.shopOwner !== s.owner) return json(res, 404, { error: 'No such order' });
        const next = String(body.status || '');
        applyOrderStatus(s.owner, o, next);
        apiLog(s, 'API advanced order #' + o.id.slice(0, 6) + ' to ' + next); save();
        return json(res, 200, { ok: true, order: o });
      }
      return json(res, 404, { error: 'Unknown partner API endpoint' });
    } catch (e) { return json(res, 400, { error: e.message || 'Something went wrong' }); }
  }

  // Phase 7b mock bank adapter: stands in for where a real PSP (Stitch/Ozow/etc.) would redirect the user to
  // approve a deposit inside their OWN banking app, then call our server back on a signed webhook once they
  // do. No session cookie is involved here on purpose - a real bank's redirect/webhook never carries OUR
  // cookies either, only the opaque reference it was given when the deposit was initiated.
  if (pth.startsWith('/mock-bank/confirm/') && (req.method === 'GET' || req.method === 'POST')) {
    const ref = decodeURIComponent(pth.slice('/mock-bank/confirm/'.length));
    const tx = bankTxByRef(ref);
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'");
    if (!tx || tx.kind !== 'deposit') { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<p>Unknown or expired deposit reference.</p>'); }
    if (req.method === 'POST') {
      // This POST is standing in for the PSP's real server-to-server webhook - it computes the SAME signature
      // a real provider's webhook would carry, and settleDeposit verifies it exactly as it would for real.
      try { BANK_ADAPTER.settleDeposit(ref, signBankRef(ref)); } catch (e) { res.writeHead(400, { 'Content-Type': 'text/html' }); return res.end('<p>' + esc(e.message) + '</p>'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;max-width:420px;margin:60px auto;text-align:center"><h2>Payment approved</h2><p>R' + (tx.cents / 100).toFixed(2) + ' is on its way to your RSA Chat wallet.</p><p><a href="/">Return to RSA Chat</a></p></body>');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;max-width:420px;margin:60px auto;text-align:center">' +
      '<h2>' + esc(tx.provider) + '</h2><p>Mock bank approval screen — standing in for your real banking app.</p>' +
      '<p>Approve a deposit of <b>R' + (tx.cents / 100).toFixed(2) + '</b> into your RSA Chat wallet?</p>' +
      '<form method="POST"><button style="padding:10px 20px;font-size:16px">Approve in my banking app</button></form>' +
      '</body>');
  }

  // Tier 2 (Phase 6b): a merchant's custom HTML/JS storefront is served from its OWN response here, with its
  // OWN (deliberately permissive) Content-Security-Policy, instead of inlined via iframe `srcdoc` into the main
  // app page. That matters because a `srcdoc` document inherits the embedding page's CSP (the strict
  // default-src 'self' above, which blocks the inline <script>/<style> any merchant-authored page will have) -
  // a separate HTTP response is the standard way to give sandboxed, untrusted content its own, different CSP.
  // This is still safe to make permissive: the <iframe sandbox="allow-scripts"> in the client (deliberately
  // WITHOUT allow-same-origin) is what actually isolates this content - it runs with a unique opaque origin, so
  // it has no cookies, no access to this app's session, and cannot read/write anything outside itself regardless
  // of what its own CSP allows inside it. No authentication is required for this route either: a shop's custom
  // storefront HTML is public front-end code, exactly like any website's page source is public to its visitors.
  if (pth.startsWith('/storefront-frame/') && req.method === 'GET') {
    const shopId = decodeURIComponent(pth.slice('/storefront-frame/'.length));
    const s = db.shops[shopId];
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src * data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'");
    if (!s || s.tier !== 'custom') { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<p>No custom storefront here.</p>'); }
    let html = s.customHtml || '<p>This shop has not set up its storefront yet.</p>';
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + STOREFRONT_BRIDGE_SCRIPT) : STOREFRONT_BRIDGE_SCRIPT + html;
    res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html);
  }

  if (pth === '/api/stream' && req.method === 'GET') {
    const u = userFor(req); if (!u) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(initPayload(u))}\n\n`);
    res.__sid = sidFor(req);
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
