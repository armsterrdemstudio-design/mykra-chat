// Phase 6b: merchant storefronts, Tier 2 (sandboxed custom HTML/JS). Covers: switching tiers; a starter page
// is seeded automatically the first time a shop goes custom (never a blank page); saving custom HTML/JS;
// the size cap is enforced; shop_view only includes customHtml when the shop is actually on tier 2 (keeps
// template-tier payloads small, and avoids shipping unused/stale code to shoppers); switching back to tier 1
// does not delete the saved custom code (it is just not rendered); non-owner isolation.
const { spawn } = require('child_process');
const PORT = 8129, BASE = 'http://127.0.0.1:' + PORT;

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

(async () => {
  const n = Date.now() % 1000000;
  const aliceName = 'custAlice' + n, bobName = 'custBob' + n;
  const srv = spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    await act(aliceCookie, { t: 'verify_start', name: 'Alice Test' });
    await act(bobCookie, { t: 'verify_start', name: 'Bob Test' });

    let r = await act(aliceCookie, { t: 'shop_open', name: "Alice's Code Shop", category: 'retail' });
    assert(r.json.ok, 'alice opened a shop'); const shopId = r.json.shop.id;
    assert(r.json.shop.tier === 'template', 'new shop starts on tier 1 (template): ' + r.json.shop.tier);
    assert(r.json.shop.customHtml === undefined, 'template-tier shop_open response omits customHtml entirely');

    r = await act(aliceCookie, { t: 'item_add', name: 'Widget', priceCents: 1999 });
    assert(r.json.ok, 'alice added an item');

    // Switching to tier 2 seeds a real, non-empty starter page automatically - never a blank storefront.
    r = await act(aliceCookie, { t: 'shop_set_tier', tier: 'custom' });
    assert(r.json.ok, 'alice switched her shop to tier 2 (custom)');
    assert(r.json.shop.tier === 'custom', 'shop tier is now custom');
    assert(typeof r.json.shop.customHtml === 'string' && r.json.shop.customHtml.length > 50, 'a non-trivial starter page was seeded: ' + r.json.shop.customHtml.length + ' chars');
    assert(/RSAStorefront/.test(r.json.shop.customHtml), 'starter page uses the RSAStorefront bridge SDK');
    const starter = r.json.shop.customHtml;

    // Save custom HTML.
    const myHtml = '<html><body><h1>My Own Store</h1><script>RSAStorefront.getCatalog().then(x => x);</script></body></html>';
    r = await act(aliceCookie, { t: 'shop_set_custom_html', html: myHtml });
    assert(r.json.ok, 'alice saved her own custom HTML');
    assert(r.json.shop.customHtml === myHtml, 'the saved HTML is returned back exactly as given');

    // Size cap enforcement.
    const tooBig = '<html>' + 'x'.repeat(70000) + '</html>';
    r = await act(aliceCookie, { t: 'shop_set_custom_html', html: tooBig });
    assert(!r.json.ok, 'a storefront page over the size cap is rejected: ' + r.json.error);

    // shop_view shows customHtml to a shopper only while the shop is actually on tier 2.
    r = await act(bobCookie, { t: 'shop_view', id: shopId });
    assert(r.json.ok, 'bob (a shopper) can view the shop');
    assert(r.json.shop.customHtml === myHtml, 'bob sees the merchant\'s real custom HTML (it is public front-end code, like any website\'s)');
    assert(Array.isArray(r.json.shop.items) && r.json.shop.items.length === 1, 'bob still sees the real catalog alongside the custom HTML');

    // Switching back to tier 1 does not delete the saved custom code - just stops rendering it.
    r = await act(aliceCookie, { t: 'shop_set_tier', tier: 'template' });
    assert(r.json.ok && r.json.shop.tier === 'template', 'alice switched back to tier 1');
    assert(r.json.shop.customHtml === undefined, 'tier 1 shop_view omits customHtml from the payload (not rendered), even though it is still saved server-side');
    r = await act(aliceCookie, { t: 'shop_set_tier', tier: 'custom' });
    assert(r.json.ok && r.json.shop.customHtml === myHtml, 'switching back to tier 2 restores the PREVIOUSLY SAVED custom HTML, not a fresh starter page: ' + (r.json.shop.customHtml === starter ? 'got starter instead (BUG)' : 'got saved HTML correctly'));

    // Non-owner isolation: bob cannot change alice's storefront code or tier.
    r = await act(bobCookie, { t: 'shop_set_custom_html', html: '<html>bob was here</html>' });
    assert(!r.json.ok, 'bob cannot save custom HTML without his own shop: ' + r.json.error);
    r = await act(bobCookie, { t: 'shop_set_tier', tier: 'custom' });
    assert(!r.json.ok, 'bob cannot change a storefront tier without his own shop: ' + r.json.error);

    // Invalid tier value is rejected outright.
    r = await act(aliceCookie, { t: 'shop_set_tier', tier: 'nonsense' });
    assert(!r.json.ok, 'an invalid storefront tier is rejected: ' + r.json.error);

    console.log('ALL STOREFRONT CUSTOM (TIER 2) TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error('TEST FAILED:', e.message); process.exitCode = 1; });
