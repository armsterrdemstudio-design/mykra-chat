'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = {
  me: null, mode: 'login', tab: 'chats', rooms: {}, cur: null, friends: [], incoming: [], outgoing: [], balance: 0, hasPin: false,
};

async function act(body) {
  const r = await fetch('/api/act', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rsa' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: 'Bad response' }));
  if (!r.ok) return { ok: false, error: j.error || 'Something went wrong' };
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
  if (d.t === 'init') {
    S.rooms = d.rooms; S.friends = d.friends; S.incoming = d.incoming; S.outgoing = d.outgoing; S.balance = d.balance; S.hasPin = d.hasPin;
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
      <h3>Friends</h3>${S.friends.length ? S.friends.map(f => `<div class="row"><b>@${esc(f)}</b><button data-a="openDm" data-who="${esc(f)}">Message</button></div>`).join('') : '<p class="mute">No friends yet. Add someone by username.</p>'}`;
  } else if (S.tab === 'profile') {
    view.innerHTML = `<div class="profilebox"><h2>@${esc(S.me)}</h2><p>Wallet balance: R${(S.balance / 100).toFixed(2)}</p>
      <button data-a="pinUI">${S.hasPin ? 'Change payment PIN' : 'Set up payment PIN'}</button>
      <button data-a="logout">Log out</button>
      </div>`;
  }
}

function renderRoom(id) {
  const r = S.rooms[id]; if (!r) { S.cur = null; return renderTab(); }
  const view = $('#view');
  view.innerHTML = `<div class="roomhead"><button data-a="back">&larr;</button><b>${esc(r.name || r.kind)}</b></div>
    <div class="log" id="log"></div>
    <div class="moneybar"><button data-a="sendMoneyUI">Send money</button></div>
    <form class="composer" id="composer"><input id="msgbox" placeholder="Message" autocomplete="off"><button>Send</button></form>`;
  act({ t: 'history', room: id }).then(j => { if (j.ok) j.list.forEach(appendMsg); });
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
  div.innerHTML = `<b>@${esc(m.from)}</b> ${esc(m.text)}`;
  log.appendChild(div); log.scrollTop = log.scrollHeight;
}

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

async function doAuth(e) {
  e.preventDefault();
  const username = $('#ln').value.trim(), password = $('#lp').value;
  const j = await act({ t: S.mode, username, password });
  if (!j.ok) { $('#autherr').textContent = j.error; return; }
  S.me = j.me; $('#autherr').textContent = ''; showApp();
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
  pinUI: () => {
    modal(S.hasPin ? 'Change payment PIN' : 'Set up payment PIN', '<input id="pinbox" placeholder="4-6 digit PIN" type="password">', 'Save', async () => {
      const j = await act({ t: 'set_pin', pin: $('#pinbox').value }); if (!j.ok) { alert(j.error); return false; }
      S.hasPin = true; renderTab(); return true;
    });
  },
  logout: async () => { await act({ t: 'logout' }); location.reload(); },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]'); if (!el) return;
  const fn = A[el.dataset.a]; if (fn) fn(el);
});
document.addEventListener('submit', async e => {
  if (e.target.id === 'authform') return A.auth(e);
  if (e.target.id !== 'composer') return; e.preventDefault();
  const box = $('#msgbox'); const text = box.value.trim(); if (!text || !S.cur) return;
  box.value = ''; act({ t: 'msg', room: S.cur, text });
});

// Try an existing session first (a cookie from an earlier visit), so a refresh doesn't force a re-login.
act({ t: 'whoami' }).then(j => { if (j.ok) { S.me = j.me; showApp(); } });
