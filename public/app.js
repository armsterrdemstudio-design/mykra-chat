'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = {
  me: null, mode: 'login', tab: 'chats', rooms: {}, cur: null, friends: [], incoming: [], outgoing: [], balance: 0, hasPin: false,
  verifyTier: 0, myShop: null, ordersAsBuyer: [], ordersAsSeller: [], walletHistory: [], bankTxMine: [], adminBankTx: [],
  shopSub: 'browse', shopList: [], shopDetail: null, cart: {}, shopQuery: '', shopCategory: '',
  storefrontMeta: null,
  customStorefrontShop: null, customStorefrontFrameEl: null,
  driverOnline: false, ridesAsRider: [], ridesAsDriver: [], ridesAvailable: [], rideSub: 'request', addresses: [],
  stickerCatalog: null,
  statusMine: [], statusFeed: [], statusViewing: null,
  circleList: [], circleInvitesMine: [], circleSub: 'mine', sharingLocation: false,
  liveList: [], myStream: null, liveSub: 'watch',
  sessionsMine: [],
  isAdmin: false, reportsMine: [], adminQueue: [], adminQueueFilter: '',
};
let geoWatchId = null, lastLocSent = 0;
// live streaming WebRTC state (Phase 4e) - kept outside S since it holds live objects (RTCPeerConnection,
// MediaStream), not serializable app state
let broadcastLocalStream = null;
const viewerPCs = new Map(); // viewer username -> RTCPeerConnection (owner side, one per viewer)
let watchingStreamId = null, watchPC = null; // viewer side

let suspendedScreenShown = false;
function showSuspendedScreen(msg) {
  if (suspendedScreenShown) return; suspendedScreenShown = true;
  document.body.innerHTML = `<div class="suspendedbox"><h1>Account suspended</h1><p>${esc(msg || 'Your account has been suspended.')}</p><button id="suspLogout">Log out</button></div>`;
  document.getElementById('suspLogout').onclick = async () => { await act({ t: 'logout' }); location.reload(); };
}

async function act(body) {
  const r = await fetch('/api/act', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: 'Bad response' }));
  if (!r.ok) {
    if (r.status === 403 && /suspended/i.test(j.error || '') && body.t !== 'logout') showSuspendedScreen(j.error);
    return { ok: false, error: j.error || 'Something went wrong' };
  }
  return j;
}

function showApp() {
  $('#auth').hidden = true; $('#app').hidden = false;
  connectStream();
}

function connectStream() {
  const es = new EventSource('/api/stream');
  es.onmessage = e => { try { handleEvent(JSON.parse(e.data)); } catch {} };
}

function handleEvent(d) {
  if (d.t === 'call_invite' || d.t === 'call_answer' || d.t === 'call_ice' || d.t === 'call_declined' || d.t === 'call_end') {
    handleCallEvent(d); return;
  }
  if (d.t === 'init') {
    S.rooms = d.rooms; S.friends = d.friends; S.incoming = d.incoming; S.outgoing = d.outgoing; S.balance = d.balance; S.hasPin = d.hasPin;
    S.verifyTier = d.verifyTier || 0; S.myShop = d.myShop || null;
    S.ordersAsBuyer = (d.orders && d.orders.asBuyer) || []; S.ordersAsSeller = (d.orders && d.orders.asSeller) || [];
    S.driverOnline = !!d.driverOnline; S.ridesAsRider = (d.rides && d.rides.asRider) || []; S.ridesAsDriver = (d.rides && d.rides.asDriver) || [];
    S.isAdmin = !!d.isAdmin;
    renderTab();
  } else if (d.t === 'room') {
    S.rooms[d.room.id] = d.room; renderTab();
  } else if (d.t === 'social') {
    S.friends = d.friends; S.incoming = d.incoming; S.outgoing = d.outgoing; renderTab();
  } else if (d.t === 'msg') {
    if (S.rooms[d.room]) S.rooms[d.room].lastTs = d.msg.ts;
    if (S.cur === d.room) appendMsg(d.msg); else renderTab();
  } else if (d.t === 'balance') {
    S.balance = d.balance; if (S.tab === 'profile' && !S.cur) renderTab();
  } else if (d.t === 'order') {
    const upd = list => { const i = list.findIndex(o => o.id === d.order.id); if (i >= 0) list[i] = d.order; else list.unshift(d.order); };
    if (d.order.buyer === S.me) upd(S.ordersAsBuyer);
    if (d.order.shopOwner === S.me) upd(S.ordersAsSeller);
    if (S.tab === 'shops' && !S.cur) renderTab();
  } else if (d.t === 'ride') {
    const upd = list => { const i = list.findIndex(r => r.id === d.ride.id); if (i >= 0) list[i] = d.ride; else list.unshift(d.ride); };
    if (d.ride.rider === S.me) upd(S.ridesAsRider);
    if (d.ride.driver === S.me) upd(S.ridesAsDriver);
    if (['matched', 'cancelled'].includes(d.ride.status)) S.ridesAvailable = S.ridesAvailable.filter(r => r.id !== d.ride.id);
    if (S.tab === 'rides' && !S.cur) renderTab();
  } else if (d.t === 'ride_available') {
    if (!S.ridesAvailable.some(r => r.id === d.ride.id)) S.ridesAvailable.unshift(d.ride);
    if (S.tab === 'rides' && !S.cur && S.rideSub === 'drive') renderTab();
  } else if (d.t === 'circle_location') {
    for (const c of S.circleList) { const m = c.members.find(x => x.username === d.username); if (m) m.location = d.location; }
    if (S.tab === 'circle' && !S.cur && S.circleSub === 'mine') renderCircleLists();
  } else if (d.t === 'circle_invite') {
    S.circleInvitesMine.push({ circleId: d.circleId, circleName: d.circleName, from: d.from });
    if (S.tab === 'circle' && !S.cur) renderCircleLists(); else toast('New family circle invite from @' + d.from);
  } else if (d.t === 'stream_live') {
    if (!S.liveList.some(s => s.id === d.stream.id)) S.liveList.unshift(d.stream);
    if (S.tab === 'live' && !S.cur && S.liveSub === 'watch') renderTab(); else toast('@' + d.stream.owner + ' went live');
  } else if (d.t === 'stream_ended') {
    S.liveList = S.liveList.filter(s => s.id !== d.streamId);
    if (watchingStreamId === d.streamId) stopWatchingStream();
    if (S.tab === 'live' && !S.cur) renderTab();
  } else if (d.t === 'stream_viewer_joined') {
    handleViewerJoined(d.viewer);
  } else if (d.t === 'stream_viewer_left') {
    const pc = viewerPCs.get(d.viewer); if (pc) { pc.close(); viewerPCs.delete(d.viewer); }
    if (S.myStream) { S.myStream.viewerCount = viewerPCs.size; if (S.tab === 'live' && !S.cur) renderTab(); }
  } else if (d.t === 'stream_signal') {
    handleStreamSignal(d.from, d.data);
  }
}

function renderTab() {
  const view = $('#view');
  if (S.cur) return renderRoom(S.cur);
  if (S.tab === 'chats') {
    const rooms = Object.values(S.rooms).sort((a, b) => b.lastTs - a.lastTs);
    view.innerHTML = `<div class="toolbar"><button data-a="newGroupUI">+ Group</button></div>
      <div class="list">${rooms.length ? rooms.map(r => `<div class="row" data-a="openRoom" data-id="${esc(r.id)}"><b>${esc(r.name || r.kind)}</b><small class="mute">${esc(r.kind)}</small></div>`).join('') : '<p class="mute">No chats yet. Add a friend, then message them.</p>'}</div>`;
  } else if (S.tab === 'friends') {
    view.innerHTML = `<div class="toolbar"><input id="fn" placeholder="Username"><button data-a="addFriend">Add a friend</button></div>
      ${S.incoming.length ? '<h3>Requests</h3>' + S.incoming.map(f => `<div class="row"><b>@${esc(f)}</b><button data-a="acceptFriend" data-who="${esc(f)}">Accept</button><button data-a="declineFriend" data-who="${esc(f)}">Decline</button></div>`).join('') : ''}
      <h3>Friends</h3>${S.friends.length ? S.friends.map(f => `<div class="row"><b>@${esc(f)}</b><button data-a="openDm" data-who="${esc(f)}">Message</button><button class="minor" data-a="reportUI" data-type="user" data-id="${esc(f)}">Report</button></div>`).join('') : '<p class="mute">No friends yet. Add someone by username.</p>'}`;
  } else if (S.tab === 'profile') {
    view.innerHTML = `<div class="profilebox"><h2>@${esc(S.me)}</h2><p>Wallet balance: R${(S.balance / 100).toFixed(2)}</p>
      <button data-a="pinUI">${S.hasPin ? 'Change payment PIN' : 'Set up payment PIN'}</button>
      <button data-a="logout">Log out</button>
      </div>
      <div class="profilebox"><h3>My addresses</h3><p class="mute">Save a real address (home, your building, etc.) once, then pick it for rides instead of retyping a distance every time.</p>
        <button data-a="addressAddUI">Add an address</button>
        <div class="list" id="addressesList"><p class="mute">Loading...</p></div></div>
      <div class="profilebox"><h3>Bank account</h3><p class="mute">Move money between your bank and your RSA Chat wallet. This is a sandboxed mock of a real payment provider (no real bank is reachable from here) - see the README for how this connects to a real one later.</p>
        <button data-a="bankDepositUI">Deposit from bank</button> <button data-a="bankWithdrawUI">Withdraw to bank</button>
        <div class="list" id="bankTxList"><p class="mute">Loading...</p></div></div>
      <div class="profilebox"><h3>Transaction history</h3><div class="list" id="walletHistoryList"><p class="mute">Loading...</p></div></div>
      ${S.isAdmin ? `<div class="profilebox"><h3>Admin: bank transactions</h3><p class="mute">Every pending/settled/failed bank-adapter transfer, across all users.</p><div class="list" id="adminBankTxList"><p class="mute">Loading...</p></div></div>` : ''}
      <div class="profilebox"><h3>Devices &amp; sessions</h3><div class="list" id="sessionsList"><p class="mute">Loading...</p></div></div>
      <div class="profilebox"><h3>My reports</h3><p class="mute">Things you've reported, and how they were handled.</p><div class="list" id="reportsMineList"><p class="mute">Loading...</p></div></div>
      ${S.isAdmin ? `<div class="profilebox"><h3>Admin: moderation queue</h3>
        <div class="toolbar"><select id="queueFilter">${['', 'open', 'reviewed', 'actioned', 'dismissed'].map(v => `<option value="${v}" ${S.adminQueueFilter === v ? 'selected' : ''}>${v ? v[0].toUpperCase() + v.slice(1) : 'All'}</option>`).join('')}</select><button data-a="queueFilterApply">Filter</button></div>
        <div class="list" id="adminQueueList"><p class="mute">Loading...</p></div></div>` : ''}
      <div class="profilebox"><h3>Your data</h3><p class="mute">Download a copy of everything this account holds about you, or permanently delete your account.</p>
        <button data-a="dataExportUI">Download my data</button>
        <button class="minor danger" data-a="dataDeleteUI">Delete my account</button>
      </div>`;
    act({ t: 'wallet_history' }).then(j => { if (j.ok) { S.walletHistory = j.list; renderWalletHistoryList(); } });
    act({ t: 'addresses_mine' }).then(j => { if (j.ok) { S.addresses = j.list; renderAddressesList(); } });
    act({ t: 'bank_tx_mine' }).then(j => { if (j.ok) { S.bankTxMine = j.list; renderBankTxList(); } });
    act({ t: 'sessions_mine' }).then(j => { if (j.ok) { S.sessionsMine = j.list; renderSessionsList(); } });
    act({ t: 'reports_mine' }).then(j => { if (j.ok) { S.reportsMine = j.list; renderReportsMineList(); } });
    if (S.isAdmin) { loadAdminQueue(); act({ t: 'bank_tx_list' }).then(j => { if (j.ok) { S.adminBankTx = j.list; renderAdminBankTxList(); } }); }
  } else if (S.tab === 'shops') {
    renderShops(view);
  } else if (S.tab === 'rides') {
    renderRides(view);
  } else if (S.tab === 'status') {
    renderStatus(view);
  } else if (S.tab === 'circle') {
    renderCircle(view);
  } else if (S.tab === 'live') {
    renderLive(view);
    if (watchingStreamId && watchPC) { const v = $('#watchVideo'); if (v && watchPC.__remoteStream) v.srcObject = watchPC.__remoteStream; }
    if (S.myStream && broadcastLocalStream) { const v = $('#broadcastPreview'); if (v) v.srcObject = broadcastLocalStream; }
  }
}

function money(c) { return 'R' + (c / 100).toFixed(2); }

function renderWalletHistoryList() {
  const el = $('#walletHistoryList'); if (!el) return;
  el.innerHTML = S.walletHistory.map(t => `<div class="row"><div><b>${esc(t.ref || (t.direction === 'in' ? 'Received' : 'Sent'))}</b>${t.counterparty ? ` · ${esc(t.counterparty)}` : ''}<br><small class="mute">${timeAgo(t.ts)}</small></div><span class="${t.direction === 'in' ? 'amount-in' : 'amount-out'}">${t.direction === 'in' ? '+' : '-'}${money(t.cents)}</span></div>`).join('') || '<p class="mute">No transactions yet.</p>';
}
function renderAddressesList() {
  const el = $('#addressesList'); if (!el) return;
  el.innerHTML = S.addresses.map(a => `<div class="row"><div><b>${esc(a.label)}</b><br><small class="mute">${esc(a.text)} &middot; <a href="${esc(a.mapUrl)}" target="_blank" rel="noopener">view on map</a></small></div><button class="minor danger" data-a="addressRemoveUI" data-id="${esc(a.id)}">Remove</button></div>`).join('') || '<p class="mute">No saved addresses yet.</p>';
}
const BANK_TX_STATUS_LABEL = { pending: 'Pending', settled: 'Settled', failed: 'Failed' };
function bankTxRowHTML(t, withUser) {
  return `<div class="row"><div><b>${t.kind === 'deposit' ? 'Deposit from bank' : 'Withdrawal to bank'}</b>${withUser ? ` · @${esc(t.user)}` : ''}<br><small class="mute">${esc(BANK_TX_STATUS_LABEL[t.status] || t.status)} · ${esc(t.provider || '')} · ${timeAgo(t.ts)}</small></div><span class="${t.kind === 'deposit' ? 'amount-in' : 'amount-out'}">${t.kind === 'deposit' ? '+' : '-'}${money(t.cents)}</span></div>`;
}
function renderBankTxList() {
  const el = $('#bankTxList'); if (!el) return;
  el.innerHTML = S.bankTxMine.map(t => bankTxRowHTML(t, false)).join('') || '<p class="mute">No bank transfers yet.</p>';
}
function renderAdminBankTxList() {
  const el = $('#adminBankTxList'); if (!el) return;
  el.innerHTML = S.adminBankTx.map(t => bankTxRowHTML(t, true)).join('') || '<p class="mute">No bank transfers anywhere yet.</p>';
}
function renderSessionsList() {
  const el = $('#sessionsList'); if (!el) return;
  el.innerHTML = S.sessionsMine.map(s => `<div class="row"><div>${esc(s.device) || 'Unknown device'}${s.current ? ' <b>(this device)</b>' : ''}<br><small class="mute">Last active ${timeAgo(s.lastActive)}</small></div>${s.current ? '' : `<button data-a="sessionRevokeUI" data-id="${esc(s.publicId)}">Log out</button>`}</div>`).join('') || '<p class="mute">No sessions found.</p>';
}

const REPORT_STATUS_LABEL = { open: 'Open', reviewed: 'Reviewed', actioned: 'Actioned', dismissed: 'Dismissed' };
function reportRowHTML(r, withActions) {
  return `<div class="row reportrow"><div>
      <b>${esc(r.targetType)}</b> &middot; <code>${esc(r.targetId)}</code>${withActions ? ` &middot; by @${esc(r.reporter)}` : ''}
      <br>${esc(r.reason)}${r.note ? `<br><small class="mute">${esc(r.note)}</small>` : ''}
      <br><small class="mute">${esc(REPORT_STATUS_LABEL[r.status] || r.status)} &middot; ${timeAgo(r.createdAt)}${r.resolution ? ` &middot; ${esc(r.resolution)}` : ''}</small>
    </div>
    ${withActions ? `<div class="reportactions">
      <button data-a="adminResolveUI" data-id="${esc(r.id)}" data-status="reviewed">Mark reviewed</button>
      <button data-a="adminResolveUI" data-id="${esc(r.id)}" data-status="actioned">Mark actioned</button>
      <button data-a="adminResolveUI" data-id="${esc(r.id)}" data-status="dismissed">Dismiss</button>
      ${r.targetType === 'user' ? `<button class="minor" data-a="adminSuspendUI" data-id="${esc(r.targetId)}">Suspend user</button><button class="minor" data-a="adminUnsuspendUI" data-id="${esc(r.targetId)}">Unsuspend</button>` : ''}
    </div>` : ''}</div>`;
}
function renderReportsMineList() {
  const el = $('#reportsMineList'); if (!el) return;
  el.innerHTML = S.reportsMine.map(r => reportRowHTML(r, false)).join('') || '<p class="mute">You haven\'t reported anything.</p>';
}
async function loadAdminQueue() {
  const j = await act({ t: 'reports_list', status: S.adminQueueFilter || undefined }); if (j.ok) { S.adminQueue = j.list; renderAdminQueueList(); }
}
function renderAdminQueueList() {
  const el = $('#adminQueueList'); if (!el) return;
  el.innerHTML = S.adminQueue.map(r => reportRowHTML(r, true)).join('') || '<p class="mute">Nothing in the queue.</p>';
}

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now'; if (mins < 60) return mins + 'm ago';
  const hrs = Math.floor(mins / 60); return hrs + 'h ago';
}

function renderStatus(view) {
  view.innerHTML = `<div class="toolbar"><input id="stext" placeholder="What's on your mind?" maxlength="200">
    <select id="scolor">${['#6366f1', '#ec4899', '#22c55e', '#f59e0b', '#0ea5e9', '#ef4444'].map(c => `<option value="${c}" style="background:${c};color:#fff">&nbsp;&nbsp;&nbsp;&nbsp;</option>`).join('')}</select>
    <button data-a="statusPostUI">Post status</button></div>
    <h3>My status</h3><div class="list" id="statusMineList"><p class="mute">Loading...</p></div>
    <h3>Friends</h3><div class="list" id="statusFeedList"><p class="mute">Loading...</p></div>`;
  Promise.all([act({ t: 'status_mine' }), act({ t: 'status_feed' })]).then(([mine, feed]) => {
    if (mine.ok) { S.statusMine = mine.list; renderStatusMineList(); }
    if (feed.ok) { S.statusFeed = feed.list; renderStatusFeedList(); }
  });
}

function renderStatusMineList() {
  const el = $('#statusMineList'); if (!el) return;
  el.innerHTML = S.statusMine.length ? S.statusMine.map(s => `<div class="row"><div class="statuschip" style="background:${esc(s.color)}">${esc(s.text)}</div><div><small class="mute">${s.viewerCount} view${s.viewerCount === 1 ? '' : 's'} &middot; ${timeAgo(s.createdAt)}</small> <button data-a="statusDeleteUI" data-id="${esc(s.id)}">Delete</button></div></div>`).join('') : '<p class="mute">You have no active statuses. They disappear after 24 hours.</p>';
}

function renderStatusFeedList() {
  const el = $('#statusFeedList'); if (!el) return;
  el.innerHTML = S.statusFeed.length ? S.statusFeed.map(entry => `<div class="row"><b>@${esc(entry.owner)}</b><div>${entry.statuses.map(s => `<button class="statuschip" style="background:${esc(s.color)}" data-a="statusViewUI" data-id="${esc(s.id)}">${esc(s.text)}</button>`).join('')}</div></div>`).join('') : '<p class="mute">None of your friends have an active status right now.</p>';
}

function circleMemberRowHTML(c, m) {
  const loc = m.location;
  const locText = loc ? `<a href="https://www.google.com/maps?q=${loc.lat},${loc.lng}" target="_blank" rel="noopener">view on map</a> &middot; ${timeAgo(loc.ts)}` : 'no location shared yet';
  const removeBtn = (c.owner === S.me && m.username !== S.me) ? `<button data-a="circleRemoveMember" data-cid="${esc(c.id)}" data-who="${esc(m.username)}">Remove</button>` : '';
  return `<div class="row"><div>@${esc(m.username)}${m.username === c.owner ? ' (owner)' : ''}<br><small class="mute">${locText}</small></div>${removeBtn}</div>`;
}

function renderCircle(view) {
  const subs = `<div class="toolbar">
    <button data-a="circleSub" data-sub="mine" class="${S.circleSub === 'mine' ? 'on' : ''}">My circles</button>
    <button data-a="circleSub" data-sub="invites" class="${S.circleSub === 'invites' ? 'on' : ''}">Invites${S.circleInvitesMine.length ? ' (' + S.circleInvitesMine.length + ')' : ''}</button>
  </div>`;
  if (S.circleSub === 'invites') {
    view.innerHTML = subs + '<div class="list" id="circleInvitesList"><p class="mute">Loading...</p></div>';
  } else {
    view.innerHTML = subs + `<div class="toolbar"><input id="circlename" placeholder="New circle name"><button data-a="circleCreateUI">Create circle</button></div>
      <div class="toolbar"><button data-a="locationShareToggle">${S.sharingLocation ? 'Stop sharing my location' : 'Share my location with my circles'}</button></div>
      <div id="circleListWrap"><p class="mute">Loading...</p></div>`;
  }
  Promise.all([act({ t: 'circles_mine' }), act({ t: 'circle_invites_mine' })]).then(([mine, invites]) => {
    if (mine.ok) S.circleList = mine.list;
    if (invites.ok) S.circleInvitesMine = invites.list;
    renderCircleLists();
  });
}

function renderCircleLists() {
  const invEl = $('#circleInvitesList');
  if (invEl) invEl.innerHTML = S.circleInvitesMine.length ? S.circleInvitesMine.map(i => `<div class="row"><div>"${esc(i.circleName)}" from @${esc(i.from)}</div><div><button data-a="circleAcceptUI" data-cid="${esc(i.circleId)}">Accept</button> <button data-a="circleDeclineUI" data-cid="${esc(i.circleId)}">Decline</button></div></div>`).join('') : '<p class="mute">No pending invites.</p>';
  const listEl = $('#circleListWrap');
  if (listEl) listEl.innerHTML = S.circleList.length ? S.circleList.map(c => `<div class="profilebox"><h3>${esc(c.name)}</h3>
    <div class="list">${c.members.map(m => circleMemberRowHTML(c, m)).join('')}</div>
    <div class="toolbar"><input id="inv-${esc(c.id)}" placeholder="Invite a friend by username"><button data-a="circleInviteUI" data-cid="${esc(c.id)}">Invite</button></div>
    <button data-a="circleLeaveUI" data-cid="${esc(c.id)}">Leave circle</button></div>`).join('') : '<p class="mute">You are not in any family circles yet.</p>';
}

// ---------------- live streaming (Phase 4e; see server.js for the friends-only, mesh-signaling scope note) ----------------
function renderLive(view) {
  const subs = `<div class="toolbar">
    <button data-a="liveSub" data-sub="watch" class="${S.liveSub === 'watch' ? 'on' : ''}">Watch</button>
    <button data-a="liveSub" data-sub="broadcast" class="${S.liveSub === 'broadcast' ? 'on' : ''}">Broadcast</button>
  </div>`;
  if (watchingStreamId) {
    view.innerHTML = `<div class="roomhead"><button data-a="stopWatching">&larr; Stop watching</button></div><video id="watchVideo" autoplay playsinline class="watchvideo"></video>`;
    return;
  }
  if (S.liveSub === 'broadcast') {
    if (S.myStream) {
      view.innerHTML = subs + `<div class="profilebox"><h3>You're live: ${esc(S.myStream.title)}</h3><p class="mute">${S.myStream.viewerCount} viewer${S.myStream.viewerCount === 1 ? '' : 's'}</p>
        <video id="broadcastPreview" autoplay playsinline muted class="watchvideo"></video>
        <button data-a="streamStopUI">Stop broadcasting</button></div>`;
    } else {
      view.innerHTML = subs + `<div class="profilebox"><h3>Go live</h3><input id="streamtitle" placeholder="Stream title" maxlength="100"><button data-a="streamStartUI">Start broadcasting</button></div>`;
    }
  } else {
    view.innerHTML = subs + `<div class="list" id="liveListWrap"><p class="mute">Loading...</p></div>`;
    act({ t: 'streams_live' }).then(j => { if (j.ok) { S.liveList = j.list; renderLiveListWatch(); } });
  }
}

function renderLiveListWatch() {
  const el = $('#liveListWrap'); if (!el) return;
  el.innerHTML = S.liveList.length ? S.liveList.map(s => `<div class="row"><div><b>@${esc(s.owner)}</b><br><small class="mute">${esc(s.title)} &middot; ${s.viewerCount} viewer${s.viewerCount === 1 ? '' : 's'}</small></div><button data-a="streamJoinUI" data-id="${esc(s.id)}">Watch</button></div>`).join('') : '<p class="mute">None of your friends are live right now.</p>';
}

async function handleViewerJoined(viewerName) {
  if (!broadcastLocalStream) return;
  const pc = new RTCPeerConnection(RTC_CONFIG);
  broadcastLocalStream.getTracks().forEach(t => pc.addTrack(t, broadcastLocalStream));
  pc.onicecandidate = e => { if (e.candidate) act({ t: 'stream_signal', streamId: S.myStream.id, to: viewerName, data: { type: 'ice', candidate: e.candidate } }); };
  viewerPCs.set(viewerName, pc);
  const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
  await act({ t: 'stream_signal', streamId: S.myStream.id, to: viewerName, data: { type: 'offer', sdp: offer } });
  if (S.myStream) { S.myStream.viewerCount = viewerPCs.size; if (S.tab === 'live' && !S.cur) renderTab(); }
}

async function handleStreamSignal(from, data) {
  if (data.type === 'offer') {
    // we are a viewer receiving the streamer's offer
    if (!watchPC) return;
    await watchPC.setRemoteDescription(data.sdp);
    const answer = await watchPC.createAnswer(); await watchPC.setLocalDescription(answer);
    await act({ t: 'stream_signal', streamId: watchingStreamId, to: from, data: { type: 'answer', sdp: answer } });
  } else if (data.type === 'answer') {
    // we are the streamer receiving a viewer's answer
    const pc = viewerPCs.get(from); if (pc) await pc.setRemoteDescription(data.sdp);
  } else if (data.type === 'ice') {
    const pc = viewerPCs.get(from) || (watchingStreamId ? watchPC : null);
    if (pc) try { await pc.addIceCandidate(data.candidate); } catch {}
  }
}

function stopWatchingStream() {
  if (watchPC) { try { watchPC.close(); } catch {} watchPC = null; }
  if (watchingStreamId) act({ t: 'stream_leave', streamId: watchingStreamId });
  watchingStreamId = null;
  if (S.tab === 'live') renderTab();
}

function stopBroadcasting() {
  for (const pc of viewerPCs.values()) try { pc.close(); } catch {}
  viewerPCs.clear();
  if (broadcastLocalStream) { broadcastLocalStream.getTracks().forEach(t => t.stop()); broadcastLocalStream = null; }
  S.myStream = null;
}

function renderShops(view) {
  if (!S.verifyTier) {
    view.innerHTML = `<div class="profilebox"><h3>Verify your ID to use shops</h3>
      <p class="mute">Opening a shop or placing an order requires a quick one-time ID verification.</p>
      <button data-a="verifyStartUI">Verify my ID</button></div>`;
    return;
  }
  if (S.shopDetail) return renderShopDetail(view);
  const subs = `<div class="toolbar">
    <button data-a="shopSub" data-sub="browse" class="${S.shopSub === 'browse' ? 'on' : ''}">Browse</button>
    <button data-a="shopSub" data-sub="mine" class="${S.shopSub === 'mine' ? 'on' : ''}">My shop</button>
    <button data-a="shopSub" data-sub="orders" class="${S.shopSub === 'orders' ? 'on' : ''}">Orders</button>
  </div>`;
  if (S.shopSub === 'browse') {
    view.innerHTML = subs + `<div class="toolbar">
      <input id="shq" placeholder="Search shops" value="${esc(S.shopQuery)}">
      <select id="shcat"><option value="">All categories</option>${['food', 'grocery', 'retail', 'other'].map(c => `<option value="${c}" ${S.shopCategory === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
      <button data-a="shopSearch">Search</button></div>
      <div class="list" id="shoplist">${S.shopList.length ? S.shopList.map(s => `<div class="row storefront-row" data-a="shopOpenDetail" data-id="${esc(s.id)}" style="--accent:${esc(s.accent)}"><span class="storefront-dot"></span><div><b>${s.banner ? esc(s.banner) + ' ' : ''}${esc(s.name)}</b><br><small class="mute">${esc(s.category)}${s.tagline ? ' · ' + esc(s.tagline) : ''}</small></div></div>`).join('') : '<p class="mute">Search for a shop above.</p>'}</div>`;
  } else if (S.shopSub === 'mine') {
    if (!S.storefrontMeta) { act({ t: 'storefront_meta' }).then(j => { if (j.ok) { S.storefrontMeta = j; renderTab(); } }); }
    const meta = S.storefrontMeta || { templates: ['classic'], colors: ['#6366f1'] };
    if (!S.myShop) {
      view.innerHTML = subs + `<div class="profilebox"><h3>Open your shop</h3>
        <input id="shname" placeholder="Shop name">
        <select id="shcat2">${['food', 'grocery', 'retail', 'other'].map(c => `<option value="${c}">${c}</option>`).join('')}</select>
        <select id="shtemplate">${meta.templates.map(t => `<option value="${esc(t)}">${esc(t[0].toUpperCase() + t.slice(1))} template</option>`).join('')}</select>
        <div class="toolbar">${meta.colors.map(c => `<button type="button" class="colorswatch" data-a="shopPickColor" data-target="shaccent" data-color="${esc(c)}" style="background:${esc(c)}"></button>`).join('')}</div>
        <input id="shaccent" type="hidden" value="${esc(meta.colors[0])}">
        <input id="shtagline" placeholder="Tagline (optional)" maxlength="100">
        <input id="shbanner" placeholder="Banner emoji (optional)" maxlength="8">
        <button data-a="shopOpenUI">Open shop</button></div>`;
    } else {
      const s = S.myShop;
      const tierToggle = `<div class="profilebox"><h3>Storefront tier</h3>
        <p class="mute">Tier 1 is a built-in template you customize with colors/text. Tier 2 lets you write your own HTML/JS storefront - it runs sandboxed in your shoppers' browsers and can never see this app's logins, only your shop's own catalog via a small bridge. Tier 3 keeps this app's own storefront page but lets an external system (your own POS, inventory tool, etc.) manage your products and orders directly through an API key - no custom code needed here.</p>
        <div class="toolbar">
          <button data-a="shopSetTierUI" data-tier="template" class="${s.tier !== 'custom' && s.tier !== 'api' ? 'on' : ''}">Tier 1: Template</button>
          <button data-a="shopSetTierUI" data-tier="custom" class="${s.tier === 'custom' ? 'on' : ''}">Tier 2: Custom code</button>
          <button data-a="shopSetTierUI" data-tier="api" class="${s.tier === 'api' ? 'on' : ''}">Tier 3: Partner API</button>
        </div></div>`;
      const itemsBox = `<div class="profilebox"><p class="mute">${esc(s.category)}${s.suspended ? ' — suspended' : ''}${s.tier === 'api' ? ' · products are normally managed via the partner API below, but you can still add/remove them here too' : ''}</p>
        <div class="toolbar"><input id="itname" placeholder="Item name"><input id="itprice" placeholder="Price (R)" type="number" step="0.01"><button data-a="itemAddUI">Add item</button></div>
        <div class="list">${s.items.length ? s.items.map(i => `<div class="row"><b>${esc(i.name)}</b><span>${money(i.priceCents)}</span><button data-a="itemRemoveUI" data-id="${esc(i.id)}">Remove</button></div>`).join('') : '<p class="mute">No items yet.</p>'}</div></div>`;
      if (s.tier === 'custom') {
        view.innerHTML = subs + tierToggle + itemsBox + `<div class="profilebox"><h3>Edit your storefront HTML/JS</h3>
          <p class="mute">Use <code>RSAStorefront.getCatalog()</code> and <code>RSAStorefront.placeOrder(items)</code> from your script to read your items and place a real order on a shopper's behalf - see the starter code for an example.</p>
          <textarea id="shcustomhtml" rows="12" style="width:100%;font-family:monospace;font-size:12px">${esc(s.customHtml || '')}</textarea>
          <button data-a="shopSaveCustomHtmlUI">Save storefront code</button></div>`;
      } else if (s.tier === 'api') {
        const logRows = (s.apiLog || []).map(l => `<div class="row"><small class="mute">${new Date(l.ts).toLocaleString()}</small><span>${esc(l.line)}</span></div>`).join('') || '<p class="mute">No API activity yet.</p>';
        view.innerHTML = subs + tierToggle + storefrontBannerHTML(s, true) + itemsBox + `<div class="profilebox"><h3>Partner API key</h3>
          <p class="mute">Give this key to your own system's integration (header <code>Authorization: Bearer &lt;key&gt;</code>) to manage this shop's products and orders at <code>/api/partner/v1/</code>. The raw key is shown only once, right after you generate it - store it safely.</p>
          ${s.apiKeyPrefix ? `<p>Active key: <code>${esc(s.apiKeyPrefix)}…</code></p>` : '<p class="mute">No API key yet.</p>'}
          <div class="toolbar"><button data-a="partnerKeyGenerateUI">${s.apiKeyPrefix ? 'Regenerate key' : 'Generate API key'}</button>${s.apiKeyPrefix ? '<button class="minor danger" data-a="partnerKeyRevokeUI">Revoke key</button>' : ''}</div>
          </div>
          <div class="profilebox"><h3>Recent API activity</h3><div class="list">${logRows}</div></div>`;
      } else {
        view.innerHTML = subs + tierToggle + storefrontBannerHTML(s, true) + itemsBox + `<div class="profilebox"><h3>Customize storefront</h3>
        <select id="shtemplate2">${meta.templates.map(t => `<option value="${esc(t)}" ${s.template === t ? 'selected' : ''}>${esc(t[0].toUpperCase() + t.slice(1))} template</option>`).join('')}</select>
        <div class="toolbar">${meta.colors.map(c => `<button type="button" class="colorswatch ${s.accent === c ? 'selected' : ''}" data-a="shopPickColor" data-target="shaccent2" data-color="${esc(c)}" style="background:${esc(c)}"></button>`).join('')}</div>
        <input id="shaccent2" type="hidden" value="${esc(s.accent)}">
        <input id="shtagline2" placeholder="Tagline" maxlength="100" value="${esc(s.tagline)}">
        <input id="shbanner2" placeholder="Banner emoji" maxlength="8" value="${esc(s.banner)}">
        <button data-a="shopSaveTemplateUI">Save look</button></div>`;
      }
    }
  } else if (S.shopSub === 'orders') {
    const sellerRows = S.ordersAsSeller.map(o => orderRowHTML(o, true)).join('') || '<p class="mute">No orders on your shop yet.</p>';
    const buyerRows = S.ordersAsBuyer.map(o => orderRowHTML(o, false)).join('') || '<p class="mute">You have not placed any orders yet.</p>';
    view.innerHTML = subs + (S.myShop ? `<h3>Orders on your shop</h3><div class="list">${sellerRows}</div>` : '') + `<h3>Your orders</h3><div class="list">${buyerRows}</div>`;
  }
}

const ORDER_NEXT = { placed: ['accepted', 'rejected'], accepted: ['preparing', 'cancelled'], preparing: ['ready', 'cancelled'], ready: ['out_for_delivery', 'completed'], out_for_delivery: ['completed'] };
const ORDER_CANCELLABLE = ['placed', 'accepted', 'preparing'];

function orderRowHTML(o, asSeller) {
  const lines = o.lines.map(l => `${l.qty}x ${esc(l.name)}`).join(', ');
  let btns = '';
  if (asSeller) btns = (ORDER_NEXT[o.status] || []).filter(n => n !== 'cancelled').map(n => `<button data-a="orderAdvance" data-id="${esc(o.id)}" data-status="${n}">${n.replace(/_/g, ' ')}</button>`).join('');
  else if (ORDER_CANCELLABLE.includes(o.status)) btns = `<button data-a="orderCancel" data-id="${esc(o.id)}">Cancel</button>`;
  return `<div class="row"><div><b>${esc(o.shopName)}</b> &mdash; ${lines}<br><small class="mute">${money(o.total)} &middot; ${esc(o.status)}</small></div><div>${btns}</div></div>`;
}

// Tier 1 storefront customization: a themed banner driven entirely by data the server has already
// validated against a fixed safe set (template name, accent color) - no custom markup or script ever runs
// here, which is exactly what keeps this tier simple and needs-no-sandbox (unlike Tier 2, custom HTML/JS).
function storefrontBannerHTML(s, ownerView) {
  const head = ownerView ? '' : `<div class="roomhead"><button data-a="shopDetailBack">&larr;</button><span class="spacer"></span></div>`;
  const title = `${s.banner ? esc(s.banner) + ' ' : ''}${esc(s.name)}`;
  if (s.template === 'minimal') {
    return `${head}<div class="storefront storefront-minimal" style="--accent:${esc(s.accent)}"><h2>${title}</h2>${s.tagline ? `<p class="mute">${esc(s.tagline)}</p>` : ''}</div>`;
  }
  if (s.template === 'bold') {
    return `${head}<div class="storefront storefront-bold" style="--accent:${esc(s.accent)}"><div class="storefront-banner"><span class="storefront-emoji">${esc(s.banner || '🛍️')}</span><h2>${esc(s.name)}</h2>${s.tagline ? `<p>${esc(s.tagline)}</p>` : ''}</div></div>`;
  }
  // classic (default)
  return `${head}<div class="storefront storefront-classic" style="--accent:${esc(s.accent)}"><div class="storefront-banner"><h2>${title}</h2>${s.tagline ? `<p class="mute">${esc(s.tagline)}</p>` : ''}</div></div>`;
}

function renderShopDetail(view) {
  const s = S.shopDetail;
  if (s.tier === 'custom') {
    // Any unrelated SSE-driven re-render (another push event arriving while this shopper is browsing, including
    // the order push fired by their OWN order going through) calls renderTab() -> renderShopDetail() again.
    // Rebuilding the <iframe> from scratch every time would reload the merchant's storefront and wipe out
    // whatever it was showing (e.g. its own order-confirmation message) the instant an order succeeds - so only
    // (re)create it when the shop being shown has actually changed, not on every incidental re-render.
    if (S.customStorefrontShop === s.id && $('#customStorefrontFrame')) return;
    renderCustomStorefront(view, s); return;
  }
  const cart = S.cart;
  const cartTotal = Object.entries(cart).reduce((sum, [id, qty]) => { const it = s.items.find(i => i.id === id); return sum + (it ? it.priceCents * qty : 0); }, 0);
  view.innerHTML = storefrontBannerHTML(s, false) +
    `<div class="list">${s.items.map(i => `<div class="row"><div><b>${esc(i.name)}</b>${i.desc ? `<br><small class="mute">${esc(i.desc)}</small>` : ''}</div><div>${money(i.priceCents)} <button data-a="cartAdd" data-id="${esc(i.id)}">+</button> ${cart[i.id] ? `<span>${cart[i.id]}</span> <button data-a="cartSub" data-id="${esc(i.id)}">-</button>` : ''}</div></div>`).join('') || '<p class="mute">This shop has no items yet.</p>'}</div>
    <div class="moneybar"><span>Cart: ${money(cartTotal)}</span> <button data-a="checkoutUI" ${cartTotal ? '' : 'disabled'}>Checkout</button></div>`;
}

// ---------------- tier 2: sandboxed custom HTML/JS storefronts (Phase 6b) ----------------
// A merchant's customHtml is untrusted code that this app did not write and cannot fully sanitize, so it
// is never trusted directly: it only ever runs inside an iframe with sandbox="allow-scripts allow-forms"
// and deliberately NO allow-same-origin. That gives the iframe content a unique opaque ("null") origin on
// every load - it can execute script, but it has no cookies, no access to this page's DOM/localStorage, and
// cannot make an authenticated same-origin fetch to our own API even if it tries. The only way it can do
// anything useful (show the shop's catalog, place a real order) is through the small postMessage bridge
// below, which the PARENT (this trusted code, with the real logged-in session) mediates end to end - the
// iframe never gets a session token of any kind, ever.
// It's loaded via `src` pointing at the server's own dedicated /storefront-frame/<id> route, NOT `srcdoc` -
// a `srcdoc` document inherits this page's strict Content-Security-Policy (script-src 'self'), which would
// block every merchant's inline <script>; a separate response can carry its own, deliberately relaxed CSP
// instead, which is safe only because the sandbox (not the CSP) is what actually isolates this content.
function renderCustomStorefront(view, s) {
  view.innerHTML = `<div class="roomhead"><button data-a="shopDetailBack">&larr;</button><b>${esc(s.name)}</b><span class="spacer"></span><small class="mute">Custom storefront</small></div>
    <iframe id="customStorefrontFrame" class="customstorefront" sandbox="allow-scripts allow-forms" src="/storefront-frame/${encodeURIComponent(s.id)}"></iframe>`;
  S.customStorefrontShop = s.id; S.customStorefrontFrameEl = $('#customStorefrontFrame');
}
function askPinForCustomOrder() {
  return new Promise(resolve => {
    const wrap = document.createElement('div'); wrap.className = 'modal';
    wrap.innerHTML = `<div class="modalbox"><h3>Checkout</h3><div class="mb"><input id="customchkpin" placeholder="PIN (if required)" type="password"></div><div class="mbtns"><button data-x="cancel">Cancel</button><button data-x="ok">Place order</button></div></div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('[data-x="cancel"]').onclick = () => { wrap.remove(); resolve(null); };
    wrap.querySelector('[data-x="ok"]').onclick = () => { const pin = wrap.querySelector('#customchkpin').value; wrap.remove(); resolve(pin); };
  });
}
window.addEventListener('message', async e => {
  const d = e.data; if (!d || d.source !== 'rsa-storefront') return;
  const frame = S.customStorefrontFrameEl; if (!frame || e.source !== frame.contentWindow) return; // only trust messages from the one storefront iframe we actually rendered
  const shopId = S.customStorefrontShop;
  const reply = (ok, result, error) => frame.contentWindow.postMessage({ source: 'rsa-storefront-reply', reqId: d.reqId, ok, result, error }, '*');
  try {
    if (d.type === 'getCatalog') {
      const j = await act({ t: 'shop_view', id: shopId }); if (!j.ok) throw new Error(j.error);
      reply(true, j.shop.items.map(i => ({ id: i.id, name: i.name, desc: i.desc || '', priceCents: i.priceCents })));
    } else if (d.type === 'placeOrder') {
      const items = Array.isArray(d.payload && d.payload.items) ? d.payload.items : [];
      if (!items.length) throw new Error('No items specified');
      const pin = await askPinForCustomOrder();
      if (pin === null) throw new Error('Cancelled');
      const j = await act({ t: 'order_place', shop: shopId, items, pin }); if (!j.ok) throw new Error(j.error);
      upsertById(S.ordersAsBuyer, j.order); toast('Order placed');
      reply(true, { orderId: j.order.id });
    } else {
      throw new Error('Unknown request type');
    }
  } catch (err) { reply(false, null, err.message); }
});

const RIDE_NEXT = { matched: ['arrived', 'cancelled'], arrived: ['in_progress', 'cancelled'], in_progress: ['completed'] };
const RIDE_CANCELLABLE = ['requested', 'matched'];

function rideRowHTML(r, asDriver) {
  let btns = '';
  if (asDriver) btns = (RIDE_NEXT[r.status] || []).filter(n => n !== 'cancelled').map(n => `<button data-a="rideAdvance" data-id="${esc(r.id)}" data-status="${n}">${n.replace(/_/g, ' ')}</button>`).join('');
  else if (RIDE_CANCELLABLE.includes(r.status)) btns = `<button data-a="rideCancel" data-id="${esc(r.id)}">Cancel</button>`;
  const mapLinks = r.pickupMapUrl ? ` &middot; <a href="${esc(r.pickupMapUrl)}" target="_blank" rel="noopener">pickup</a>/<a href="${esc(r.dropoffMapUrl)}" target="_blank" rel="noopener">dropoff</a> on map` : '';
  return `<div class="row"><div><b>${esc(r.pickup)} &rarr; ${esc(r.dropoff)}</b><br><small class="mute">${r.km}km &middot; ${money(r.fare)} &middot; ${esc(r.status)}${r.driver ? ' &middot; driver: @' + esc(r.driver) : ''}${mapLinks}</small></div><div>${btns}</div></div>`;
}

let addressesLoadedForRides = false;
function renderRides(view) {
  if (!addressesLoadedForRides) {
    addressesLoadedForRides = true;
    act({ t: 'addresses_mine' }).then(j => { if (j.ok) { S.addresses = j.list; if (S.tab === 'rides') renderTab(); } });
  }
  if (!S.verifyTier) {
    view.innerHTML = `<div class="profilebox"><h3>Verify your ID to use rides</h3>
      <p class="mute">Requesting a ride or driving requires a quick one-time ID verification.</p>
      <button data-a="verifyStartUI">Verify my ID</button></div>`;
    return;
  }
  const subs = `<div class="toolbar">
    <button data-a="rideSub" data-sub="request" class="${S.rideSub === 'request' ? 'on' : ''}">Request</button>
    <button data-a="rideSub" data-sub="drive" class="${S.rideSub === 'drive' ? 'on' : ''}">Drive</button>
  </div>`;
  const activeRide = S.ridesAsRider.find(r => ['requested', 'matched', 'arrived', 'in_progress'].includes(r.status));
  if (S.rideSub === 'request') {
    const history = S.ridesAsRider.map(r => rideRowHTML(r, false)).join('') || '<p class="mute">No rides yet.</p>';
    const addrOptions = (selected) => `<option value="">Other (type manually)</option>` + S.addresses.map(a => `<option value="${esc(a.id)}" ${selected === a.id ? 'selected' : ''}>${esc(a.label)} - ${esc(a.text)}</option>`).join('');
    view.innerHTML = subs + (activeRide ? `<h3>Your current ride</h3><div class="list">${rideRowHTML(activeRide, false)}</div>` : `<div class="profilebox">
      ${S.addresses.length ? `<label class="mute">Pickup</label><select id="rpickupAddr">${addrOptions()}</select>
      <label class="mute">Dropoff</label><select id="rdropoffAddr">${addrOptions()}</select>` : ''}
      <input id="rpickup" placeholder="Pickup"><input id="rdropoff" placeholder="Dropoff"><input id="rkm" placeholder="Distance (km)" type="number" step="0.1">
      <p class="mute" id="rfare"></p>
      <button data-a="rideRequestUI">Request ride</button></div>`) +
      `<h3>History</h3><div class="list">${history}</div>`;
    if (!activeRide) {
      const km = $('#rkm'); if (km) km.oninput = () => { const v = Number(km.value); $('#rfare').textContent = v > 0 ? 'Estimated fare: ' + money(1500 + 800 * v) : ''; };
      const updateFromAddrs = () => {
        const pid = $('#rpickupAddr') && $('#rpickupAddr').value, did = $('#rdropoffAddr') && $('#rdropoffAddr').value;
        const pa = S.addresses.find(a => a.id === pid), da = S.addresses.find(a => a.id === did);
        if (pa) { $('#rpickup').value = pa.label; $('#rpickup').disabled = true; } else { $('#rpickup').disabled = false; }
        if (da) { $('#rdropoff').value = da.label; $('#rdropoff').disabled = true; } else { $('#rdropoff').disabled = false; }
        if (pa && da) {
          const R = 6371, toRad = d => d * Math.PI / 180;
          const dLat = toRad(da.lat - pa.lat), dLng = toRad(da.lng - pa.lng);
          const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(pa.lat)) * Math.cos(toRad(da.lat)) * Math.sin(dLng / 2) ** 2;
          const d = R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
          $('#rkm').value = d.toFixed(1); $('#rkm').disabled = true;
          $('#rfare').textContent = 'Real distance between your saved addresses: ' + d.toFixed(1) + 'km · Estimated fare: ' + money(1500 + 800 * d);
        } else { $('#rkm').disabled = false; }
      };
      const pSel = $('#rpickupAddr'), dSel = $('#rdropoffAddr');
      if (pSel) pSel.onchange = updateFromAddrs; if (dSel) dSel.onchange = updateFromAddrs;
    }
  } else {
    const myActive = S.ridesAsDriver.find(r => ['matched', 'arrived', 'in_progress'].includes(r.status));
    const availableRows = S.ridesAvailable.map(r => `<div class="row"><div><b>${esc(r.pickup)} &rarr; ${esc(r.dropoff)}</b><br><small class="mute">${r.km}km &middot; ${money(r.fare)}</small></div><button data-a="rideAccept" data-id="${esc(r.id)}">Accept</button></div>`).join('') || '<p class="mute">No ride requests waiting.</p>';
    view.innerHTML = subs + `<div class="toolbar"><button data-a="driverToggle">${S.driverOnline ? 'Go offline' : 'Go online'}</button> <span class="mute">${S.driverOnline ? 'Online' : 'Offline'}</span></div>` +
      (myActive ? `<h3>Your current trip</h3><div class="list">${rideRowHTML(myActive, true)}</div>` : (S.driverOnline ? `<h3>Available ride requests</h3><div class="list">${availableRows}</div>` : '<p class="mute">Go online to see ride requests.</p>'));
  }
}

function renderRoom(id) {
  const r = S.rooms[id]; if (!r) { S.cur = null; return renderTab(); }
  const view = $('#view');
  const callBtns = r.kind === 'dm' ? `<button data-a="callStart" data-media="audio">Call</button><button data-a="callStart" data-media="video">Video</button>` : '';
  view.innerHTML = `<div class="roomhead"><button data-a="back">&larr;</button><b>${esc(r.name || r.kind)}</b> <span id="e2eBadge" class="mute"></span><span class="spacer"></span>${callBtns}</div>
    <div class="log" id="log"></div>
    <div class="moneybar"><button data-a="sendMoneyUI">Send money</button> <button data-a="stickerPickerUI">Stickers</button></div>
    <form class="composer" id="composer"><input id="msgbox" placeholder="Message" autocomplete="off"><button>Send</button></form>`;
  act({ t: 'history', room: id }).then(j => { if (j.ok) j.list.forEach(appendMsg); });
  if (r.kind === 'dm') updateE2EBadge(r);
}

async function updateE2EBadge(r) {
  if (!e2e.ready) { const b = $('#e2eBadge'); if (b) b.innerHTML = `<button class="minor" data-a="e2eUnlockUI">🔓 Unlock encryption</button>`; return; }
  const peer = r.members.find(x => x !== S.me);
  const peerPub = await e2eGetPeerPublicKey(peer);
  const b = $('#e2eBadge'); if (!b || S.cur !== r.id) return; // room may have changed while this was in flight
  b.textContent = peerPub ? '🔒 Encrypted' : '';
}

// ---------------- calls (WebRTC signaling over SSE; see server.js for the Phase 4c scope note) ----------------
// A public STUN server is used so real users behind NAT can connect; this sandbox's own network allowlist
// cannot verify it is reachable, but two same-device/same-network peers (including our own tests) connect
// fine via host ICE candidates alone, with or without STUN.
const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let call = null; // { callId, peer, media, pc, localStream, role: 'caller'|'callee', status }

function callOverlayHTML() {
  if (!call) return '';
  const label = call.status === 'ringing-out' ? 'Calling @' + esc(call.peer) + '...' : call.status === 'ringing-in' ? '@' + esc(call.peer) + ' is calling...' : 'In call with @' + esc(call.peer);
  const actions = call.status === 'ringing-in'
    ? `<button data-a="callAccept">Accept</button><button data-a="callDecline">Decline</button>`
    : `<button data-a="callEnd">${call.status === 'ringing-out' ? 'Cancel' : 'End call'}</button>`;
  const videoEls = call.media === 'video' ? `<div class="callvideos"><video id="localVideo" autoplay playsinline muted></video><video id="remoteVideo" autoplay playsinline></video></div>` : `<audio id="remoteAudio" autoplay></audio>`;
  return `<div class="calloverlay" id="calloverlay"><div class="callbox"><p>${label}</p>${videoEls}<div class="mbtns">${actions}</div></div></div>`;
}

function renderCallOverlay() {
  let el = $('#calloverlay'); if (el) el.remove();
  if (!call) return;
  document.body.insertAdjacentHTML('beforeend', callOverlayHTML());
  if (call.localStream && call.media === 'video') { const lv = $('#localVideo'); if (lv) lv.srcObject = call.localStream; }
  if (call.remoteStream) {
    const rv = call.media === 'video' ? $('#remoteVideo') : $('#remoteAudio');
    if (rv) rv.srcObject = call.remoteStream;
  }
}

function teardownCall() {
  if (call) {
    if (call.pc) try { call.pc.close(); } catch {}
    if (call.localStream) call.localStream.getTracks().forEach(t => t.stop());
  }
  call = null; renderCallOverlay();
}

async function makePeerConnection(peer, media) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc.onicecandidate = e => { if (e.candidate && call) act({ t: 'call_ice', callId: call.callId, candidate: e.candidate }); };
  pc.ontrack = e => { if (call) { call.remoteStream = e.streams[0]; renderCallOverlay(); } };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: media === 'video' });
  stream.getTracks().forEach(t => pc.addTrack(t, stream));
  return { pc, stream };
}

async function handleCallEvent(d) {
  if (d.t === 'call_invite') {
    if (call) { act({ t: 'call_decline', callId: d.callId }); return; } // already busy
    call = { callId: d.callId, peer: d.from, media: d.media, remoteSdp: d.sdp, status: 'ringing-in' };
    renderCallOverlay();
  } else if (d.t === 'call_answer') {
    if (!call || call.callId !== d.callId) return;
    await call.pc.setRemoteDescription(d.sdp);
    call.status = 'active'; renderCallOverlay();
  } else if (d.t === 'call_ice') {
    if (!call || call.callId !== d.callId || !call.pc) return;
    try { await call.pc.addIceCandidate(d.candidate); } catch {}
  } else if (d.t === 'call_declined' || d.t === 'call_end') {
    if (!call || call.callId !== d.callId) return;
    toast(d.t === 'call_declined' ? 'Call declined' : 'Call ended');
    teardownCall();
  }
}

function cardHTML(m) {
  const mine = m.from === S.me;
  return `<div class="bub ${mine ? 'out' : 'in'}" data-mid="${esc(m.id)}"><b>@${esc(m.from)}</b> sent R${(m.cents / 100).toFixed(2)}</div>`;
}

function appendMsg(m) {
  const log = $('#log'); if (!log) return;
  const mine = m.from === S.me;
  const div = document.createElement('div');
  if (m.type === 'transfer') { log.insertAdjacentHTML('beforeend', cardHTML(m)); log.scrollTop = log.scrollHeight; return; }
  div.className = 'bub ' + (m.from === 'system' ? 'sys' : mine ? 'out' : 'in');
  if (m.from === 'system') { div.innerHTML = `<i>${esc(m.text)}</i>`; log.appendChild(div); log.scrollTop = log.scrollHeight; return; }
  if (m.type === 'sticker') {
    const stk = (S.stickerCatalog || []).find(s => s.id === m.stickerId);
    div.innerHTML = `<b>@${esc(m.from)}</b><div class="sticker">${stk ? esc(stk.emoji) : '❔'}</div>`;
    log.appendChild(div); log.scrollTop = log.scrollHeight; return;
  }
  if (m.e2e) {
    div.innerHTML = `<b>@${esc(m.from)}</b> <i class="mute">🔒 Decrypting...</i>`;
    log.appendChild(div); log.scrollTop = log.scrollHeight;
    decryptBubble(m, div);
    return;
  }
  div.innerHTML = `<b>@${esc(m.from)}</b> ${esc(m.text)}`;
  log.appendChild(div); log.scrollTop = log.scrollHeight;
}

// The "peer" for deriving the shared AES key is always the other member of this DM room, whichever
// direction the message went - ECDH(myPriv, peerPub) === ECDH(peerPriv, myPub), so the same derivation
// correctly decrypts both messages I sent and messages I received.
async function decryptBubble(m, div) {
  const room = S.rooms[S.cur];
  const peer = room ? room.members.find(x => x !== S.me) : m.from;
  const text = await e2eDecryptFrom(peer, m.ct, m.iv);
  if (!div.isConnected) return; // the room changed before decryption finished
  div.innerHTML = text === null
    ? `<b>@${esc(m.from)}</b> <i class="mute">🔒 Could not decrypt this message on this device.</i>`
    : `<b>@${esc(m.from)}</b> ${esc(text)}`;
}

// Several actions (order_place, ride_request) push an SSE event to the acting user before the HTTP
// response returns, so the SSE handler can beat the fetch() response and already insert the record; an
// unconditional unshift here would then double it up. Upsert by id instead, from both code paths.
function upsertById(list, item) { const i = list.findIndex(x => x.id === item.id); if (i >= 0) list[i] = item; else list.unshift(item); }

function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), 3500);
}
function modal(title, body, okLabel, onOk) {
  const wrap = document.createElement('div'); wrap.className = 'modal';
  wrap.innerHTML = `<div class="modalbox"><h3>${esc(title)}</h3><div class="mb">${body}</div><div class="mbtns"><button data-x="cancel">Cancel</button><button data-x="ok">${esc(okLabel)}</button></div></div>`;
  document.body.appendChild(wrap);
  wrap.querySelector('[data-x="cancel"]').onclick = () => wrap.remove();
  wrap.querySelector('[data-x="ok"]').onclick = async () => { const ok = await onOk(); if (ok !== false) wrap.remove(); };
}

// ---------------- end-to-end encryption for DMs (Phase 5d) ----------------
// Real ECDH (P-256) key agreement + AES-256-GCM via the browser's native SubtleCrypto - no crypto library
// of our own, and this server never sees plaintext or a private key in the clear. See README for the full
// design and its honest limits (DMs only; no forward secrecy - a single long-term keypair per account, not
// a Signal-style ratchet; the private key is cached per-browser in IndexedDB and recovered on a new
// device/browser by re-deriving its wrapping key from the account password, which this server never holds).
const E2E_DB_NAME = 'rsachat-e2e', E2E_STORE = 'keys';
function e2eDbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(E2E_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(E2E_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function e2eDbGet(key) {
  try {
    const db = await e2eDbOpen();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(E2E_STORE, 'readonly'); const req = tx.objectStore(E2E_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null); req.onerror = () => reject(req.error);
    });
  } catch { return null; }
}
async function e2eDbSet(key, value) {
  try {
    const db = await e2eDbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(E2E_STORE, 'readwrite'); tx.objectStore(E2E_STORE).put(value, key);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  } catch { /* best-effort cache only - a failed write just means recovery falls back to the server's wrapped bundle next time */ }
}
function e2eB64(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); }
function e2eUnb64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }

const e2e = { myPrivateKey: null, myPublicKeyB64: null, ready: false, peerPubCache: new Map(), aesKeyCache: new Map() };

async function e2eDeriveWrapKey(username, password, saltB64) {
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(username + ':' + password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: e2eUnb64(saltB64), iterations: 150000, hash: 'SHA-256' }, baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Sets up this device for E2E: loads a cached private key if this browser already has one; otherwise, if
// a password is available (a fresh login/register, or an explicit "unlock" prompt), tries to recover the
// account's existing key from the server's password-wrapped bundle (a new device, same account); and only
// generates a brand-new keypair if the account genuinely has none yet. It deliberately never silently
// generates a replacement keypair when a bundle exists but fails to unwrap (wrong password) - that would
// orphan every peer who already has the real public key. Returns true if E2E is ready to use afterwards.
async function ensureE2EKeys(username, password) {
  const cacheKey = username.toLowerCase();
  try {
    const cached = await e2eDbGet(cacheKey);
    if (cached && cached.privateKeyJwk && cached.pub) {
      e2e.myPrivateKey = await crypto.subtle.importKey('jwk', cached.privateKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
      e2e.myPublicKeyB64 = cached.pub; e2e.ready = true; return true;
    }
    if (!password) { e2e.ready = false; return false; } // nothing cached on this device/browser, and nothing to recover with
    const bundle = await act({ t: 'e2e_get_my_wrapped' });
    if (bundle.ok && bundle.wrapped && bundle.pub) {
      const wrapKey = await e2eDeriveWrapKey(cacheKey, password, bundle.wrapped.salt);
      const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: e2eUnb64(bundle.wrapped.iv) }, wrapKey, e2eUnb64(bundle.wrapped.ct));
      const privateKeyJwk = JSON.parse(new TextDecoder().decode(ptBuf));
      e2e.myPrivateKey = await crypto.subtle.importKey('jwk', privateKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
      e2e.myPublicKeyB64 = bundle.pub; e2e.ready = true;
      await e2eDbSet(cacheKey, { privateKeyJwk, pub: bundle.pub });
      return true;
    }
    // Genuinely first time: no local cache, no server bundle. Generate a real new keypair.
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
    const pub = e2eB64(await crypto.subtle.exportKey('raw', pair.publicKey));
    const privateKeyJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const wrapKey = await e2eDeriveWrapKey(cacheKey, password, e2eB64(salt));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, new TextEncoder().encode(JSON.stringify(privateKeyJwk)));
    const j = await act({ t: 'e2e_set_keys', pub, wrappedCt: e2eB64(ct), wrappedIv: e2eB64(iv), salt: e2eB64(salt) });
    if (!j.ok) { e2e.ready = false; return false; }
    e2e.myPrivateKey = pair.privateKey; e2e.myPublicKeyB64 = pub; e2e.ready = true;
    await e2eDbSet(cacheKey, { privateKeyJwk, pub });
    return true;
  } catch (err) {
    console.warn('E2E key setup failed (likely a wrong password while unlocking) - messages will fall back to unencrypted.', err);
    e2e.ready = false; return false;
  }
}

async function e2eGetPeerPublicKey(username) {
  const key = username.toLowerCase();
  if (e2e.peerPubCache.has(key)) return e2e.peerPubCache.get(key);
  const j = await act({ t: 'e2e_get_keys', username: key });
  if (!j.ok || !j.pub) { e2e.peerPubCache.set(key, null); return null; }
  const pubKey = await crypto.subtle.importKey('raw', e2eUnb64(j.pub), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  e2e.peerPubCache.set(key, pubKey);
  return pubKey;
}
async function e2eSharedKeyWith(username) {
  const key = username.toLowerCase();
  if (e2e.aesKeyCache.has(key)) return e2e.aesKeyCache.get(key);
  if (!e2e.ready) return null;
  const peerPub = await e2eGetPeerPublicKey(key); if (!peerPub) return null;
  const aesKey = await crypto.subtle.deriveKey({ name: 'ECDH', public: peerPub }, e2e.myPrivateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  e2e.aesKeyCache.set(key, aesKey);
  return aesKey;
}
async function e2eEncryptFor(username, text) {
  const aesKey = await e2eSharedKeyWith(username); if (!aesKey) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, new TextEncoder().encode(text));
  return { ct: e2eB64(ctBuf), iv: e2eB64(iv) };
}
async function e2eDecryptFrom(username, ct, iv) {
  try {
    const aesKey = await e2eSharedKeyWith(username); if (!aesKey) return null;
    const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: e2eUnb64(iv) }, aesKey, e2eUnb64(ct));
    return new TextDecoder().decode(ptBuf);
  } catch { return null; }
}

async function doAuth(e) {
  e.preventDefault();
  const username = $('#ln').value.trim(), password = $('#lp').value;
  const j = await act({ t: S.mode, username, password });
  if (!j.ok) { $('#autherr').textContent = j.error; return; }
  S.me = j.me; $('#autherr').textContent = ''; showApp();
  ensureE2EKeys(username, password); // fire-and-forget - doesn't block getting into the app
}

const A = {
  auth: doAuth,
  switchMode: () => {
    S.mode = S.mode === 'login' ? 'register' : 'login';
    $('#lbtn').textContent = S.mode === 'login' ? 'Log in' : 'Create account';
    document.querySelector('[data-a="switchMode"]').textContent = S.mode === 'login' ? 'New here? Create an account' : 'Have an account? Log in';
  },
  tab: el => { S.tab = el.dataset.tab; S.cur = null; document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b === el)); renderTab(); },
  back: () => { S.cur = null; renderTab(); },
  openRoom: el => { S.cur = el.dataset.id; renderTab(); },
  addFriend: async () => {
    const to = $('#fn').value.trim(); if (!to) return;
    const j = await act({ t: 'friend_request', to }); if (!j.ok) { alert(j.error); return; }
    toast(j.accepted ? 'You are now friends' : 'Request sent'); $('#fn').value = ''; renderTab();
  },
  acceptFriend: async el => { const j = await act({ t: 'friend_accept', from: el.dataset.who }); if (!j.ok) alert(j.error); },
  declineFriend: async el => { const j = await act({ t: 'friend_decline', from: el.dataset.who }); if (!j.ok) alert(j.error); },
  openDm: async el => { const j = await act({ t: 'open_dm', who: el.dataset.who }); if (j.ok) { S.rooms[j.room.id] = j.room; S.cur = j.room.id; S.tab = 'chats'; renderTab(); } else alert(j.error); },
  newGroupUI: () => {
    modal('New group', '<input id="gname" placeholder="Group name"><input id="gmembers" placeholder="Usernames, comma-separated">', 'Create', async () => {
      const name = $('#gname').value.trim(); const members = $('#gmembers').value.split(',').map(s => s.trim()).filter(Boolean);
      const j = await act({ t: 'new_group', name, members }); if (!j.ok) { alert(j.error); return false; }
      S.rooms[j.room.id] = j.room; S.cur = j.room.id; renderTab(); return true;
    });
  },
  sendMoneyUI: () => {
    if (!S.cur) return; const r = S.rooms[S.cur]; const to = r.members.find(m => m !== S.me);
    modal('Send money', `<input id="smamt" placeholder="Amount (R)" type="number" step="0.01"><input id="smpin" placeholder="PIN (if required)" type="password">`, 'Send', async () => {
      const cents = Math.round(Number($('#smamt').value) * 100);
      const j = await act({ t: 'send_money', to, cents, pin: $('#smpin').value }); if (!j.ok) { alert(j.error); return false; }
      return true;
    });
  },
  addressAddUI: () => {
    modal('Add an address', `<input id="addrLabel" placeholder="Label (e.g. Home, Work)" maxlength="40">
      <input id="addrText" placeholder="Address / description" maxlength="160">
      <input id="addrLat" placeholder="Latitude (e.g. -26.2041)" type="number" step="any">
      <input id="addrLng" placeholder="Longitude (e.g. 28.0473)" type="number" step="any">
      <p class="mute">No live map search is reachable from here - look the coordinates up once on any maps site and enter them.</p>`, 'Save', async () => {
      const label = $('#addrLabel').value.trim(), text = $('#addrText').value.trim();
      const lat = Number($('#addrLat').value), lng = Number($('#addrLng').value);
      const j = await act({ t: 'address_add', label, text, lat, lng }); if (!j.ok) { alert(j.error); return false; }
      S.addresses.push({ ...j.address, mapUrl: 'https://www.google.com/maps?q=' + lat + ',' + lng });
      renderAddressesList(); return true;
    });
  },
  addressRemoveUI: async el => {
    const j = await act({ t: 'address_remove', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    S.addresses = S.addresses.filter(a => a.id !== el.dataset.id); renderAddressesList();
  },
  bankDepositUI: () => {
    modal('Deposit from bank', `<input id="bdamt" placeholder="Amount (R)" type="number" step="0.01">`, 'Continue', async () => {
      const cents = Math.round(Number($('#bdamt').value) * 100);
      const j = await act({ t: 'bank_deposit_request', cents }); if (!j.ok) { alert(j.error); return false; }
      window.open(j.redirectUrl, '_blank');
      toast('Approve the payment in the window that opened, then check back here');
      act({ t: 'bank_tx_mine' }).then(r => { if (r.ok) { S.bankTxMine = r.list; renderBankTxList(); } });
      return true;
    });
  },
  bankWithdrawUI: () => {
    modal('Withdraw to bank', `<p class="mute">Balance: R${(S.balance / 100).toFixed(2)}</p><input id="bwamt" placeholder="Amount (R)" type="number" step="0.01">`, 'Withdraw', async () => {
      const cents = Math.round(Number($('#bwamt').value) * 100);
      const j = await act({ t: 'bank_withdraw_request', cents }); if (!j.ok) { alert(j.error); return false; }
      toast('Withdrawal requested - it will settle shortly');
      act({ t: 'bank_tx_mine' }).then(r => { if (r.ok) { S.bankTxMine = r.list; renderBankTxList(); } });
      return true;
    });
  },
  pinUI: () => {
    modal(S.hasPin ? 'Change payment PIN' : 'Set up payment PIN', '<input id="pinbox" placeholder="4-6 digit PIN" type="password">', 'Save', async () => {
      const j = await act({ t: 'set_pin', pin: $('#pinbox').value }); if (!j.ok) { alert(j.error); return false; }
      S.hasPin = true; renderTab(); return true;
    });
  },
  logout: async () => { await act({ t: 'logout' }); location.reload(); },

  dataExportUI: async () => {
    const j = await act({ t: 'data_export' }); if (!j.ok) { alert(j.error); return; }
    const blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `rsa-chat-data-${S.me}.json`; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('Your data has downloaded');
  },
  dataDeleteUI: () => {
    modal('Delete your account', `<p class="mute">This permanently deletes your account. It cannot be undone. Your wallet balance must be R0 first, and you can't have an order or ride still in progress.</p>
      <input id="delPassword" type="password" placeholder="Your password">
      <input id="delConfirm" placeholder="Type DELETE to confirm">`, 'Delete my account', async () => {
      const password = $('#delPassword').value, confirm = $('#delConfirm').value.trim();
      const j = await act({ t: 'data_delete', password, confirm }); if (!j.ok) { alert(j.error); return false; }
      alert('Your account has been deleted.'); location.reload(); return true;
    });
  },

  sessionRevokeUI: async el => {
    const j = await act({ t: 'sessions_revoke', publicId: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    if (j.wasCurrent) { location.reload(); return; }
    S.sessionsMine = S.sessionsMine.filter(s => s.publicId !== el.dataset.id); renderSessionsList(); toast('Device logged out');
  },

  e2eUnlockUI: () => {
    modal('Unlock encryption', '<p class="mute">This is a new device/browser for end-to-end encrypted chats. Enter your password to unlock your existing encryption key.</p><input id="e2ePass" type="password" placeholder="Password">', 'Unlock', async () => {
      const ok = await ensureE2EKeys(S.me, $('#e2ePass').value);
      if (!ok) { alert('Wrong password, or encryption could not be unlocked.'); return false; }
      if (S.cur) renderRoom(S.cur);
      toast('Encryption unlocked on this device'); return true;
    });
  },

  reportUI: el => {
    const targetType = el.dataset.type, targetId = el.dataset.id;
    modal(`Report @${targetId}`, '<input id="repReason" placeholder="Reason (required)" maxlength="200"><textarea id="repNote" placeholder="More detail (optional)" maxlength="500"></textarea>', 'Submit report', async () => {
      const reason = $('#repReason').value.trim(); if (!reason) { alert('Please give a reason'); return false; }
      const j = await act({ t: 'report_submit', targetType, targetId, reason, note: $('#repNote').value.trim() });
      if (!j.ok) { alert(j.error); return false; }
      toast('Report submitted'); return true;
    });
  },
  adminResolveUI: async el => {
    const resolution = prompt('Resolution note (optional):') || '';
    const j = await act({ t: 'report_resolve', id: el.dataset.id, status: el.dataset.status, resolution });
    if (!j.ok) { alert(j.error); return; }
    loadAdminQueue(); toast('Report updated');
  },
  adminSuspendUI: async el => {
    if (!confirm(`Suspend @${el.dataset.id}? They will be logged out everywhere immediately.`)) return;
    const j = await act({ t: 'user_suspend', username: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    toast('User suspended');
  },
  adminUnsuspendUI: async el => {
    const j = await act({ t: 'user_unsuspend', username: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    toast('User unsuspended');
  },
  queueFilterApply: () => { S.adminQueueFilter = $('#queueFilter').value; loadAdminQueue(); },

  verifyStartUI: () => {
    modal('Verify your ID', '<input id="vname" placeholder="Full name as on your ID">', 'Verify', async () => {
      const j = await act({ t: 'verify_start', name: $('#vname').value.trim() }); if (!j.ok) { alert(j.error); return false; }
      S.verifyTier = j.verifyTier; renderTab(); return true;
    });
  },
  shopSub: el => { S.shopSub = el.dataset.sub; renderTab(); },
  shopSearch: async () => {
    S.shopQuery = $('#shq').value.trim(); S.shopCategory = $('#shcat').value;
    const j = await act({ t: 'shops_browse', q: S.shopQuery, category: S.shopCategory }); if (!j.ok) { alert(j.error); return; }
    S.shopList = j.list; renderTab();
  },
  shopOpenDetail: async el => {
    const j = await act({ t: 'shop_view', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    S.shopDetail = j.shop; S.cart = {}; renderTab();
  },
  shopDetailBack: () => { S.shopDetail = null; S.cart = {}; renderTab(); },
  cartAdd: el => { const id = el.dataset.id; S.cart[id] = (S.cart[id] || 0) + 1; renderTab(); },
  cartSub: el => { const id = el.dataset.id; S.cart[id] = (S.cart[id] || 0) - 1; if (S.cart[id] <= 0) delete S.cart[id]; renderTab(); },
  checkoutUI: () => {
    const s = S.shopDetail; if (!s) return;
    modal('Checkout', '<input id="chkpin" placeholder="PIN (if required)" type="password">', 'Place order', async () => {
      const items = Object.entries(S.cart).map(([id, qty]) => ({ id, qty }));
      const j = await act({ t: 'order_place', shop: s.id, items, pin: $('#chkpin').value }); if (!j.ok) { alert(j.error); return false; }
      upsertById(S.ordersAsBuyer, j.order); S.shopDetail = null; S.cart = {}; S.shopSub = 'orders'; toast('Order placed'); renderTab(); return true;
    });
  },
  shopOpenUI: async () => {
    const name = $('#shname').value.trim(); const category = $('#shcat2').value;
    const template = $('#shtemplate').value, accent = $('#shaccent').value, tagline = $('#shtagline').value.trim(), banner = $('#shbanner').value.trim();
    const j = await act({ t: 'shop_open', name, category, template, accent, tagline, banner }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; renderTab();
  },
  shopPickColor: el => {
    const target = $('#' + el.dataset.target); if (target) target.value = el.dataset.color;
    el.parentElement.querySelectorAll('.colorswatch').forEach(b => b.classList.toggle('selected', b === el));
  },
  shopSaveTemplateUI: async () => {
    const template = $('#shtemplate2').value, accent = $('#shaccent2').value, tagline = $('#shtagline2').value.trim(), banner = $('#shbanner2').value.trim();
    const j = await act({ t: 'shop_set_template', template, accent, tagline, banner }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; renderTab(); toast('Storefront updated');
  },
  shopSetTierUI: async el => {
    const j = await act({ t: 'shop_set_tier', tier: el.dataset.tier }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; renderTab();
  },
  shopSaveCustomHtmlUI: async () => {
    const html = $('#shcustomhtml').value;
    const j = await act({ t: 'shop_set_custom_html', html }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; toast('Storefront code saved');
  },
  partnerKeyGenerateUI: async () => {
    if (S.myShop.apiKeyPrefix && !confirm('Generating a new key immediately disables the old one. Continue?')) return;
    const j = await act({ t: 'partner_key_generate' }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; renderTab();
    modal('Your new API key', `<p>Copy this now - it will not be shown again.</p><input readonly value="${esc(j.apiKey)}" onclick="this.select()">`, 'Done', async () => true);
  },
  partnerKeyRevokeUI: async () => {
    if (!confirm('Revoke this API key? Any integration using it will stop working immediately.')) return;
    const j = await act({ t: 'partner_key_revoke' }); if (!j.ok) { alert(j.error); return; }
    S.myShop = j.shop; renderTab(); toast('API key revoked');
  },
  itemAddUI: async () => {
    const name = $('#itname').value.trim(); const priceCents = Math.round(Number($('#itprice').value) * 100);
    const j = await act({ t: 'item_add', name, priceCents }); if (!j.ok) { alert(j.error); return; }
    S.myShop.items.push(j.item); renderTab();
  },
  itemRemoveUI: async el => {
    const j = await act({ t: 'item_remove', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    S.myShop.items = S.myShop.items.filter(i => i.id !== el.dataset.id); renderTab();
  },
  orderAdvance: async el => {
    const j = await act({ t: 'order_status', id: el.dataset.id, status: el.dataset.status }); if (!j.ok) { alert(j.error); return; }
    const i = S.ordersAsSeller.findIndex(o => o.id === j.order.id); if (i >= 0) S.ordersAsSeller[i] = j.order; renderTab();
  },
  orderCancel: async el => {
    const j = await act({ t: 'order_status', id: el.dataset.id, status: 'cancelled' }); if (!j.ok) { alert(j.error); return; }
    const i = S.ordersAsBuyer.findIndex(o => o.id === j.order.id); if (i >= 0) S.ordersAsBuyer[i] = j.order; renderTab();
  },

  rideSub: el => { S.rideSub = el.dataset.sub; renderTab(); },
  rideRequestUI: async () => {
    const pSel = $('#rpickupAddr'), dSel = $('#rdropoffAddr');
    const pa = pSel && S.addresses.find(a => a.id === pSel.value), da = dSel && S.addresses.find(a => a.id === dSel.value);
    const pickup = $('#rpickup').value.trim(); const dropoff = $('#rdropoff').value.trim(); const km = Number($('#rkm').value);
    const body = { t: 'ride_request', pickup, dropoff, km };
    if (pa) { body.pickupLat = pa.lat; body.pickupLng = pa.lng; }
    if (da) { body.dropoffLat = da.lat; body.dropoffLng = da.lng; }
    const j = await act(body); if (!j.ok) { alert(j.error); return; }
    upsertById(S.ridesAsRider, j.ride); toast('Ride requested'); renderTab();
  },
  rideCancel: async el => {
    const j = await act({ t: 'ride_status', id: el.dataset.id, status: 'cancelled' }); if (!j.ok) { alert(j.error); return; }
    const i = S.ridesAsRider.findIndex(r => r.id === j.ride.id); if (i >= 0) S.ridesAsRider[i] = j.ride; renderTab();
  },
  driverToggle: async () => {
    const j = await act({ t: 'driver_toggle' }); if (!j.ok) { alert(j.error); return; }
    S.driverOnline = j.driverOnline;
    if (S.driverOnline) { const av = await act({ t: 'rides_available' }); if (av.ok) S.ridesAvailable = av.list; }
    renderTab();
  },
  rideAccept: async el => {
    const j = await act({ t: 'ride_accept', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    S.ridesAvailable = S.ridesAvailable.filter(r => r.id !== j.ride.id);
    const i = S.ridesAsDriver.findIndex(r => r.id === j.ride.id); if (i >= 0) S.ridesAsDriver[i] = j.ride; else S.ridesAsDriver.unshift(j.ride);
    renderTab();
  },
  statusPostUI: async () => {
    const text = $('#stext').value.trim(); const color = $('#scolor').value;
    if (!text) { alert('Enter some text first'); return; }
    const j = await act({ t: 'status_post', text, color }); if (!j.ok) { alert(j.error); return; }
    S.statusMine.unshift(j.status); $('#stext').value = ''; renderStatusMineList(); toast('Status posted');
  },
  statusDeleteUI: async el => {
    const j = await act({ t: 'status_delete', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    S.statusMine = S.statusMine.filter(s => s.id !== el.dataset.id); renderStatusMineList();
  },
  statusViewUI: async el => {
    const j = await act({ t: 'status_view', id: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    modal('@' + j.status.owner + "'s status", `<div class="statuschip statuschipbig" style="background:${esc(j.status.color)}">${esc(j.status.text)}</div><p class="mute">${timeAgo(j.status.createdAt)}</p>`, 'Close', () => true);
  },
  circleSub: el => { S.circleSub = el.dataset.sub; renderTab(); },
  circleCreateUI: async () => {
    const name = $('#circlename').value.trim(); if (!name) { alert('Enter a name'); return; }
    const j = await act({ t: 'circle_create', name }); if (!j.ok) { alert(j.error); return; }
    S.circleList.push(j.circle); renderCircleLists();
  },
  circleInviteUI: async el => {
    const input = $('#inv-' + el.dataset.cid); const to = input.value.trim(); if (!to) return;
    const j = await act({ t: 'circle_invite', circleId: el.dataset.cid, to }); if (!j.ok) { alert(j.error); return; }
    input.value = ''; toast('Invite sent to @' + to);
  },
  circleAcceptUI: async el => {
    const j = await act({ t: 'circle_accept', circleId: el.dataset.cid }); if (!j.ok) { alert(j.error); return; }
    S.circleInvitesMine = S.circleInvitesMine.filter(i => i.circleId !== el.dataset.cid);
    const i = S.circleList.findIndex(c => c.id === j.circle.id); if (i >= 0) S.circleList[i] = j.circle; else S.circleList.push(j.circle);
    renderTab();
  },
  circleDeclineUI: async el => {
    await act({ t: 'circle_decline', circleId: el.dataset.cid });
    S.circleInvitesMine = S.circleInvitesMine.filter(i => i.circleId !== el.dataset.cid);
    renderCircleLists();
  },
  circleLeaveUI: async el => {
    await act({ t: 'circle_leave', circleId: el.dataset.cid });
    S.circleList = S.circleList.filter(c => c.id !== el.dataset.cid);
    renderCircleLists();
  },
  circleRemoveMember: async el => {
    const j = await act({ t: 'circle_remove_member', circleId: el.dataset.cid, who: el.dataset.who }); if (!j.ok) { alert(j.error); return; }
    const i = S.circleList.findIndex(c => c.id === j.circle.id); if (i >= 0) S.circleList[i] = j.circle; renderCircleLists();
  },
  locationShareToggle: () => {
    if (!navigator.geolocation) { alert('Geolocation is not available in this browser'); return; }
    if (S.sharingLocation) {
      if (geoWatchId !== null) navigator.geolocation.clearWatch(geoWatchId);
      geoWatchId = null; S.sharingLocation = false; renderTab(); return;
    }
    geoWatchId = navigator.geolocation.watchPosition(pos => {
      const now = Date.now(); if (now - lastLocSent < 8000) return; // throttle updates
      lastLocSent = now;
      act({ t: 'circle_location_update', lat: pos.coords.latitude, lng: pos.coords.longitude });
    }, err => { alert('Could not get your location: ' + err.message); S.sharingLocation = false; renderTab(); }, { enableHighAccuracy: false, maximumAge: 5000 });
    S.sharingLocation = true; renderTab();
  },

  liveSub: el => { S.liveSub = el.dataset.sub; renderTab(); },
  streamStartUI: async () => {
    const title = $('#streamtitle').value.trim();
    try {
      broadcastLocalStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      const j = await act({ t: 'stream_start', title }); if (!j.ok) { alert(j.error); broadcastLocalStream.getTracks().forEach(t => t.stop()); broadcastLocalStream = null; return; }
      S.myStream = j.stream; renderTab();
    } catch (e) { alert('Could not access camera/microphone: ' + e.message); }
  },
  streamStopUI: async () => {
    if (S.myStream) await act({ t: 'stream_stop' });
    stopBroadcasting(); renderTab();
  },
  streamJoinUI: async el => {
    const j = await act({ t: 'stream_join', streamId: el.dataset.id }); if (!j.ok) { alert(j.error); return; }
    watchingStreamId = el.dataset.id;
    watchPC = new RTCPeerConnection(RTC_CONFIG);
    watchPC.onicecandidate = e => { if (e.candidate) act({ t: 'stream_signal', streamId: watchingStreamId, to: j.stream.owner, data: { type: 'ice', candidate: e.candidate } }); };
    watchPC.ontrack = e => { watchPC.__remoteStream = e.streams[0]; const v = $('#watchVideo'); if (v) v.srcObject = e.streams[0]; };
    renderTab();
  },
  stopWatching: () => stopWatchingStream(),

  callStart: async el => {
    if (call) { alert('You are already in a call'); return; }
    const r = S.rooms[S.cur]; if (!r || r.kind !== 'dm') return;
    const peer = r.members.find(m => m !== S.me);
    const media = el.dataset.media;
    try {
      const { pc, stream } = await makePeerConnection(peer, media);
      call = { callId: null, peer, media, pc, localStream: stream, status: 'ringing-out' };
      renderCallOverlay();
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      const j = await act({ t: 'call_invite', room: S.cur, sdp: offer, media });
      if (!j.ok) { alert(j.error); teardownCall(); return; }
      call.callId = j.callId;
    } catch (e) { alert('Could not access camera/microphone: ' + e.message); teardownCall(); }
  },
  callAccept: async () => {
    if (!call || call.status !== 'ringing-in') return;
    try {
      const { pc, stream } = await makePeerConnection(call.peer, call.media);
      call.pc = pc; call.localStream = stream;
      await pc.setRemoteDescription(call.remoteSdp);
      const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
      const j = await act({ t: 'call_answer', callId: call.callId, sdp: answer });
      if (!j.ok) { alert(j.error); teardownCall(); return; }
      call.status = 'active'; renderCallOverlay();
    } catch (e) { alert('Could not access camera/microphone: ' + e.message); act({ t: 'call_decline', callId: call.callId }); teardownCall(); }
  },
  callDecline: () => { if (call) act({ t: 'call_decline', callId: call.callId }); teardownCall(); },
  callEnd: () => { if (call && call.callId) act({ t: 'call_end', callId: call.callId }); teardownCall(); },

  stickerPickerUI: async () => {
    if (!S.stickerCatalog) { const j = await act({ t: 'stickers_list' }); if (j.ok) S.stickerCatalog = j.list; }
    const wrap = document.createElement('div'); wrap.className = 'modal';
    wrap.innerHTML = `<div class="modalbox"><h3>Stickers</h3><div class="mb stickerpicker">${(S.stickerCatalog || []).map(s => `<button class="stickerpick" data-id="${esc(s.id)}" title="${esc(s.label)}">${esc(s.emoji)}</button>`).join('')}</div><div class="mbtns"><button data-x="cancel">Cancel</button></div></div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('[data-x="cancel"]').onclick = () => wrap.remove();
    wrap.querySelectorAll('.stickerpick').forEach(btn => btn.onclick = async () => {
      // don't appendMsg here: post() echoes the message back to the sender over SSE too (same as the
      // text composer below, which also doesn't append locally) - appending here as well would double it.
      const j = await act({ t: 'msg_sticker', room: S.cur, stickerId: btn.dataset.id });
      if (!j.ok) { alert(j.error); return; }
      wrap.remove();
    });
  },
  rideAdvance: async el => {
    const j = await act({ t: 'ride_status', id: el.dataset.id, status: el.dataset.status }); if (!j.ok) { alert(j.error); return; }
    const i = S.ridesAsDriver.findIndex(r => r.id === j.ride.id); if (i >= 0) S.ridesAsDriver[i] = j.ride; renderTab();
  },
};

document.addEventListener('click', e => {
  const tabEl = e.target.closest('[data-tab]');
  if (tabEl) { A.tab(tabEl); return; }
  const el = e.target.closest('[data-a]'); if (!el) return;
  const fn = A[el.dataset.a]; if (fn) fn(el);
});
document.addEventListener('submit', async e => {
  if (e.target.id === 'authform') return A.auth(e);
  if (e.target.id !== 'composer') return; e.preventDefault();
  const box = $('#msgbox'); const text = box.value.trim(); if (!text || !S.cur) return;
  box.value = '';
  const room = S.rooms[S.cur];
  if (room && room.kind === 'dm') {
    const peer = room.members.find(x => x !== S.me);
    const cipher = await e2eEncryptFor(peer, text);
    if (cipher) { act({ t: 'msg', room: S.cur, cipher }); return; }
  }
  act({ t: 'msg', room: S.cur, text }); // falls back to plaintext if E2E isn't ready yet or the peer hasn't set up encryption
});

// Try an existing session first (a cookie from an earlier visit), so a refresh doesn't force a re-login.
act({ t: 'whoami' }).then(j => {
  if (!j.ok) return;
  if (j.suspended) { showSuspendedScreen('Your account has been suspended. Contact support if you think this is a mistake.'); return; }
  S.me = j.me; showApp();
  ensureE2EKeys(j.me, null); // only tries this browser's local key cache - no password available on a resumed session
});
