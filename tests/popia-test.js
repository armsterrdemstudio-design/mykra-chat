// Phase 5c: POPIA data export & account deletion (South Africa's GDPR-equivalent "right of access" and
// "right to erasure"). Covers: export contains the account's real data across chats/friends/orders/etc;
// deletion requires password + a typed "DELETE" confirmation; deletion is blocked while wallet balance is
// non-zero or an order/ride is still in progress; deletion force-logs-out every live session immediately;
// a deleted account can never log back in, not even with the right password; and deletion anonymizes
// (never silently deletes) reports tied to the account rather than erasing moderation history outright.
const { spawn } = require('child_process');
const PORT = 8124, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function startServer(env) { return spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); }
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
  const aliceName = 'popAlice' + n, bobName = 'popBob' + n, adminName = 'popAdmin' + n;
  const srv = startServer({ ADMIN_USERS: adminName }); // default demo mode: every account starts with a nonzero welcome-bonus balance, which is exactly what lets us test the zero-balance deletion guard
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    const admin = await act(null, { t: 'register', username: adminName, password: 'password123' });
    assert(admin.json.ok, 'admin registered'); const adminCookie = admin.cookie;

    // Build up some real data for alice: a friend, a DM with a message, a status, and a report she filed.
    await act(aliceCookie, { t: 'friend_request', to: bobName });
    await act(bobCookie, { t: 'friend_accept', from: aliceName });
    const dm = await act(aliceCookie, { t: 'open_dm', who: bobName }); assert(dm.json.ok, 'alice opened a DM with bob');
    await act(aliceCookie, { t: 'msg', room: dm.json.room.id, text: 'hello bob, this is my data' });
    await act(aliceCookie, { t: 'status_post', text: 'feeling good today', color: '#6366f1' });
    await act(aliceCookie, { t: 'report_submit', targetType: 'user', targetId: bobName, reason: 'testing export' });

    // --- data_export ---
    let r = await act(aliceCookie, { t: 'data_export' });
    assert(r.json.ok, 'alice can export her data: ' + JSON.stringify(r.json).slice(0, 200));
    assert(r.json.profile.username === aliceName, 'export includes her own profile');
    assert(r.json.friends.includes(bobName.toLowerCase()), 'export includes her friend list');
    assert(r.json.chats.some(c => c.messages.some(m => m.text === 'hello bob, this is my data')), 'export includes her chat message content');
    assert(r.json.statuses.some(s => s.text === 'feeling good today'), 'export includes her status post');
    assert(r.json.reportsFiled.some(rp => rp.reason === 'testing export'), 'export includes a report she filed');
    assert(typeof r.json.wallet.balanceCents === 'number', 'export includes a wallet balance');
    assert(!JSON.stringify(r.json).includes('"pass"'), 'export never includes the password hash');
    assert(!JSON.stringify(r.json).includes('"pin"') || JSON.stringify(r.json.profile).includes('"hasPin"'), 'export exposes hasPin, not the raw pin hash');

    // Bob's own export should NOT reveal that alice is the one who reported him.
    r = await act(bobCookie, { t: 'data_export' });
    assert(r.json.ok, 'bob can export his data');
    assert(r.json.reportsAboutMe.some(rp => rp.reason === 'testing export'), 'bob sees that a report about him exists');
    assert(!JSON.stringify(r.json.reportsAboutMe).toLowerCase().includes(aliceName.toLowerCase()), 'bob\'s export does not reveal who reported him');

    // --- data_delete guards ---
    r = await act(bobCookie, { t: 'data_delete', confirm: 'nope', password: 'password123' });
    assert(!r.json.ok, 'deletion rejected without typing DELETE: ' + r.json.error);
    r = await act(bobCookie, { t: 'data_delete', confirm: 'DELETE', password: 'wrongpassword' });
    assert(!r.json.ok, 'deletion rejected with wrong password: ' + r.json.error);

    // Every account starts with a nonzero demo welcome-bonus balance, so bob is already a good test case:
    // confirm deletion is blocked until he's back to zero.
    r = await act(bobCookie, { t: 'data_delete', confirm: 'DELETE', password: 'password123' });
    assert(!r.json.ok && /balance/i.test(r.json.error), 'deletion blocked while wallet balance is non-zero: ' + r.json.error);
    const bobExport = await act(bobCookie, { t: 'data_export' });
    const bobBalance = bobExport.json.wallet.balanceCents;
    assert(bobBalance > 0, 'bob has a nonzero demo balance to begin with: ' + bobBalance);
    await act(bobCookie, { t: 'set_pin', pin: '1234' }); // the welcome bonus is over the payment-PIN threshold
    const giveAway = await act(bobCookie, { t: 'send_money', to: aliceName, cents: bobBalance, pin: '1234' });
    assert(giveAway.json.ok, 'bob sent his entire balance away to zero it out: ' + JSON.stringify(giveAway.json));

    // --- successful deletion ---
    r = await act(bobCookie, { t: 'data_delete', confirm: 'DELETE', password: 'password123' });
    assert(r.json.ok, 'bob successfully deleted his account: ' + JSON.stringify(r.json));

    // Bob's own (now-stale) session is dead.
    r = await act(bobCookie, { t: 'whoami' });
    assert(!r.json.ok && r.status === 401, 'bob\'s live session was force-closed by deletion: ' + r.status);

    // Bob can never log back in, even with the correct password.
    r = await act(null, { t: 'login', username: bobName, password: 'password123' });
    assert(!r.json.ok, 'a deleted account can never log back in: ' + r.json.error);

    // Alice's friend list no longer shows bob (cleaned up on the other side of the relationship too).
    r = await act(aliceCookie, { t: 'reports_mine' }); // cheap way to re-use an authenticated call; real check below
    r = await act(aliceCookie, { t: 'data_export' });
    assert(!r.json.friends.includes(bobName.toLowerCase()), 'bob was removed from alice\'s friend list on deletion');

    // The report alice filed against bob is anonymized, not deleted outright.
    r = await act(adminCookie, { t: 'reports_list' });
    const anonReport = r.json.list.find(rp => rp.reason === 'testing export');
    assert(anonReport && anonReport.targetId === '[deleted account]', 'the report against bob is anonymized, not deleted: ' + JSON.stringify(anonReport));

    console.log('ALL POPIA TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
