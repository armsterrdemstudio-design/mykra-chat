// Phase 5a: device/session management. Covers that each login creates its own listed session with a
// device label parsed from User-Agent, that only your own sessions are ever visible, that revoking a
// session immediately invalidates it for further API calls (not just hides it from the list), and that a
// revoked session's open live connection is forcibly closed rather than left to linger.
const { spawn } = require('child_process');
const http = require('http');
const PORT = 8120, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function startServer(env) { return spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); }
async function act(cookie, body, ua) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' };
  if (cookie) headers.Cookie = cookie;
  if (ua) headers['User-Agent'] = ua;
  const res = await fetch(BASE + '/api/act', { method: 'POST', headers, body: JSON.stringify(body) });
  const cookieOut = res.headers.get('set-cookie');
  const json = await res.json();
  return { json, cookie: cookieOut ? cookieOut.split(';')[0] : cookie, status: res.status };
}
// Opens a raw SSE connection and resolves once it's established; returns a handle with a promise that
// resolves when the connection is closed by the server (used to confirm a revoked session's stream dies).
function openStream(cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + '/api/stream', { headers: { Cookie: cookie } }, res => {
      if (res.statusCode !== 200) { reject(new Error('stream status ' + res.statusCode)); return; }
      let closed = false;
      const closedPromise = new Promise(res2 => { res.on('end', () => { closed = true; res2(); }); res.on('close', () => { closed = true; res2(); }); });
      res.on('data', () => {}); // drain
      resolve({ closedPromise, isClosed: () => closed, destroy: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const n = Date.now() % 1000000;
  const aName = 'sessA' + n, bName = 'sessB' + n;
  const srv = startServer();
  await sleep(500);

  let a1 = await act(null, { t: 'register', username: aName, password: 'password123' }, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0');
  let b = await act(null, { t: 'register', username: bName, password: 'password123' });
  assert(a1.json.ok && b.json.ok, 'two users registered');

  const a2 = await act(null, { t: 'login', username: aName, password: 'password123' }, 'Mozilla/5.0 (iPhone; CPU iPhone OS) Safari/604.1');
  assert(a2.json.ok, 'A logged in a second time from a different device');

  const mine1 = await act(a1.cookie, { t: 'sessions_mine' });
  assert(mine1.json.ok && mine1.json.list.length === 2, 'A sees exactly 2 sessions (register + second login)');
  assert(mine1.json.list.some(s => s.device.includes('Chrome') && s.device.includes('Windows')), 'the first session is labeled as Chrome on Windows');
  assert(mine1.json.list.some(s => s.device.includes('iPhone')), 'the second session is labeled as an iPhone');
  assert(mine1.json.list.filter(s => s.current).length === 1, 'exactly one session is marked as "current" from A\'s own cookie');

  const bMine = await act(b.cookie, { t: 'sessions_mine' });
  assert(bMine.json.ok && bMine.json.list.length === 1, 'B only sees their own single session');

  const targetPublicId = mine1.json.list.find(s => s.device.includes('iPhone')).publicId;
  const revokeByB = await act(b.cookie, { t: 'sessions_revoke', publicId: targetPublicId });
  assert(!revokeByB.json.ok, 'B cannot revoke a session id belonging to A');

  // ---------------- live connection gets force-closed on revoke ----------------
  const stream2 = await openStream(a2.cookie);
  await sleep(200);
  assert(!stream2.isClosed(), 'the second device\'s live stream connection is open before revocation');

  const revoke = await act(a1.cookie, { t: 'sessions_revoke', publicId: targetPublicId });
  assert(revoke.json.ok && revoke.json.wasCurrent === false, 'A revoked the second (non-current) session from the first');

  await Promise.race([stream2.closedPromise, sleep(1000)]);
  assert(stream2.isClosed(), 'revoking the session force-closed its open live stream connection');

  const mine2 = await act(a1.cookie, { t: 'sessions_mine' });
  assert(mine2.json.ok && mine2.json.list.length === 1, 'A now sees only the remaining (first) session');

  const useRevokedCookie = await act(a2.cookie, { t: 'whoami' });
  assert(useRevokedCookie.status === 401, 'the revoked session\'s cookie can no longer authenticate at all (not just hidden from the list)');

  stream2.destroy();
  srv.kill();
  console.log('ALL SESSION TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
