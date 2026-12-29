// Phase 5d: end-to-end encrypted DMs. Uses Node's built-in webcrypto (the same SubtleCrypto API the
// browser client uses) to do REAL ECDH key agreement + AES-256-GCM encryption/decryption - not a mock -
// and proves the server only ever stores and relays ciphertext it cannot read: we read the room's raw
// stored message straight out of the server's own history API and assert the plaintext does not appear
// anywhere in it, then independently decrypt it exactly like the real client would and confirm it matches.
const { spawn } = require('child_process');
const { webcrypto } = require('crypto');
const subtle = webcrypto.subtle;
const PORT = 8126, BASE = 'http://127.0.0.1:' + PORT;

function assert(cond, msg) { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); console.log('  ok: ' + msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return new Uint8Array(Buffer.from(s, 'base64')); }

async function act(cookie, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + '/api/act', { method: 'POST', headers, body: JSON.stringify(body) });
  const cookieOut = res.headers.get('set-cookie');
  const json = await res.json();
  return { json, cookie: cookieOut ? cookieOut.split(';')[0] : cookie, status: res.status };
}

async function genKeyPair() { return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']); }
async function exportPub(pair) { return b64(await subtle.exportKey('raw', pair.publicKey)); }
async function importPub(pubB64) { return subtle.importKey('raw', unb64(pubB64), { name: 'ECDH', namedCurve: 'P-256' }, true, []); }
async function deriveAesKey(myPrivateKey, peerPublicKey) {
  return subtle.deriveKey({ name: 'ECDH', public: peerPublicKey }, myPrivateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encrypt(aesKey, plaintext) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(plaintext));
  return { ct: b64(ct), iv: b64(iv) };
}
async function decrypt(aesKey, ctB64, ivB64) {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivB64) }, aesKey, unb64(ctB64));
  return new TextDecoder().decode(pt);
}

(async () => {
  const n = Date.now() % 1000000;
  const aliceName = 'e2eAlice' + n, bobName = 'e2eBob' + n;
  const srv = spawn('node', ['server.js'], { cwd: '/home/claude/rsa-chat', env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await sleep(500);

    const alice = await act(null, { t: 'register', username: aliceName, password: 'password123' });
    assert(alice.json.ok, 'alice registered'); const aliceCookie = alice.cookie;
    const bob = await act(null, { t: 'register', username: bobName, password: 'password123' });
    assert(bob.json.ok, 'bob registered'); const bobCookie = bob.cookie;

    // Before either sets up keys, e2e_get_keys should report no public key yet.
    let r = await act(aliceCookie, { t: 'e2e_get_keys', username: bobName });
    assert(r.json.ok && r.json.pub === null, 'bob has no public key registered yet');

    // Both generate a real ECDH keypair and upload their public key (+ a dummy wrapped-private-key blob,
    // since the server only stores it opaquely and never tries to read it).
    const aliceKeys = await genKeyPair(), bobKeys = await genKeyPair();
    const alicePubB64 = await exportPub(aliceKeys), bobPubB64 = await exportPub(bobKeys);
    r = await act(aliceCookie, { t: 'e2e_set_keys', pub: alicePubB64, wrappedCt: b64(Buffer.from('fake-wrapped-private-key')), wrappedIv: b64(Buffer.from('fakeiv12345!')), salt: b64(Buffer.from('fakesalt1234')) });
    assert(r.json.ok, 'alice uploaded her public key: ' + JSON.stringify(r.json));
    r = await act(bobCookie, { t: 'e2e_set_keys', pub: bobPubB64, wrappedCt: b64(Buffer.from('fake-wrapped-private-key-2')), wrappedIv: b64(Buffer.from('fakeiv67890!')), salt: b64(Buffer.from('fakesalt5678')) });
    assert(r.json.ok, 'bob uploaded his public key: ' + JSON.stringify(r.json));

    // Missing wrapped-key material is rejected.
    r = await act(aliceCookie, { t: 'e2e_set_keys', pub: alicePubB64 });
    assert(!r.json.ok, 'e2e_set_keys rejects a missing wrapped-key bundle: ' + r.json.error);

    // Each can fetch the other's public key - this is directory info, not a secret.
    r = await act(aliceCookie, { t: 'e2e_get_keys', username: bobName });
    assert(r.json.ok && r.json.pub === bobPubB64, 'alice can fetch bob\'s public key');

    // Each can recover their own wrapped private key bundle (for a "new device" scenario) - and only their own.
    r = await act(aliceCookie, { t: 'e2e_get_my_wrapped' });
    assert(r.json.ok && r.json.pub === alicePubB64 && r.json.wrapped && r.json.wrapped.salt, 'alice can fetch her own wrapped key bundle');

    // Become friends (required before a DM can be opened), then open a DM and send a real E2E message.
    await act(aliceCookie, { t: 'friend_request', to: bobName });
    await act(bobCookie, { t: 'friend_accept', from: aliceName });
    const dm = await act(aliceCookie, { t: 'open_dm', who: bobName }); assert(dm.json.ok, 'alice opened a DM with bob: ' + JSON.stringify(dm.json));
    const aesKeyAlice = await deriveAesKey(aliceKeys.privateKey, await importPub(bobPubB64));
    const plaintext = 'the secret password is hunter2 - do not tell the server!';
    const { ct, iv } = await encrypt(aesKeyAlice, plaintext);
    r = await act(aliceCookie, { t: 'msg', room: dm.json.room.id, cipher: { ct, iv } });
    assert(r.json.ok, 'alice sent an E2E-encrypted message: ' + JSON.stringify(r.json));
    assert(r.json.msg.e2e === true, 'the stored message is flagged as E2E');
    assert(r.json.msg.text === '', 'the server stored no plaintext whatsoever for this message');

    // --- The actual proof of end-to-end encryption: the server's own stored/returned data is unreadable. ---
    r = await act(bobCookie, { t: 'history', room: dm.json.room.id });
    const stored = r.json.list.find(m => m.id === r.json.list[r.json.list.length - 1].id);
    const rawJson = JSON.stringify(stored);
    assert(!rawJson.includes('hunter2'), 'the plaintext never appears anywhere in what the server stores/returns: ' + rawJson);
    assert(stored.ct === ct && stored.iv === iv, 'the server round-trips the exact ciphertext bytes, untouched');

    // Bob independently derives the SAME shared AES key from his own private key + alice's public key, and
    // decrypts it correctly - proving real, working end-to-end encryption, not just opaque storage.
    const aesKeyBob = await deriveAesKey(bobKeys.privateKey, await importPub(alicePubB64));
    const decrypted = await decrypt(aesKeyBob, stored.ct, stored.iv);
    assert(decrypted === plaintext, 'bob correctly decrypts the message using real ECDH + AES-GCM: ' + JSON.stringify(decrypted));

    // A tampered ciphertext must fail to decrypt (AES-GCM authentication), not silently return garbage.
    const tamperedCt = Buffer.from(unb64(ct)); tamperedCt[0] ^= 0xff;
    let tamperFailed = false;
    try { await decrypt(aesKeyBob, b64(tamperedCt), iv); } catch { tamperFailed = true; }
    assert(tamperFailed, 'a tampered ciphertext fails AES-GCM authentication rather than decrypting to garbage');

    // E2E is DM-only: a group room must reject a cipher payload.
    const group = await act(aliceCookie, { t: 'new_group', name: 'E2E test group', members: [bobName] });
    assert(group.json.ok, 'alice created a group with bob');
    r = await act(aliceCookie, { t: 'msg', room: group.json.room.id, cipher: { ct, iv } });
    assert(!r.json.ok, 'group chats reject an E2E cipher payload (DMs only): ' + r.json.error);

    console.log('ALL E2E CRYPTO TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
