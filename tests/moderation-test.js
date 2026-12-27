// Phase 5b: moderation & reporting. Covers: any user can submit a report (with a reason, about a user,
// message, status, shop, ride or stream), can see their own reports but not others', only an ADMIN_USERS
// account can list all reports / resolve them / suspend or unsuspend a user, and that a suspended user is
// immediately blocked from every action (not just on next login) while still able to see why and log out.
const { spawn } = require('child_process');
const PORT = 8122, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function startServer(adminUser) {
  return spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT), ADMIN_USERS: adminUser }, stdio: ['ignore', 'pipe', 'pipe'] });
}
async function act(cookie, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + '/api/act', { method: 'POST', headers, body: JSON.stringify(body) });
  const cookieOut = res.headers.get('set-cookie');
  const json = await res.json();
  return { json, cookie: cookieOut ? cookieOut.split(';')[0] : cookie, status: res.status };
}

(async () => {
  const n = Date.now() % 1000000;
  const aliceName = 'modAlice' + n, bobName = 'modBob' + n, adminName = 'modAdmin' + n;
  const srv = startServer(adminName);
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    const admin = await act(null, { t: 'register', username: adminName, password: 'password123' });
    assert(admin.json.ok, 'admin registered'); const adminCookie = admin.cookie;

    // Non-admin cannot see the admin queue or resolve/suspend.
    let r = await act(aliceCookie, { t: 'reports_list' });
    assert(!r.json.ok && /authorized/i.test(r.json.error), 'non-admin cannot list all reports: ' + r.json.error);
    r = await act(aliceCookie, { t: 'user_suspend', username: bobName });
    assert(!r.json.ok && /authorized/i.test(r.json.error), 'non-admin cannot suspend a user: ' + r.json.error);

    // Can't report yourself.
    r = await act(aliceCookie, { t: 'report_submit', targetType: 'user', targetId: aliceName, reason: 'spam' });
    assert(!r.json.ok, 'cannot report yourself: ' + r.json.error);

    // Reason is required.
    r = await act(aliceCookie, { t: 'report_submit', targetType: 'user', targetId: bobName, reason: '' });
    assert(!r.json.ok, 'empty reason rejected: ' + r.json.error);

    // Alice reports Bob.
    r = await act(aliceCookie, { t: 'report_submit', targetType: 'user', targetId: bobName, reason: 'harassment', note: 'kept messaging after I asked them to stop' });
    assert(r.json.ok, 'alice reported bob: ' + JSON.stringify(r.json));
    const reportId = r.json.report.id;
    assert(r.json.report.status === 'open', 'new report starts open');

    // Alice sees her own report, Bob does not see it in his own list.
    r = await act(aliceCookie, { t: 'reports_mine' });
    assert(r.json.ok && r.json.list.some(x => x.id === reportId), 'alice sees her own report in reports_mine');
    r = await act(bobCookie, { t: 'reports_mine' });
    assert(r.json.ok && !r.json.list.some(x => x.id === reportId), 'bob does not see alice\'s report about him in his own reports_mine');

    // Admin sees it in the queue.
    r = await act(adminCookie, { t: 'reports_list' });
    assert(r.json.ok && r.json.list.some(x => x.id === reportId), 'admin sees the report in the full queue');

    // Admin resolves it.
    r = await act(adminCookie, { t: 'report_resolve', id: reportId, status: 'actioned', resolution: 'warned the user' });
    assert(r.json.ok && r.json.report.status === 'actioned' && r.json.report.reviewedBy === adminName.toLowerCase(), 'admin resolved the report: ' + JSON.stringify(r.json.report));

    // Invalid resolve status rejected.
    r = await act(adminCookie, { t: 'report_resolve', id: reportId, status: 'nonsense' });
    assert(!r.json.ok, 'invalid resolve status rejected: ' + r.json.error);

    // Admin suspends Bob. Suspension takes effect immediately: his live session is force-closed right away
    // (same mechanism as revoking a device in sessions_revoke), not merely blocked on next login.
    r = await act(bobCookie, { t: 'whoami' });
    assert(r.json.ok && r.json.suspended === false, 'bob not suspended yet');
    r = await act(adminCookie, { t: 'user_suspend', username: bobName });
    assert(r.json.ok, 'admin suspended bob: ' + JSON.stringify(r.json));

    r = await act(bobCookie, { t: 'whoami' });
    assert(!r.json.ok && r.status === 401, 'bob\'s old session was force-closed by the suspension, same as a revoked device: ' + r.status);

    // Bob can still log back in (so he can be told why), but every ordinary action stays blocked while suspended.
    const bobRelogin = await act(null, { t: 'login', username: bobName, password: 'password123' });
    assert(bobRelogin.json.ok, 'bob can still log back in while suspended');
    r = await act(bobRelogin.cookie, { t: 'whoami' });
    assert(r.json.ok && r.json.suspended === true, 'bob sees himself as suspended via whoami after logging back in');
    r = await act(bobRelogin.cookie, { t: 'sessions_mine' });
    assert(!r.json.ok && r.status === 403 && /suspended/i.test(r.json.error), 'bob is blocked from ordinary actions while suspended: ' + r.status + ' ' + r.json.error);
    r = await act(bobRelogin.cookie, { t: 'logout' });
    assert(r.json.ok, 'bob can still log out while suspended');

    // Admin can't suspend themself.
    r = await act(adminCookie, { t: 'user_suspend', username: adminName });
    assert(!r.json.ok, 'admin cannot suspend themself: ' + r.json.error);

    // Unsuspend restores normal access.
    r = await act(adminCookie, { t: 'user_unsuspend', username: bobName });
    assert(r.json.ok, 'admin unsuspended bob');
    const bobAgain = await act(null, { t: 'login', username: bobName, password: 'password123' });
    assert(bobAgain.json.ok, 'bob can log in again after unsuspend');
    r = await act(bobAgain.cookie, { t: 'sessions_mine' });
    assert(r.json.ok, 'bob can act normally again after unsuspend: ' + JSON.stringify(r.json));

    console.log('ALL MODERATION TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
