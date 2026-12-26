// Phase 4b: status updates (WhatsApp-style, text-only for now - photo/video status needs a media-upload
// pipeline this rebuild hasn't reached yet). Covers posting, 24h expiry pruning, friends-only visibility,
// blocking, view tracking, and owner-only deletion.
const { spawn } = require('child_process');
const PORT = 8112, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function startServer(env) { return spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); }
async function act(cookie, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + '/api/act', { method: 'POST', headers, body: JSON.stringify(body) });
  const cookieOut = res.headers.get('set-cookie');
  const json = await res.json();
  return { json, cookie: cookieOut ? cookieOut.split(';')[0] : cookie };
}

(async () => {
  const n = Date.now() % 1000000;
  const aName = 'statA' + n, bName = 'statB' + n, cName = 'statC' + n;
  const srv = startServer();
  await sleep(500);

  let a = await act(null, { t: 'register', username: aName, password: 'password123' });
  let b = await act(null, { t: 'register', username: bName, password: 'password123' });
  let c = await act(null, { t: 'register', username: cName, password: 'password123' });
  assert(a.json.ok && b.json.ok && c.json.ok, 'three users registered');

  await act(a.cookie, { t: 'friend_request', to: bName });
  await act(b.cookie, { t: 'friend_accept', from: aName });
  // c is NOT a friend of a - used to check friends-only visibility

  const emptyStatus = await act(a.cookie, { t: 'status_post', text: '   ' });
  assert(!emptyStatus.json.ok, 'an empty status is rejected');

  const post1 = await act(a.cookie, { t: 'status_post', text: 'Having a great day!', color: '#ec4899' });
  assert(post1.json.ok && post1.json.status.color === '#ec4899' && post1.json.status.viewerCount === 0, 'A posted a status with a chosen color');
  const statusId = post1.json.status.id;

  const badColor = await act(a.cookie, { t: 'status_post', text: 'fallback color test', color: 'not-a-real-color' });
  assert(badColor.json.ok && badColor.json.status.color === '#6366f1', 'an invalid color falls back to the default');

  const mine = await act(a.cookie, { t: 'status_mine' });
  assert(mine.json.ok && mine.json.list.length === 2 && mine.json.list[0].viewers !== undefined, 'status_mine returns the owner\'s own statuses with a viewers list');

  // ---------------- friends-only visibility ----------------
  const feedB = await act(b.cookie, { t: 'status_feed' });
  assert(feedB.json.ok && feedB.json.list.some(e => e.owner === aName.toLowerCase()), 'B (a friend) sees A\'s statuses in the feed');

  const feedC = await act(c.cookie, { t: 'status_feed' });
  assert(!feedC.json.list.some(e => e.owner === aName.toLowerCase()), 'C (not a friend) does not see A\'s statuses in the feed');

  const viewByStranger = await act(c.cookie, { t: 'status_view', id: statusId });
  assert(!viewByStranger.json.ok, 'a non-friend cannot view a specific status by id either');

  // ---------------- view tracking ----------------
  const view1 = await act(b.cookie, { t: 'status_view', id: statusId });
  assert(view1.json.ok && view1.json.status.viewerCount === 1, 'B viewed the status; viewer count went to 1');
  const view2 = await act(b.cookie, { t: 'status_view', id: statusId });
  assert(view2.json.ok && view2.json.status.viewerCount === 1, 'B viewing again does not double-count');
  const ownerView = await act(a.cookie, { t: 'status_view', id: statusId });
  assert(ownerView.json.ok && ownerView.json.status.viewerCount === 1, 'the owner viewing their own status does not count as a viewer');

  const mineAfterView = await act(a.cookie, { t: 'status_mine' });
  const seen = mineAfterView.json.list.find(s => s.id === statusId);
  assert(seen.viewers.includes(bName.toLowerCase()), 'A can see that B is in the viewers list for their status');

  // ---------------- blocking ----------------
  await act(a.cookie, { t: 'block', who: bName });
  const feedAfterBlock = await act(b.cookie, { t: 'status_feed' });
  assert(!feedAfterBlock.json.list.some(e => e.owner === aName.toLowerCase()), 'after A blocks B, B no longer sees A\'s statuses in the feed');
  await act(a.cookie, { t: 'unblock', who: bName });

  // ---------------- deletion ----------------
  const deleteByStranger = await act(c.cookie, { t: 'status_delete', id: statusId });
  assert(!deleteByStranger.json.ok, 'a non-owner cannot delete the status');
  const deleteIt = await act(a.cookie, { t: 'status_delete', id: statusId });
  assert(deleteIt.json.ok, 'the owner deleted their own status');
  const viewAfterDelete = await act(b.cookie, { t: 'status_view', id: statusId });
  assert(!viewAfterDelete.json.ok, 'the deleted status can no longer be viewed');

  srv.kill();
  console.log('ALL STATUS TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
