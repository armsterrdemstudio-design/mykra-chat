// Phase 4e: live streaming. Friends-only for now (same social-graph-gated model as status/circle). The
// server only relays WebRTC signaling between the streamer and each viewer (a mesh: one peer connection
// per viewer) - it never routes audio/video itself, so these tests exercise the signaling/membership state
// machine via stream_join/leave/signal rather than real media (covered by the Playwright smoke test).
const { spawn } = require('child_process');
const PORT = 8118, BASE = 'http://127.0.0.1:' + PORT;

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
  const streamerName = 'lsStreamer' + n, viewerName = 'lsViewer' + n, strangerName = 'lsStranger' + n;
  const srv = startServer();
  await sleep(500);

  let streamer = await act(null, { t: 'register', username: streamerName, password: 'password123' });
  let viewer = await act(null, { t: 'register', username: viewerName, password: 'password123' });
  let stranger = await act(null, { t: 'register', username: strangerName, password: 'password123' });
  assert(streamer.json.ok && viewer.json.ok && stranger.json.ok, 'three users registered');

  await act(streamer.cookie, { t: 'friend_request', to: viewerName });
  await act(viewer.cookie, { t: 'friend_accept', from: streamerName });

  const noFriendList = await act(stranger.cookie, { t: 'streams_live' });
  assert(noFriendList.json.ok && noFriendList.json.list.length === 0, 'a stranger sees no live streams before anything starts');

  const start = await act(streamer.cookie, { t: 'stream_start', title: 'My first stream' });
  assert(start.json.ok && start.json.stream.viewerCount === 0, 'streamer went live');
  const streamId = start.json.stream.id;

  const secondStart = await act(streamer.cookie, { t: 'stream_start', title: 'Another one' });
  assert(!secondStart.json.ok, 'a user cannot start a second stream while already live');

  const friendList = await act(viewer.cookie, { t: 'streams_live' });
  assert(friendList.json.ok && friendList.json.list.some(s => s.id === streamId), 'the friend sees the live stream in their list');

  const strangerList = await act(stranger.cookie, { t: 'streams_live' });
  assert(!strangerList.json.list.some(s => s.id === streamId), 'a non-friend does not see the stream in their list');

  const strangerJoin = await act(stranger.cookie, { t: 'stream_join', streamId });
  assert(!strangerJoin.json.ok, 'a non-friend cannot join the stream even knowing its id');

  const ownerJoinsOwn = await act(streamer.cookie, { t: 'stream_join', streamId });
  assert(!ownerJoinsOwn.json.ok, 'the streamer cannot join their own stream as a viewer');

  const join = await act(viewer.cookie, { t: 'stream_join', streamId });
  assert(join.json.ok && join.json.stream.viewerCount === 1, 'the friend joined as a viewer');

  // ---------------- signaling relay ----------------
  const strangerSignal = await act(stranger.cookie, { t: 'stream_signal', streamId, to: streamerName, data: { type: 'offer' } });
  assert(!strangerSignal.json.ok, 'a non-viewer cannot send signaling into the stream');

  const ownerToViewer = await act(streamer.cookie, { t: 'stream_signal', streamId, to: viewerName, data: { type: 'offer', sdp: 'fake' } });
  assert(ownerToViewer.json.ok, 'the streamer can send a signaling message to a current viewer');

  const viewerToOwner = await act(viewer.cookie, { t: 'stream_signal', streamId, to: streamerName, data: { type: 'answer', sdp: 'fake' } });
  assert(viewerToOwner.json.ok, 'the viewer can send a signaling message back to the streamer');

  const viewerToStranger = await act(viewer.cookie, { t: 'stream_signal', streamId, to: strangerName, data: {} });
  assert(!viewerToStranger.json.ok, 'a viewer cannot send signaling to someone who is not the stream owner');

  // ---------------- leave / stop ----------------
  const leave = await act(viewer.cookie, { t: 'stream_leave', streamId });
  assert(leave.json.ok, 'the viewer left the stream');
  const afterLeaveStart = await act(streamer.cookie, { t: 'stream_start', title: 'should fail, still own the old stream' });
  assert(!afterLeaveStart.json.ok, 'the streamer is still considered live after a viewer leaves (their own stream is unaffected)');

  const stop = await act(streamer.cookie, { t: 'stream_stop' });
  assert(stop.json.ok, 'the streamer stopped the stream');
  const listAfterStop = await act(viewer.cookie, { t: 'streams_live' });
  assert(!listAfterStop.json.list.some(s => s.id === streamId), 'the stream no longer appears in the list after stopping');

  const joinAfterStop = await act(viewer.cookie, { t: 'stream_join', streamId });
  assert(!joinAfterStop.json.ok, 'joining a stopped stream is rejected');

  const restart = await act(streamer.cookie, { t: 'stream_start', title: 'Back again' });
  assert(restart.json.ok, 'the streamer can start a new stream after stopping the old one');

  srv.kill();
  console.log('ALL LIVESTREAM TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
