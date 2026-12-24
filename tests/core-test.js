// Phase 1-2 core: auth, friends, DM/group chat over SSE-backed rooms, and the wallet (send money, PIN
// threshold, daily limit).
const { spawn } = require('child_process');
const PORT = 8101, BASE = 'http://127.0.0.1:' + PORT;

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
  const aName = 'coreA' + n, bName = 'coreB' + n, cName = 'coreC' + n;
  const srv = startServer();
  await sleep(500);

  let a = await act(null, { t: 'register', username: aName, password: 'password123' });
  let b = await act(null, { t: 'register', username: bName, password: 'password123' });
  let c = await act(null, { t: 'register', username: cName, password: 'password123' });
  assert(a.json.ok && b.json.ok && c.json.ok, 'three users registered');

  const dupUser = await act(null, { t: 'register', username: aName, password: 'password123' });
  assert(!dupUser.json.ok, 'duplicate username is rejected');
  const shortPw = await act(null, { t: 'register', username: 'xx' + n, password: 'short' });
  assert(!shortPw.json.ok, 'a too-short password is rejected');

  const badLogin = await act(null, { t: 'login', username: aName, password: 'wrongpass' });
  assert(!badLogin.json.ok, 'wrong password is rejected');
  const goodLogin = await act(null, { t: 'login', username: aName, password: 'password123' });
  assert(goodLogin.json.ok, 'correct login works');
  a = { json: goodLogin.json, cookie: goodLogin.cookie };

  const who = await act(a.cookie, { t: 'whoami' });
  assert(who.json.ok && who.json.me === aName.toLowerCase(), 'whoami returns the logged-in session');

  // ---------------- friends ----------------
  const req1 = await act(a.cookie, { t: 'friend_request', to: bName });
  assert(req1.json.ok && !req1.json.accepted, 'A sent a friend request to B');
  const dupReq = await act(a.cookie, { t: 'friend_request', to: bName });
  assert(!dupReq.json.ok, 'a duplicate friend request is rejected');

  const accept1 = await act(b.cookie, { t: 'friend_accept', from: aName });
  assert(accept1.json.ok, 'B accepted A\'s request');

  const mutualB = await act(b.cookie, { t: 'friend_request', to: cName });
  const mutualC = await act(c.cookie, { t: 'friend_request', to: bName });
  assert(mutualB.json.ok && mutualC.json.ok && mutualC.json.accepted, 'two simultaneous requests resolve into an instant mutual friendship');

  const notFriendsYet = await act(c.cookie, { t: 'open_dm', who: aName });
  assert(!notFriendsYet.json.ok, 'a DM cannot be opened between non-friends');

  // ---------------- chat ----------------
  const dm = await act(a.cookie, { t: 'open_dm', who: bName });
  assert(dm.json.ok && dm.json.room.kind === 'dm', 'A opened a DM with B');
  const roomId = dm.json.room.id;

  const sent = await act(a.cookie, { t: 'msg', room: roomId, text: 'Hello B' });
  assert(sent.json.ok && sent.json.msg.text === 'Hello B', 'A sent a plain text message');
  const hist = await act(b.cookie, { t: 'history', room: roomId });
  assert(hist.json.list.some(m => m.text === 'Hello B'), 'B sees the message in history');

  const strangerHist = await act(c.cookie, { t: 'history', room: roomId });
  assert(!strangerHist.json.ok, 'a non-member cannot read the room history');

  const group = await act(a.cookie, { t: 'new_group', name: 'Test Group ' + n, members: [bName, cName] });
  assert(group.json.ok && group.json.room.members.length === 3, 'A created a group with B and C');
  const groupMsg = await act(b.cookie, { t: 'msg', room: group.json.room.id, text: 'hi all' });
  assert(groupMsg.json.ok, 'B can post in the group');

  // ---------------- wallet ----------------
  const bal0 = (await act(a.cookie, { t: 'whoami' }), null);
  const smallPay = await act(a.cookie, { t: 'send_money', to: bName, cents: 500 });
  assert(smallPay.json.ok, 'A sent B R5 (below the PIN threshold) with no PIN set');

  const bigPayNoPin = await act(a.cookie, { t: 'send_money', to: bName, cents: 25000 });
  assert(!bigPayNoPin.json.ok, 'a payment at/above the PIN threshold is rejected with no PIN set');

  const setPin = await act(a.cookie, { t: 'set_pin', pin: '1234' });
  assert(setPin.json.ok, 'A set a payment PIN');
  const wrongPin = await act(a.cookie, { t: 'send_money', to: bName, cents: 25000, pin: '0000' });
  assert(!wrongPin.json.ok, 'a wrong PIN is rejected');
  const bigPayOkPin = await act(a.cookie, { t: 'send_money', to: bName, cents: 25000, pin: '1234' });
  assert(bigPayOkPin.json.ok, 'the correct PIN lets the large payment through');

  const overDaily = await act(a.cookie, { t: 'send_money', to: bName, cents: 600000, pin: '1234' });
  assert(!overDaily.json.ok, 'a single payment over the daily limit is rejected');

  const selfPay = await act(a.cookie, { t: 'send_money', to: aName, cents: 100 });
  assert(!selfPay.json.ok, 'a user cannot pay themselves');

  srv.kill();
  console.log('ALL CORE TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
