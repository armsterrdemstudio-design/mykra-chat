// Phase 4a: stickers in chat. No real GIF search is reachable from this sandbox (outbound network is
// allow-listed to package registries only), so this ships a small built-in emoji sticker pack instead of
// faking a GIF API. Covers the catalog, sending a valid sticker, rejecting unknown ids, membership/rate
// gating reuse (same as msg), and that sticker messages show up correctly in room history.
const { spawn } = require('child_process');
const PORT = 8110, BASE = 'http://127.0.0.1:' + PORT;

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
  const aName = 'stickA' + n, bName = 'stickB' + n, cName = 'stickC' + n;
  const srv = startServer();
  await sleep(500);

  let a = await act(null, { t: 'register', username: aName, password: 'password123' });
  let b = await act(null, { t: 'register', username: bName, password: 'password123' });
  let c = await act(null, { t: 'register', username: cName, password: 'password123' });
  assert(a.json.ok && b.json.ok && c.json.ok, 'three users registered');

  const list = await act(a.cookie, { t: 'stickers_list' });
  assert(list.json.ok && list.json.list.length >= 10, 'sticker catalog has at least 10 stickers');
  assert(list.json.list.every(s => s.id && s.emoji && s.label), 'every catalog entry has id, emoji and label');
  const validId = list.json.list[0].id;

  await act(a.cookie, { t: 'friend_request', to: bName });
  await act(b.cookie, { t: 'friend_accept', from: aName });
  const dm = await act(a.cookie, { t: 'open_dm', who: bName });
  const roomId = dm.json.room.id;

  const noRoom = await act(a.cookie, { t: 'msg_sticker', room: 'nope', stickerId: validId });
  assert(!noRoom.json.ok, 'sending a sticker to a non-existent room is rejected');

  const strangerSend = await act(c.cookie, { t: 'msg_sticker', room: roomId, stickerId: validId });
  assert(!strangerSend.json.ok, 'a non-member cannot send a sticker into the room');

  const badId = await act(a.cookie, { t: 'msg_sticker', room: roomId, stickerId: 'totally-not-a-real-sticker' });
  assert(!badId.json.ok, 'an unknown sticker id is rejected');

  const send = await act(a.cookie, { t: 'msg_sticker', room: roomId, stickerId: validId });
  assert(send.json.ok && send.json.msg.type === 'sticker' && send.json.msg.stickerId === validId, 'A sent a valid sticker into the DM');

  const hist = await act(b.cookie, { t: 'history', room: roomId });
  assert(hist.json.ok && hist.json.list.some(m => m.type === 'sticker' && m.stickerId === validId), 'B sees the sticker message in room history');

  srv.kill();
  console.log('ALL STICKER TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
