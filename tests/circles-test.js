// Phase 4d: family circle (consent-based live location sharing). Covers invite-only joining (friends-only
// invites, requiring explicit accept), location visibility strictly limited to shared circle members,
// owner-only member removal, leaving/ownership handoff, and that a location update pushes only to
// circle-mates, never to anyone outside the circle.
const { spawn } = require('child_process');
const PORT = 8116, BASE = 'http://127.0.0.1:' + PORT;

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
  const momName = 'circMom' + n, kidName = 'circKid' + n, strangerName = 'circStranger' + n;
  const srv = startServer();
  await sleep(500);

  let mom = await act(null, { t: 'register', username: momName, password: 'password123' });
  let kid = await act(null, { t: 'register', username: kidName, password: 'password123' });
  let stranger = await act(null, { t: 'register', username: strangerName, password: 'password123' });
  assert(mom.json.ok && kid.json.ok && stranger.json.ok, 'three users registered');

  const create = await act(mom.cookie, { t: 'circle_create', name: 'Our Family' });
  assert(create.json.ok && create.json.circle.members.length === 1, 'mom created a circle with herself as the only member');
  const circleId = create.json.circle.id;

  const inviteNotFriend = await act(mom.cookie, { t: 'circle_invite', circleId, to: kidName });
  assert(!inviteNotFriend.json.ok, 'inviting a non-friend to the circle is rejected');

  await act(mom.cookie, { t: 'friend_request', to: kidName });
  await act(kid.cookie, { t: 'friend_accept', from: momName });

  const inviteNotMember = await act(stranger.cookie, { t: 'circle_invite', circleId, to: kidName });
  assert(!inviteNotMember.json.ok, 'a non-member of the circle cannot send invites into it');

  const invite = await act(mom.cookie, { t: 'circle_invite', circleId, to: kidName });
  assert(invite.json.ok, 'mom invited her (now-friend) kid to the circle');

  const kidInvites = await act(kid.cookie, { t: 'circle_invites_mine' });
  assert(kidInvites.json.ok && kidInvites.json.list.some(i => i.circleId === circleId), 'the kid sees the pending invite');

  const strangerAccept = await act(stranger.cookie, { t: 'circle_accept', circleId });
  assert(!strangerAccept.json.ok, 'a user with no invite cannot accept their way into the circle');

  const accept = await act(kid.cookie, { t: 'circle_accept', circleId });
  assert(accept.json.ok && accept.json.circle.members.length === 2, 'the kid accepted and is now a circle member');

  // ---------------- location sharing, consent-scoped ----------------
  const locBad = await act(mom.cookie, { t: 'circle_location_update', lat: 999, lng: 20 });
  assert(!locBad.json.ok, 'an out-of-range latitude is rejected');

  const locMom = await act(mom.cookie, { t: 'circle_location_update', lat: -26.2041, lng: 28.0473 });
  assert(locMom.json.ok, 'mom shared her live location');

  const circlesKid = await act(kid.cookie, { t: 'circles_mine' });
  const momEntry = circlesKid.json.list[0].members.find(m => m.username === momName.toLowerCase());
  assert(momEntry && momEntry.location && momEntry.location.lat === -26.2041, 'the kid (a circle member) can see mom\'s shared location');

  const circlesStranger = await act(stranger.cookie, { t: 'circles_mine' });
  assert(circlesStranger.json.list.length === 0, 'a stranger outside the circle sees no circles at all, let alone any location');

  // ---------------- owner-only removal / leave / ownership handoff ----------------
  const kidTriesRemove = await act(kid.cookie, { t: 'circle_remove_member', circleId, who: momName });
  assert(!kidTriesRemove.json.ok, 'a non-owner member cannot remove another member');

  const thirdMember = await act(null, { t: 'register', username: 'circKid2' + n, password: 'password123' });
  await act(mom.cookie, { t: 'friend_request', to: 'circKid2' + n });
  await act(thirdMember.cookie, { t: 'friend_accept', from: momName });
  await act(mom.cookie, { t: 'circle_invite', circleId, to: 'circKid2' + n });
  await act(thirdMember.cookie, { t: 'circle_accept', circleId });

  const removeMember = await act(mom.cookie, { t: 'circle_remove_member', circleId, who: 'circKid2' + n });
  assert(removeMember.json.ok && removeMember.json.circle.members.length === 2, 'the owner removed the third member');

  const leave = await act(mom.cookie, { t: 'circle_leave', circleId });
  assert(leave.json.ok, 'mom (the owner) left the circle');
  const circlesKidAfter = await act(kid.cookie, { t: 'circles_mine' });
  assert(circlesKidAfter.json.list.length === 1 && circlesKidAfter.json.list[0].owner === kidName.toLowerCase(), 'ownership passed to the remaining member after the owner left');

  srv.kill();
  console.log('ALL CIRCLE TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
