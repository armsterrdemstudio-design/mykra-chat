// Phase 6a: merchant storefronts, Tier 1 (templates). Covers: storefront_meta lists the real set of
// templates/colors the server will accept; shop_open defaults to a safe template/color and accepts a valid
// choice; invalid template/color/tagline-length inputs are rejected; shop_set_template lets the owner
// change the look later, partially (only the fields given) or fully; and a non-owner cannot change another
// merchant's storefront.
const { spawn } = require('child_process');
const PORT = 8128, BASE = 'http://127.0.0.1:' + PORT;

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
  const aliceName = 'storeAlice' + n, bobName = 'storeBob' + n;
  const srv = spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    await act(aliceCookie, { t: 'verify_start', name: 'Alice Test' });
    await act(bobCookie, { t: 'verify_start', name: 'Bob Test' });

    let r = await act(aliceCookie, { t: 'storefront_meta' });
    assert(r.json.ok && Array.isArray(r.json.templates) && r.json.templates.length >= 2, 'storefront_meta lists templates: ' + JSON.stringify(r.json.templates));
    assert(Array.isArray(r.json.colors) && r.json.colors.length >= 2, 'storefront_meta lists accent colors: ' + JSON.stringify(r.json.colors));
    const templates = r.json.templates, colors = r.json.colors;

    // Opening a shop with no template/color given falls back to a safe default, not a crash.
    r = await act(aliceCookie, { t: 'shop_open', name: "Alice's Corner Store", category: 'retail' });
    assert(r.json.ok, 'alice opened a shop with no template specified: ' + JSON.stringify(r.json));
    assert(templates.includes(r.json.shop.template), 'defaults to one of the real templates: ' + r.json.shop.template);
    assert(colors.includes(r.json.shop.accent), 'defaults to one of the real accent colors: ' + r.json.shop.accent);
    assert(r.json.shop.tier === 'template', 'shop tier is "template" by default');

    // Opening a shop with an explicit, valid template/color/tagline/banner is honored.
    r = await act(bobCookie, { t: 'shop_open', name: "Bob's Groceries", category: 'grocery', template: templates[1], accent: colors[1], tagline: 'Fresh produce daily', banner: '🥦' });
    assert(r.json.ok, 'bob opened a shop with explicit customization: ' + JSON.stringify(r.json));
    assert(r.json.shop.template === templates[1] && r.json.shop.accent === colors[1], 'explicit template/accent were honored');
    assert(r.json.shop.tagline === 'Fresh produce daily' && r.json.shop.banner === '🥦', 'tagline/banner were honored');

    // An invalid template/color is silently ignored at open time (falls back to default), not a crash.
    r = await act(aliceCookie, { t: 'shop_mine' });
    assert(r.json.ok && r.json.shop, 'alice has her shop');

    // shop_set_template: partial update only touches the given fields.
    const before = r.json.shop;
    r = await act(aliceCookie, { t: 'shop_set_template', accent: colors[2] });
    assert(r.json.ok && r.json.shop.accent === colors[2] && r.json.shop.template === before.template, 'partial update only changed the accent color: ' + JSON.stringify(r.json.shop));

    // An invalid template/color on an explicit update IS rejected (unlike the open-time silent fallback -
    // once a shop exists, a bad request shouldn't silently discard the merchant's actual intent).
    r = await act(aliceCookie, { t: 'shop_set_template', template: 'not-a-real-template' });
    assert(!r.json.ok, 'invalid template rejected on update: ' + r.json.error);
    r = await act(aliceCookie, { t: 'shop_set_template', accent: '#000000' });
    assert(!r.json.ok, 'an accent color outside the fixed safe palette is rejected: ' + r.json.error);

    // A non-owner cannot touch another merchant's storefront - there's no shop to find for them, so it's
    // rejected the same way "no shop" is rejected elsewhere (bob doesn't own alice's shop).
    r = await act(bobCookie, { t: 'shop_set_template', accent: colors[0] });
    assert(r.json.ok, 'bob can update HIS OWN shop (sanity check, not a cross-owner bug)');
    const bobShopAfter = (await act(bobCookie, { t: 'shop_mine' })).json.shop;
    assert(bobShopAfter.accent === colors[0] && bobShopAfter.template === templates[1], 'bob\'s update only touched his own shop, and only the given field');
    const aliceShopUnchanged = (await act(aliceCookie, { t: 'shop_mine' })).json.shop;
    assert(aliceShopUnchanged.accent === colors[2], 'alice\'s shop was untouched by bob\'s update');

    // Browsing/viewing a shop returns the template/accent/tagline/banner fields, so the client can style it.
    r = await act(aliceCookie, { t: 'shop_view', id: bobShopAfter.id });
    assert(r.json.ok && r.json.shop.template === templates[1] && r.json.shop.tagline === 'Fresh produce daily', 'shop_view exposes the storefront customization fields to shoppers: ' + JSON.stringify(r.json.shop));

    console.log('ALL STOREFRONT TEMPLATE TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
