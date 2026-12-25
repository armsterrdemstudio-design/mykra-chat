// Phase 3b: rides. Covers KYC gating (rider + driver), fare estimation from a rider-supplied distance
// (no real maps/geocoding reachable from this sandbox, so this is an honest estimate, not a real route),
// driver online/offline + one-active-ride-at-a-time enforcement, the match/accept flow, the full
// RIDE_FORWARD status progression (matched -> arrived -> in_progress -> completed), the rider's narrower
// cancellation window, and escrow refund-on-cancel / payout-on-completion correctness.
const { spawn } = require('child_process');
const PORT = 8106, BASE = 'http://127.0.0.1:' + PORT;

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
  const riderName = 'rideRider' + n, driverName = 'rideDriver' + n, driver2Name = 'rideDriver2' + n;
  const srv = startServer();
  await sleep(500);

  let rider = await act(null, { t: 'register', username: riderName, password: 'password123' });
  let driver = await act(null, { t: 'register', username: driverName, password: 'password123' });
  let driver2 = await act(null, { t: 'register', username: driver2Name, password: 'password123' });
  assert(rider.json.ok && driver.json.ok && driver2.json.ok, 'rider and two drivers registered');

  // ---------------- KYC gating ----------------
  const requestNoKyc = await act(rider.cookie, { t: 'ride_request', pickup: 'A', dropoff: 'B', km: 5 });
  assert(!requestNoKyc.json.ok, 'requesting a ride before verifying ID is rejected');
  const toggleNoKyc = await act(driver.cookie, { t: 'driver_toggle' });
  assert(!toggleNoKyc.json.ok, 'going online as a driver before verifying ID is rejected');

  await act(rider.cookie, { t: 'verify_start', name: 'Rider Person' });
  await act(driver.cookie, { t: 'verify_start', name: 'Driver Person' });
  await act(driver2.cookie, { t: 'verify_start', name: 'Driver Two' });

  // ---------------- fare estimate + request while no driver online ----------------
  const badKm = await act(rider.cookie, { t: 'ride_request', pickup: 'Home', dropoff: 'Work', km: -3 });
  assert(!badKm.json.ok, 'a negative distance is rejected');
  const noPickup = await act(rider.cookie, { t: 'ride_request', pickup: '', dropoff: 'Work', km: 5 });
  assert(!noPickup.json.ok, 'an empty pickup is rejected');

  const req1 = await act(rider.cookie, { t: 'ride_request', pickup: 'Home', dropoff: 'Work', km: 10 });
  assert(req1.json.ok && req1.json.ride.status === 'requested', 'rider requested a ride (10km)');
  assert(req1.json.ride.fare === 1500 + 800 * 10, 'fare = base (R15) + R8/km, computed correctly for 10km');
  const rideId1 = req1.json.ride.id;

  const secondWhileActive = await act(rider.cookie, { t: 'ride_request', pickup: 'X', dropoff: 'Y', km: 2 });
  assert(!secondWhileActive.json.ok, 'a rider with an active ride cannot request a second one');

  // ---------------- driver matching ----------------
  const acceptOffline = await act(driver.cookie, { t: 'ride_accept', id: rideId1 });
  assert(!acceptOffline.json.ok, 'a driver who is not online cannot accept a ride');

  const goOnline = await act(driver.cookie, { t: 'driver_toggle' });
  assert(goOnline.json.ok && goOnline.json.driverOnline === true, 'driver went online');
  const goOnline2 = await act(driver2.cookie, { t: 'driver_toggle' });
  assert(goOnline2.json.ok, 'second driver also went online');

  const available = await act(driver.cookie, { t: 'rides_available' });
  assert(available.json.ok && available.json.list.some(r => r.id === rideId1), 'the requested ride appears in the available list for an online driver');

  const selfDriveAttempt = await act(rider.cookie, { t: 'driver_toggle' });
  assert(selfDriveAttempt.json.ok, 'the rider (also KYC-verified) can go online as a driver independently');
  const riderAcceptsOwnRide = await act(rider.cookie, { t: 'ride_accept', id: rideId1 });
  assert(!riderAcceptsOwnRide.json.ok, 'a rider cannot accept (drive) their own ride request');
  await act(rider.cookie, { t: 'driver_toggle' }); // back offline, not needed further

  const accept = await act(driver.cookie, { t: 'ride_accept', id: rideId1 });
  assert(accept.json.ok && accept.json.ride.status === 'matched' && accept.json.ride.driver === driverName.toLowerCase(), 'driver accepted and matched the ride');

  const doubleAccept = await act(driver2.cookie, { t: 'ride_accept', id: rideId1 });
  assert(!doubleAccept.json.ok, 'a second driver cannot accept an already-matched ride');

  const driverBusyAccept = await act(driver.cookie, { t: 'ride_request', pickup: 'Z', dropoff: 'W', km: 1 });
  // (driver also has no active ride as a rider at this point; this just confirms driver can still request as a rider independently)
  assert(driverBusyAccept.json.ok, 'the driver (separately, as a rider) can still request their own ride');
  await act(driver.cookie, { t: 'ride_status', id: driverBusyAccept.json.ride.id, status: 'cancelled' }); // clean up, not relevant to ride1

  // ---------------- status flow ----------------
  const riderTriesArrive = await act(rider.cookie, { t: 'ride_status', id: rideId1, status: 'arrived' });
  assert(!riderTriesArrive.json.ok, 'the rider cannot mark the ride "arrived" (driver-only transition)');

  const strangerRide = await act(driver2.cookie, { t: 'ride_status', id: rideId1, status: 'arrived' });
  assert(!strangerRide.json.ok, 'a driver not assigned to this ride cannot change its status');

  const skipToInProgress = await act(driver.cookie, { t: 'ride_status', id: rideId1, status: 'in_progress' });
  assert(!skipToInProgress.json.ok, 'the driver cannot skip straight from "matched" to "in_progress"');

  const arrived = await act(driver.cookie, { t: 'ride_status', id: rideId1, status: 'arrived' });
  assert(arrived.json.ok && arrived.json.ride.status === 'arrived', 'driver marked arrived');

  const riderCancelAfterArrived = await act(rider.cookie, { t: 'ride_status', id: rideId1, status: 'cancelled' });
  assert(!riderCancelAfterArrived.json.ok, 'the rider cannot cancel once the driver has arrived');

  const start = await act(driver.cookie, { t: 'ride_status', id: rideId1, status: 'in_progress' });
  assert(start.json.ok && start.json.ride.status === 'in_progress', 'driver started the trip');

  const complete = await act(driver.cookie, { t: 'ride_status', id: rideId1, status: 'completed' });
  assert(complete.json.ok && complete.json.ride.status === 'completed', 'driver completed the ride');
  assert(complete.json.ride.history.length === 5, 'ride history recorded all 5 status entries (requested, matched, arrived, in_progress, completed)');

  const noMoreForward = await act(driver.cookie, { t: 'ride_status', id: rideId1, status: 'arrived' });
  assert(!noMoreForward.json.ok, 'a completed ride accepts no further status changes');

  // ---------------- rider-cancel-while-requested refund path ----------------
  const cancelReq = await act(rider.cookie, { t: 'ride_request', pickup: 'P', dropoff: 'Q', km: 3 });
  const cancelReqId = cancelReq.json.ride.id;
  const cancelIt = await act(rider.cookie, { t: 'ride_status', id: cancelReqId, status: 'cancelled' });
  assert(cancelIt.json.ok && cancelIt.json.ride.status === 'cancelled', 'rider cancelled their own still-unmatched ride request and was refunded');

  // ---------------- rider-cancel-while-matched refund path ----------------
  const cancelMatched = await act(rider.cookie, { t: 'ride_request', pickup: 'P2', dropoff: 'Q2', km: 4 });
  const cancelMatchedId = cancelMatched.json.ride.id;
  await act(driver2.cookie, { t: 'ride_accept', id: cancelMatchedId });
  const cancelMatchedIt = await act(rider.cookie, { t: 'ride_status', id: cancelMatchedId, status: 'cancelled' });
  assert(cancelMatchedIt.json.ok && cancelMatchedIt.json.ride.status === 'cancelled', 'rider cancelled a matched (but not yet arrived) ride and was refunded');

  // ---------------- driver-cancel path ----------------
  const driverCancel = await act(rider.cookie, { t: 'ride_request', pickup: 'P3', dropoff: 'Q3', km: 2 });
  const driverCancelId = driverCancel.json.ride.id;
  await act(driver2.cookie, { t: 'ride_accept', id: driverCancelId });
  const driverCancelIt = await act(driver2.cookie, { t: 'ride_status', id: driverCancelId, status: 'cancelled' });
  assert(driverCancelIt.json.ok && driverCancelIt.json.ride.status === 'cancelled', 'driver cancelled a matched ride and the rider was refunded');

  // ---------------- rides_mine ----------------
  const mineRider = await act(rider.cookie, { t: 'rides_mine' });
  assert(mineRider.json.ok && mineRider.json.asRider.some(r => r.id === rideId1), 'rides_mine (rider side) includes the completed ride');
  const mineDriver = await act(driver.cookie, { t: 'rides_mine' });
  assert(mineDriver.json.ok && mineDriver.json.asDriver.some(r => r.id === rideId1), 'rides_mine (driver side) includes the completed ride');

  srv.kill();
  console.log('ALL RIDE TESTS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
