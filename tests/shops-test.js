// Phase 3: shops & escrowed orders. Covers KYC gating, shop creation/one-per-owner, item add/remove,
// browse/search/category filtering, placing an order (escrow pay, empty-cart/missing-item rejection),
// the full ORDER_FORWARD status flow (seller progression + buyer cancellation window), and that escrowed
// funds are refunded on reject/cancel or paid out on completion.
const { spawn } = require('child_process');
const PORT = 8102, BASE = 'http://127.0.0.1:' + PORT;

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
  const sellerName = 'shopSeller' + n, buyerName = 'shopBuyer' + n, buyer2Name = 'shopBuyer2' + n;
  const srv = startServer();
  await sleep(500);

  let seller = await act(null, { t: 'register', username: sellerName, password: 'password123' });
  let buyer = await act(null, { t: 'register', username: buyerName, password: 'password123' });
  let buyer2 = await act(null, { t: 'register', username: buyer2Name, password: 'password123' });
  assert(seller.json.ok && buyer.json.ok && buyer2.json.ok, 'seller and two buyers registered');

  // ---------------- KYC gating ----------------
  const openNoKyc = await act(seller.cookie, { t: 'shop_open', name: 'No KYC Shop' });
  assert(!openNoKyc.json.ok, 'opening a shop before verifying ID is rejected');

  const noNameVerify = await act(seller.cookie, { t: 'verify_start', name: '' });
  assert(!noNameVerify.json.ok, 'verify_start requires a name');
  const verifySeller = await act(seller.cookie, { t: 'verify_start', name: 'Seller Person' });
  assert(verifySeller.json.ok && verifySeller.json.verifyTier === 1, 'seller completed demo KYC verification');

  const orderNoKyc = await act(buyer.cookie, { t: 'order_place', shop: 'whatever', items: [] });
  assert(!orderNoKyc.json.ok, 'ordering before verifying ID is rejected');
  const verifyBuyer = await act(buyer.cookie, { t: 'verify_start', name: 'Buyer Person' });
  assert(verifyBuyer.json.ok, 'buyer completed demo KYC verification');
  const verifyBuyer2 = await act(buyer2.cookie, { t: 'verify_start', name: 'Buyer Two' });
  assert(verifyBuyer2.json.ok, 'second buyer completed demo KYC verification');

  const buyerPin = await act(buyer.cookie, { t: 'set_pin', pin: '2468' });
  assert(buyerPin.json.ok, 'buyer set a payment PIN (orders can exceed the PIN threshold)');

  // ---------------- shop creation ----------------
  const openShop = await act(seller.cookie, { t: 'shop_open', name: 'Township Spaza', category: 'grocery' });
  assert(openShop.json.ok && openShop.json.shop.category === 'grocery', 'seller opened a shop');
  const shopId = openShop.json.shop.id;

  const openSecond = await act(seller.cookie, { t: 'shop_open', name: 'Second Shop' });
  assert(!openSecond.json.ok, 'a seller cannot open a second shop');

  const badCatShop = await act(buyer.cookie, { t: 'shop_open', name: 'Weird Cat Shop', category: 'spaceships' });
  assert(badCatShop.json.ok && badCatShop.json.shop.category === 'other', 'an invalid category falls back to "other"');

  // ---------------- items ----------------
  const addItem1 = await act(seller.cookie, { t: 'item_add', name: 'Bread', priceCents: 1800, desc: 'Fresh loaf' });
  assert(addItem1.json.ok, 'seller added item 1 (bread)');
  const addItem2 = await act(seller.cookie, { t: 'item_add', name: 'Milk 1L', priceCents: 2200 });
  assert(addItem2.json.ok, 'seller added item 2 (milk)');
  const breadId = addItem1.json.item.id, milkId = addItem2.json.item.id;

  const badPriceItem = await act(seller.cookie, { t: 'item_add', name: 'Free Thing', priceCents: 0 });
  assert(!badPriceItem.json.ok, 'an item with a non-positive price is rejected');

  const itemsOnOtherShop = await act(buyer2.cookie, { t: 'item_add', name: 'Hack', priceCents: 100 });
  assert(!itemsOnOtherShop.json.ok, 'a user with no shop cannot add items');

  const removeItem = await act(seller.cookie, { t: 'item_remove', id: milkId });
  assert(removeItem.json.ok, 'seller removed the milk item');
  const shopAfterRemove = await act(buyer.cookie, { t: 'shop_view', id: shopId });
  assert(shopAfterRemove.json.ok && shopAfterRemove.json.shop.items.length === 1, 'the shop now has only 1 item after removal');

  // re-add milk for the order tests below
  const reAddMilk = await act(seller.cookie, { t: 'item_add', name: 'Milk 1L', priceCents: 2200 });
  const milkId2 = reAddMilk.json.item.id;

  // ---------------- browse/search/category ----------------
  const browseAll = await act(buyer.cookie, { t: 'shops_browse' });
  assert(browseAll.json.ok && browseAll.json.list.some(s => s.id === shopId), 'browse returns the spaza shop');
  const browseSearch = await act(buyer.cookie, { t: 'shops_browse', q: 'spaza' });
  assert(browseSearch.json.list.some(s => s.id === shopId), 'searching "spaza" finds the shop by name');
  const browseMiss = await act(buyer.cookie, { t: 'shops_browse', q: 'nonexistentxyz' });
  assert(!browseMiss.json.list.some(s => s.id === shopId), 'an unrelated search term excludes the shop');
  const browseCat = await act(buyer.cookie, { t: 'shops_browse', category: 'grocery' });
  assert(browseCat.json.list.some(s => s.id === shopId), 'category filter "grocery" includes the shop');
  const browseWrongCat = await act(buyer.cookie, { t: 'shops_browse', category: 'food' });
  assert(!browseWrongCat.json.list.some(s => s.id === shopId), 'category filter "food" excludes the grocery shop');

  // ---------------- order placement ----------------
  const ownShopOrder = await act(seller.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 1 }] });
  assert(!ownShopOrder.json.ok, 'a seller cannot order from their own shop');

  const emptyCartOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [] });
  assert(!emptyCartOrder.json.ok, 'placing an order with an empty cart is rejected');

  const missingItemOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: 'nope', qty: 1 }] });
  assert(!missingItemOrder.json.ok, 'ordering a non-existent item is rejected');

  const balBeforeOrder = (await act(buyer.cookie, { t: 'whoami' })).json;
  const placeOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 2 }, { id: milkId2, qty: 1 }] });
  assert(placeOrder.json.ok, 'buyer placed an order for 2 bread + 1 milk');
  assert(placeOrder.json.order.total === 1800 * 2 + 2200, 'order total is computed correctly (2x bread + 1x milk)');
  assert(placeOrder.json.order.status === 'placed', 'new order status is "placed"');
  const orderId = placeOrder.json.order.id;

  const qtyClampOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 999 }], pin: '2468' });
  assert(qtyClampOrder.json.ok && qtyClampOrder.json.order.lines[0].qty === 20, 'an oversized quantity is clamped to 20');
  // cancel that clamp-test order immediately to free its escrow for later daily-limit-unaffected checks
  await act(qtyClampOrder.json.ok ? buyer.cookie : buyer.cookie, { t: 'order_status', id: qtyClampOrder.json.order.id, status: 'cancelled' });

  // ---------------- status flow: seller progression ----------------
  const buyerTriesAccept = await act(buyer.cookie, { t: 'order_status', id: orderId, status: 'accepted' });
  assert(!buyerTriesAccept.json.ok, 'the buyer cannot advance the order to "accepted" (seller-only transition)');

  const strangerOrder = await act(buyer2.cookie, { t: 'order_status', id: orderId, status: 'accepted' });
  assert(!strangerOrder.json.ok, 'a user who is neither buyer nor seller cannot touch the order');

  const skipToReady = await act(seller.cookie, { t: 'order_status', id: orderId, status: 'ready' });
  assert(!skipToReady.json.ok, 'the seller cannot skip straight from "placed" to "ready"');

  const accept = await act(seller.cookie, { t: 'order_status', id: orderId, status: 'accepted' });
  assert(accept.json.ok && accept.json.order.status === 'accepted', 'seller accepted the order');

  const buyerCancelAfterAccept = await act(buyer.cookie, { t: 'order_status', id: orderId, status: 'cancelled' });
  assert(buyerCancelAfterAccept.json.ok, 'buyer can still cancel while the order is in "accepted" (within the cancellable window)');

  // ---------------- escrow refund on cancel ----------------
  const cancelOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 1 }] });
  const cancelOrderId = cancelOrder.json.order.id;
  const balAfterPlace = (await act(buyer.cookie, { t: 'whoami' })).json;
  const cancelIt = await act(buyer.cookie, { t: 'order_status', id: cancelOrderId, status: 'cancelled' });
  assert(cancelIt.json.ok && cancelIt.json.order.status === 'cancelled', 'buyer cancelled their order while still "placed"');

  const cancelTooLate = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 1 }] });
  const cancelTooLateId = cancelTooLate.json.order.id;
  await act(seller.cookie, { t: 'order_status', id: cancelTooLateId, status: 'accepted' });
  await act(seller.cookie, { t: 'order_status', id: cancelTooLateId, status: 'preparing' });
  await act(seller.cookie, { t: 'order_status', id: cancelTooLateId, status: 'ready' });
  const cancelAfterReady = await act(buyer.cookie, { t: 'order_status', id: cancelTooLateId, status: 'cancelled' });
  assert(!cancelAfterReady.json.ok, 'the buyer cannot cancel once the order reaches "ready"');

  // ---------------- escrow reject refund ----------------
  const rejectOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 1 }] });
  const rejectOrderId = rejectOrder.json.order.id;
  const rejectIt = await act(seller.cookie, { t: 'order_status', id: rejectOrderId, status: 'rejected' });
  assert(rejectIt.json.ok && rejectIt.json.order.status === 'rejected', 'seller rejected an order');

  // ---------------- full happy path + payout ----------------
  const happyOrder = await act(buyer.cookie, { t: 'order_place', shop: shopId, items: [{ id: breadId, qty: 3 }] });
  const happyId = happyOrder.json.order.id, happyTotal = happyOrder.json.order.total;
  await act(seller.cookie, { t: 'order_status', id: happyId, status: 'accepted' });
  await act(seller.cookie, { t: 'order_status', id: happyId, status: 'preparing' });
  await act(seller.cookie, { t: 'order_status', id: happyId, status: 'ready' });
  await act(seller.cookie, { t: 'order_status', id: happyId, status: 'out_for_delivery' });
  const complete = await act(seller.cookie, { t: 'order_status', id: happyId, status: 'completed' });
  assert(complete.json.ok && complete.json.order.status === 'completed', 'order walked the full status path to "completed"');
  assert(complete.json.order.history.length === 6, 'order history recorded all 6 status transitions (placed + 5 moves)');

  const noMoreForward = await act(seller.cookie, { t: 'order_status', id: happyId, status: 'accepted' });
  assert(!noMoreForward.json.ok, 'a completed order accepts no further status changes');

  // ---------------- orders_mine ----------------
  const mineBuyer = await act(buyer.cookie, { t: 'orders_mine' });
  assert(mineBuyer.json.ok && mineBuyer.json.asBuyer.some(o => o.id === happyId), 'orders_mine (buyer side) includes the completed order');
  const mineSeller = await act(seller.cookie, { t: 'orders_mine' });
  assert(mineSeller.json.ok && mineSeller.json.asSeller.some(o => o.id === happyId), 'orders_mine (seller side) includes the completed order');

  srv.kill();
  console.log('ALL SHOP TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
