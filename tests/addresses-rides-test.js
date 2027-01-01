// Phase 8a: saved addresses + real-distance rides ("real maps for rides", built honestly since no live
// geocoding/tile/routing API is reachable from this sandbox). Covers: saving/removing a named address with
// real coordinates; address_add validates coordinates and text; a ride requested between two coordinate pairs
// gets a REAL haversine-computed distance (not the rider's own guess) and carries real "view on map" links;
// the original free-text + rider-supplied-km path still works unchanged for backward compatibility; a user
// only ever sees their own saved addresses; data_export includes addresses too.
const { spawn } = require('child_process');
const PORT = 8162, BASE = 'http://127.0.0.1:' + PORT;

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
  const aliceName = 'addrAlice' + n, bobName = 'addrBob' + n;
  const srv = startServer({});
  try {
    await sleep(500);
    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;
    await act(aliceCookie, { t: 'verify_start', name: 'Alice Test' });
    await act(bobCookie, { t: 'verify_start', name: 'Bob Test' });

    // --- Address validation ---
    let r = await act(aliceCookie, { t: 'address_add', label: 'Home', text: '', lat: -26.2041, lng: 28.0473 });
    assert(!r.json.ok, 'an address without a description/text is rejected');
    r = await act(aliceCookie, { t: 'address_add', label: 'Home', text: 'My place', lat: 999, lng: 28.0473 });
    assert(!r.json.ok, 'an out-of-range latitude is rejected');

    // --- Save two real Johannesburg-area addresses (Sandton CBD, OR Tambo Airport) ---
    r = await act(aliceCookie, { t: 'address_add', label: 'Home', text: 'Sandton City, Johannesburg', lat: -26.1070, lng: 28.0567 });
    assert(r.json.ok, 'alice saved her "Home" address'); const homeId = r.json.address.id;
    r = await act(aliceCookie, { t: 'address_add', label: 'Airport', text: 'OR Tambo International Airport', lat: -26.1392, lng: 28.2460 });
    assert(r.json.ok, 'alice saved her "Airport" address'); const airportId = r.json.address.id;

    r = await act(aliceCookie, { t: 'addresses_mine' });
    assert(r.json.ok && r.json.list.length === 2, 'alice sees both her saved addresses');
    assert(r.json.list.every(a => typeof a.mapUrl === 'string' && a.mapUrl.includes('maps')), 'every saved address carries a real "view on map" link');

    r = await act(bobCookie, { t: 'addresses_mine' });
    assert(r.json.ok && r.json.list.length === 0, 'bob does not see alice\'s saved addresses - they are private to their owner');

    // --- A ride requested between two real coordinate pairs gets a REAL haversine distance, not a guess ---
    const home = (await act(aliceCookie, { t: 'addresses_mine' })).json.list.find(a => a.id === homeId);
    const airport = (await act(aliceCookie, { t: 'addresses_mine' })).json.list.find(a => a.id === airportId);
    r = await act(aliceCookie, {
      t: 'ride_request', pickup: 'Home', dropoff: 'Airport', km: 999999 /* deliberately wrong - must be ignored in favor of real coords */,
      pickupLat: home.lat, pickupLng: home.lng, dropoffLat: airport.lat, dropoffLng: airport.lng,
    });
    assert(r.json.ok, 'alice requested a ride between two saved, real-coordinate addresses');
    assert(r.json.ride.km > 15 && r.json.ride.km < 25, 'the ride\'s distance is the REAL haversine distance (Sandton-OR Tambo is genuinely ~18-22km as the crow flies), not the deliberately-wrong km the client sent: got ' + r.json.ride.km + 'km');
    assert(Math.abs(r.json.ride.fare - (1500 + 800 * r.json.ride.km)) <= 80, 'the fare is computed from the real distance (within rounding): ' + r.json.ride.fare + ' vs ' + r.json.ride.km + 'km');
    assert(typeof r.json.ride.pickupMapUrl === 'string' && typeof r.json.ride.dropoffMapUrl === 'string', 'the ride carries real "view on map" links for both ends');
    r = await act(aliceCookie, { t: 'ride_status', id: r.json.ride.id, status: 'cancelled' });
    assert(r.json.ok, 'cleaned up: cancelled the coordinate-based ride (full refund, same as before)');

    // --- Backward compatibility: free-text pickup/dropoff + rider-supplied km, no coordinates at all ---
    r = await act(aliceCookie, { t: 'ride_request', pickup: 'Somewhere', dropoff: 'Somewhere else', km: 12 });
    assert(r.json.ok, 'the original free-text + rider-supplied-km ride request still works with no coordinates');
    assert(r.json.ride.km === 12 && r.json.ride.fare === 1500 + 800 * 12, 'fare still comes from the rider-supplied km when no coordinates are given');
    assert(r.json.ride.pickupMapUrl === undefined, 'a coordinate-less ride carries no map links (nothing to link to)');
    r = await act(aliceCookie, { t: 'ride_status', id: r.json.ride.id, status: 'cancelled' });
    assert(r.json.ok, 'cleaned up: cancelled the free-text ride too');

    // --- Removing an address ---
    r = await act(aliceCookie, { t: 'address_remove', id: homeId });
    assert(r.json.ok, 'alice removed her "Home" address');
    r = await act(aliceCookie, { t: 'addresses_mine' });
    assert(r.json.list.length === 1 && r.json.list[0].id === airportId, 'only the removed address is gone, the other remains');

    // --- data_export includes addresses ---
    r = await act(aliceCookie, { t: 'data_export' });
    assert(Array.isArray(r.json.addresses) && r.json.addresses.length === 1, 'data export includes alice\'s remaining saved address');

    console.log('ALL ADDRESS / REAL-DISTANCE RIDE TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error('TEST FAILED:', e.message); process.exitCode = 1; });
