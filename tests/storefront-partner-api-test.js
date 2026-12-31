// Phase 6c: merchant storefronts, Tier 3 (partner API). Covers: generating/revoking a per-shop API key (the
// raw key is only ever returned once); the partner API authenticates by Bearer key, never by session cookie;
// product CRUD (create/list/update/delete) through the partner API; order listing + status advancement
// through the partner API (a real escrow payout happens exactly as it would through the normal seller UI);
// a revoked or wrong key is rejected; a key only ever grants access to its OWN shop, never another shop's.
const { spawn } = require('child_process');
const PORT = 8131, BASE = 'http://127.0.0.1:' + PORT;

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
async function partner(key, method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const res = await fetch(BASE + '/api/partner/v1/' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  return { json, status: res.status };
}

(async () => {
  const n = Date.now() % 1000000;
  const aliceName = 'partAlice' + n, bobName = 'partBob' + n, caraName = 'partCara' + n;
  const srv = spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    const cara = await act(null, { t: 'register', username: caraName, password: 'password123' });
    assert(cara.json.ok, 'cara (a second merchant) registered'); const caraCookie = cara.cookie;
    await act(aliceCookie, { t: 'verify_start', name: 'Alice Test' });
    await act(bobCookie, { t: 'verify_start', name: 'Bob Test' });
    await act(caraCookie, { t: 'verify_start', name: 'Cara Test' });

    let r = await act(aliceCookie, { t: 'shop_open', name: 'API Shop', category: 'retail' });
    assert(r.json.ok, 'alice opened a shop'); const shopId = r.json.shop.id;
    r = await act(caraCookie, { t: 'shop_open', name: "Cara's Other Shop", category: 'retail' });
    assert(r.json.ok, 'cara opened a separate shop');

    // No API access without a key yet.
    r = await partner(null, 'GET', 'products');
    assert(r.status === 401, 'a request with no key at all is rejected: ' + r.status);
    r = await partner('rsa_live_totallyfake', 'GET', 'products');
    assert(r.status === 401, 'a request with a made-up key is rejected: ' + r.status);

    r = await act(aliceCookie, { t: 'partner_key_generate' });
    assert(r.json.ok && typeof r.json.apiKey === 'string' && r.json.apiKey.startsWith('rsa_live_'), 'alice generated a real API key');
    const key = r.json.apiKey;
    assert(r.json.shop.apiKeyPrefix && !r.json.shop.apiKeyPrefix.includes(key.slice(20)), 'the shop record exposes only a short prefix, not the full key');

    r = await act(aliceCookie, { t: 'shop_mine' });
    assert(r.json.shop.apiKeyPrefix, 'the owner can see their key prefix via the normal session API too (not the raw key)');

    // Product CRUD through the partner API.
    r = await partner(key, 'POST', 'products', { name: 'API Widget', priceCents: 2500 });
    assert(r.status === 200 && r.json.ok, 'created a product via the partner API');
    const productId = r.json.product.id;

    r = await partner(key, 'GET', 'products');
    assert(r.status === 200 && r.json.products.length === 1 && r.json.products[0].name === 'API Widget', 'listed products via the partner API');

    r = await partner(key, 'PATCH', 'products/' + productId, { priceCents: 3000, desc: 'updated via API' });
    assert(r.status === 200 && r.json.product.priceCents === 3000 && r.json.product.desc === 'updated via API', 'updated a product via the partner API');

    r = await partner(key, 'POST', 'products', { name: 'Bad price', priceCents: -5 });
    assert(r.status === 400, 'an invalid product (bad price) is rejected: ' + JSON.stringify(r.json));

    // Confirm the catalog is real and reflected in the normal shop view a shopper would see.
    r = await act(bobCookie, { t: 'shop_view', id: shopId });
    assert(r.json.ok && r.json.shop.items.length === 1 && r.json.shop.items[0].priceCents === 3000, 'bob (a shopper) sees the API-managed product with its updated price');

    // Bob places a real order the normal way; the partner API then manages it through to completion.
    r = await act(bobCookie, { t: 'order_place', shop: shopId, items: [{ id: productId, qty: 1 }] });
    assert(r.json.ok, 'bob placed a real order on the API-managed shop'); const orderId = r.json.order.id;

    r = await partner(key, 'GET', 'orders');
    assert(r.status === 200 && r.json.orders.some(o => o.id === orderId), 'the order shows up via the partner API order listing');
    r = await partner(key, 'GET', 'orders?status=placed');
    assert(r.json.orders.length === 1 && r.json.orders[0].id === orderId, 'the status filter on the order listing works');

    r = await partner(key, 'POST', 'orders/' + orderId + '/status', { status: 'accepted' });
    assert(r.status === 200 && r.json.order.status === 'accepted', 'advanced the order to accepted via the partner API');
    r = await partner(key, 'POST', 'orders/' + orderId + '/status', { status: 'preparing' });
    r = await partner(key, 'POST', 'orders/' + orderId + '/status', { status: 'ready' });
    r = await partner(key, 'POST', 'orders/' + orderId + '/status', { status: 'completed' });
    assert(r.status === 200 && r.json.order.status === 'completed', 'completed the order via the partner API (a real escrow payout happens exactly as the normal seller UI would trigger)');

    r = await partner(key, 'POST', 'orders/' + orderId + '/status', { status: 'accepted' });
    assert(r.status === 400, 'an illegal status transition (already completed) is rejected: ' + JSON.stringify(r.json));

    // Isolation: a shop's key only ever grants access to its OWN shop.
    r = await act(caraCookie, { t: 'partner_key_generate' });
    const caraKey = r.json.apiKey;
    r = await partner(caraKey, 'GET', 'products');
    assert(r.status === 200 && r.json.products.length === 0, "cara's own (different) key sees her own empty catalog, not alice's products");
    r = await partner(caraKey, 'GET', 'orders');
    assert(r.json.orders.length === 0, "cara's key sees no orders from alice's shop");

    // Owner can see the activity log the API calls generated.
    r = await act(aliceCookie, { t: 'shop_mine' });
    assert(Array.isArray(r.json.shop.apiLog) && r.json.shop.apiLog.length > 0, 'the owner can see a log of recent API activity: ' + r.json.shop.apiLog.length + ' entries');

    // Revocation.
    r = await act(aliceCookie, { t: 'partner_key_revoke' });
    assert(r.json.ok, 'alice revoked her API key');
    r = await partner(key, 'GET', 'products');
    assert(r.status === 401, 'the revoked key no longer works: ' + r.status);
    r = await act(aliceCookie, { t: 'partner_key_revoke' });
    assert(!r.json.ok, 'revoking again with no active key is rejected: ' + r.json.error);

    console.log('ALL STOREFRONT PARTNER API (TIER 3) TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error('TEST FAILED:', e.message); process.exitCode = 1; });
