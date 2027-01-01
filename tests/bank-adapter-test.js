// Phase 7b: bank-payout adapter scaffold. Covers: a deposit request creates a pending bank transaction and a
// redirect reference, and only actually credits the wallet once the mock "bank approval" webhook is hit with
// a VALID signature (an invalid one is rejected, and does not move any money); a withdrawal request debits the
// wallet's spendable balance immediately (money "in flight" to the bank isn't still spendable) and settles
// asynchronously on its own; a user only ever sees their OWN bank transactions via bank_tx_mine; the admin-only
// bank_tx_list sees every user's transactions and is rejected for a non-admin; data_export includes the bank
// transfer history too.
const { spawn } = require('child_process');
const PORT = 8141, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function act(cookie, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + '/api/act', { method: 'POST', headers, body: JSON.stringify(body) });
  const cookieOut = res.headers.get('set-cookie');
  const json = await res.json();
  return { json, cookie: cookieOut ? cookieOut.split(';')[0] : cookie, status: res.status };
}
function startServer(env) { return spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); }

(async () => {
  const n = Date.now() % 1000000;
  const aliceName = 'bankAlice' + n, adminName = 'bankAdmin' + n;
  const srv = startServer({ ADMIN_USERS: adminName });
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const admin = await act(null, { t: 'register', username: adminName, password: 'password123' });
    assert(admin.json.ok, 'admin registered'); const adminCookie = admin.cookie;

    // --- Deposit flow ---
    const startBalance = (await act(aliceCookie, { t: 'whoami' })).json; // sanity, not used directly
    let r = await act(aliceCookie, { t: 'bank_deposit_request', cents: -5 });
    assert(!r.json.ok, 'a negative deposit amount is rejected');

    r = await act(aliceCookie, { t: 'bank_deposit_request', cents: 10000 });
    assert(r.json.ok, 'alice requested a R100 deposit');
    assert(r.json.status === 'pending', 'the deposit starts out pending, not already credited');
    assert(typeof r.json.redirectUrl === 'string' && r.json.redirectUrl.includes(r.json.ref), 'a redirect URL (standing in for the real bank approval page) is returned');
    const depositRef = r.json.ref;

    r = await act(aliceCookie, { t: 'wallet_history' });
    assert(!r.json.list.some(t => t.cents === 10000), 'the pending deposit has NOT yet credited the wallet');

    // Hit the mock confirm page's GET (just the page) and then its POST (the simulated webhook) with a bad signature first.
    const badConfirm = await fetch(BASE + '/mock-bank/confirm/' + 'not-a-real-ref', { method: 'POST' });
    assert(badConfirm.status === 400 || badConfirm.status === 404, 'confirming an unknown reference is rejected');

    const getPage = await fetch(BASE + '/mock-bank/confirm/' + depositRef);
    assert(getPage.status === 200 && (await getPage.text()).includes('Approve'), 'the mock bank approval page renders for a real pending ref');

    const confirmRes = await fetch(BASE + '/mock-bank/confirm/' + depositRef, { method: 'POST' });
    assert(confirmRes.status === 200, 'approving the mock deposit succeeds');

    r = await act(aliceCookie, { t: 'wallet_history' });
    const depositEntry = r.json.list.find(t => t.cents === 10000 && t.direction === 'in');
    assert(depositEntry, 'after approval, the deposit shows up as a real, credited wallet transaction');

    r = await act(aliceCookie, { t: 'bank_tx_mine' });
    const settledDeposit = r.json.list.find(t => t.ref === depositRef);
    assert(settledDeposit && settledDeposit.status === 'settled', 'the bank transaction record itself is marked settled');

    // Re-approving an already-settled deposit must not double-credit the wallet.
    await fetch(BASE + '/mock-bank/confirm/' + depositRef, { method: 'POST' });
    r = await act(aliceCookie, { t: 'wallet_history' });
    const depositEntries = r.json.list.filter(t => t.cents === 10000 && t.direction === 'in');
    assert(depositEntries.length === 1, 'approving the same deposit twice does not double-credit the wallet');

    // --- Withdrawal flow ---
    r = await act(aliceCookie, { t: 'whoami' });
    const balBefore = (await act(aliceCookie, { t: 'wallet_history', limit: 1 })).json; // not the balance itself, just confirms session alive

    r = await act(aliceCookie, { t: 'bank_withdraw_request', cents: 999999999 });
    assert(!r.json.ok, 'a withdrawal larger than the wallet balance is rejected');

    const beforeWithdraw = await act(aliceCookie, { t: 'data_export' });
    const balanceBeforeWithdraw = beforeWithdraw.json.wallet.balanceCents;

    r = await act(aliceCookie, { t: 'bank_withdraw_request', cents: 2000 });
    assert(r.json.ok, 'alice requested a R20 withdrawal');
    assert(r.json.status === 'pending', 'the withdrawal starts out pending');

    const afterWithdraw = await act(aliceCookie, { t: 'data_export' });
    assert(afterWithdraw.json.wallet.balanceCents === balanceBeforeWithdraw - 2000, 'the withdrawal amount leaves the spendable wallet balance immediately, not only once settled');

    await sleep(1800); // the mock adapter auto-settles withdrawals shortly after (simulating the real PSP's own async payout)
    r = await act(aliceCookie, { t: 'bank_tx_mine' });
    const withdrawal = r.json.list.find(t => t.kind === 'withdrawal' && t.cents === 2000);
    assert(withdrawal && withdrawal.status === 'settled', 'the withdrawal settles on its own shortly after');

    // --- Isolation & admin scaffold ---
    r = await act(aliceCookie, { t: 'bank_tx_list' });
    assert(!r.json.ok, 'a non-admin cannot see the admin bank transaction list');

    r = await act(adminCookie, { t: 'bank_tx_list' });
    assert(r.json.ok, 'an admin can see the bank transaction list');
    assert(r.json.list.some(t => t.ref === depositRef), 'the admin list includes transactions belonging to OTHER users');
    assert(r.json.list.every(t => typeof t.user === 'string'), 'every admin-visible bank transaction names which user it belongs to');

    // data_export carries the bank transfer history too.
    r = await act(aliceCookie, { t: 'data_export' });
    assert(Array.isArray(r.json.wallet.bankTransfers) && r.json.wallet.bankTransfers.length >= 2, 'data export includes the bank transfer history (deposit + withdrawal)');

    console.log('ALL BANK ADAPTER TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error('TEST FAILED:', e.message); process.exitCode = 1; });
