// Phase 4c: 1:1 call signaling. This server only relays WebRTC SDP offer/answer + ICE candidates between
// the two peers over the existing SSE channel - actual audio/video is peer-to-peer WebRTC, never routed
// through this server, so these tests exercise the signaling state machine (calls_active is used as a
// poll-able proxy for what would otherwise only arrive over SSE) rather than real media.
const { spawn } = require('child_process');
const PORT = 8114, BASE = 'http://127.0.0.1:' + PORT;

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
  const aName = 'callA' + n, bName = 'callB' + n, cName = 'callC' + n;
  const srv = startServer();
  await sleep(500);

  let a = await act(null, { t: 'register', username: aName, password: 'password123' });
  let b = await act(null, { t: 'register', username: bName, password: 'password123' });
  let c = await act(null, { t: 'register', username: cName, password: 'password123' });
  assert(a.json.ok && b.json.ok && c.json.ok, 'three users registered');

  await act(a.cookie, { t: 'friend_request', to: bName });
  await act(b.cookie, { t: 'friend_accept', from: aName });
  const dm = await act(a.cookie, { t: 'open_dm', who: bName });
  const roomId = dm.json.room.id;

  const noActive = await act(a.cookie, { t: 'calls_active' });
  assert(noActive.json.ok && noActive.json.call === null, 'A has no active call before anything happens');

  const noSdp = await act(a.cookie, { t: 'call_invite', room: roomId, media: 'audio' });
  assert(!noSdp.json.ok, 'inviting without an SDP offer is rejected');

  const groupRoomAttempt = await act(a.cookie, { t: 'new_group', name: 'G', members: [bName] });
  const callOnGroup = await act(a.cookie, { t: 'call_invite', room: groupRoomAttempt.json.room.id, sdp: 'fake-sdp', media: 'audio' });
  assert(!callOnGroup.json.ok, 'calls are rejected on a group room (1:1 only for now)');

  const invite = await act(a.cookie, { t: 'call_invite', room: roomId, sdp: 'fake-offer-sdp', media: 'video' });
  assert(invite.json.ok && invite.json.callId, 'A invited B to a video call');
  const callId = invite.json.callId;

  const activeA = await act(a.cookie, { t: 'calls_active' });
  assert(activeA.json.call && activeA.json.call.status === 'ringing' && activeA.json.call.media === 'video', 'A sees the call as ringing');
  const activeB = await act(b.cookie, { t: 'calls_active' });
  assert(activeB.json.call && activeB.json.call.id === callId, 'B also sees the same ringing call');

  const secondInviteWhileRinging = await act(a.cookie, { t: 'call_invite', room: roomId, sdp: 'x', media: 'audio' });
  assert(!secondInviteWhileRinging.json.ok, 'A cannot start a second call while already in one');

  const strangerAnswer = await act(c.cookie, { t: 'call_answer', callId, sdp: 'fake-answer' });
  assert(!strangerAnswer.json.ok, 'a user who is not the callee cannot answer the call');

  const noSdpAnswer = await act(b.cookie, { t: 'call_answer', callId });
  assert(!noSdpAnswer.json.ok, 'answering without an SDP answer is rejected');

  const answer = await act(b.cookie, { t: 'call_answer', callId, sdp: 'fake-answer-sdp' });
  assert(answer.json.ok, 'B answered the call');
  const activeAfterAnswer = await act(a.cookie, { t: 'calls_active' });
  assert(activeAfterAnswer.json.call.status === 'active', 'the call is now active after B answered');

  const ice = await act(a.cookie, { t: 'call_ice', callId, candidate: { fake: 'candidate' } });
  assert(ice.json.ok, 'A sent an ICE candidate');
  const iceByStranger = await act(c.cookie, { t: 'call_ice', callId, candidate: {} });
  assert(!iceByStranger.json.ok, 'a stranger cannot send ICE candidates into someone else\'s call');

  const endByStranger = await act(c.cookie, { t: 'call_end', callId });
  assert(!endByStranger.json.ok, 'a stranger cannot end someone else\'s call');
  const end = await act(b.cookie, { t: 'call_end', callId });
  assert(end.json.ok, 'B ended the call');
  const activeAfterEnd = await act(a.cookie, { t: 'calls_active' });
  assert(activeAfterEnd.json.call === null, 'the call no longer shows as active for A after it ended');

  // ---------------- decline path ----------------
  const invite2 = await act(a.cookie, { t: 'call_invite', room: roomId, sdp: 'offer2', media: 'audio' });
  const callId2 = invite2.json.callId;
  const decline = await act(b.cookie, { t: 'call_decline', callId: callId2 });
  assert(decline.json.ok, 'B declined the second call');
  const activeAfterDecline = await act(a.cookie, { t: 'calls_active' });
  assert(activeAfterDecline.json.call === null, 'the call no longer shows as active after being declined');

  // ---------------- blocked ----------------
  await act(a.cookie, { t: 'block', who: bName });
  const invite3 = await act(a.cookie, { t: 'call_invite', room: roomId, sdp: 'offer3', media: 'audio' });
  assert(!invite3.json.ok, 'A cannot call B after blocking them');
  await act(a.cookie, { t: 'unblock', who: bName });

  srv.kill();
  console.log('ALL CALL TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
