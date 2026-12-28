// 다른 기기 연결 (WebRTC): 첫 인사만 구글 스크립트를 거치고, 그 뒤로는 기기끼리 직접 주고받는다.
// host = 조작자 화면(자료를 가진 쪽), guest = QR로 들어온 기기
import { call } from './cloud.js';
const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const CHUNK = 64 * 1024, HIGH = 4 * 1024 * 1024, DEAD = 12000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const RK = 'prompter.room';
export function room(renew){
  let r = localStorage.getItem(RK);
  if (!r || renew) { r = [...crypto.getRandomValues(new Uint8Array(20))].map(b => 'abcdefghijkmnpqrstuvwxyz23456789'[b & 31]).join(''); localStorage.setItem(RK, r); }
  return r;
}
async function gathered(pc){
  if (pc.iceGatheringState === 'complete') return;
  await Promise.race([new Promise(ok => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && ok())), sleep(2500)]);
}
// 긴 글은 나눠 보낸다 (기기마다 한 번에 보낼 수 있는 크기가 다름)
function talk(ch, onMsg){
  let buf = '';
  ch.onmessage = e => { buf += e.data.slice(1); if (e.data[0] === '.') { const m = JSON.parse(buf); buf = ''; onMsg(m); } };
  return m => { if (ch.readyState !== 'open') return; const s = JSON.stringify(m); let i = 0; do { const p = s.slice(i, i + 12000); i += 12000; ch.send((i >= s.length ? '.' : '+') + p); } while (i < s.length); };
}

/* ---------- 자료를 가진 쪽 ---------- */
export function host({ deck, getState, onState, onPeers, onError }){
  const peers = new Set(); let key = room(), stop = false;
  const changed = () => onPeers([...peers].filter(p => p.role).map(p => ({ role: p.role, sent: p.sent, total: p.total })));
  const drop = p => { if (!peers.delete(p)) return; clearInterval(p.timer); p.pc.close(); changed(); };
  const info = { id: deck.id, name: deck.name, created: deck.created, ar: deck.ar,
    slides: deck.slides.map(s => ({ n: s.n, texts: s.texts, notes: s.notes, media: s.media.map(({ blob, ...m }) => m) })) };

  async function sendFiles(p, have){
    const N = deck.slides.length, list = [];
    if (p.role !== 'remote') deck.slides.forEach((s, i) => list.push([`${i}.i`, s.img, i, 0]));
    if (p.role === 'slides') deck.slides.forEach((s, i) => s.media.forEach((m, j) => list.push([`${i}.m.${j}`, m.blob, i, N])));
    const todo = list.filter(([k]) => !have.includes(k));
    // 그림 먼저, 그다음 영상. 그때그때 지금 장표와 가까운 것부터
    const next = () => { const cur = getState().i | 0, far = ([, , i, late]) => late + (i - cur + N) % N; let b = 0; todo.forEach((x, k) => { if (far(x) < far(todo[b])) b = k; }); return todo.splice(b, 1)[0]; };
    p.sent = 0; p.total = todo.reduce((a, [, b]) => a + b.size, 0); changed();
    const ch = p.bulk; ch.bufferedAmountLowThreshold = HIGH / 4;
    let tick = 0;
    while (todo.length) {
      const [k, blob] = next();
      ch.send(JSON.stringify({ k, size: blob.size, type: blob.type }));
      for (let at = 0; at < blob.size; at += HIGH) {
        const buf = await blob.slice(at, at + HIGH).arrayBuffer();
        for (let q = 0; q < buf.byteLength; q += CHUNK) {
          while (ch.bufferedAmount > HIGH) await Promise.race([new Promise(ok => ch.addEventListener('bufferedamountlow', ok, { once: true })), sleep(500)]);
          if (ch.readyState !== 'open') return;
          ch.send(buf.slice(q, q + CHUNK));
        }
        p.sent += buf.byteLength;
        if (Date.now() - tick > 300) { tick = Date.now(); changed(); }
      }
    }
    changed();
  }
  async function accept(o){
    const pc = new RTCPeerConnection(ICE), p = { pc, role: '', sent: 0, total: 0, seen: Date.now() };
    peers.add(p);
    pc.ondatachannel = ({ channel: ch }) => {
      if (ch.label === 'bulk') { p.bulk = ch; ch.binaryType = 'arraybuffer'; return; }
      p.say = talk(ch, async m => {
        p.seen = Date.now();
        if (m.t === 'join') {
          p.role = m.role; changed();
          p.say({ t: 'deck', deck: info, S: getState(), now: Date.now() });
          for (let i = 0; i < 100 && !(p.bulk && p.bulk.readyState === 'open'); i++) await sleep(50);
          sendFiles(p, m.have || []).catch(e => { console.warn(e); drop(p); });
        } else if (m.t === 'S') { onState(m.S); for (const q of peers) if (q !== p && q.role) q.say({ t: 'S', S: m.S }); }
        else if (m.t === 'ping') p.say({ t: 'pong' });
      });
      ch.onclose = () => drop(p);
    };
    p.timer = setInterval(() => { if (Date.now() - p.seen > DEAD * (p.role ? 1 : 3) || pc.connectionState === 'failed') drop(p); }, 2000);
    await pc.setRemoteDescription({ type: 'offer', sdp: o.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    await call({ action: 'answer', room: o.room, id: o.id, sdp: pc.localDescription.sdp });
  }
  (async () => {
    let bad = 0, seen = [];
    while (!stop) {
      const k = key;
      try {
        const { offers } = await call({ action: 'wait', room: k, seen });
        seen = seen.concat(offers.map(o => o.id)).slice(-20);
        if (bad) { bad = 0; onError(''); }
        offers.forEach(o => { if (k === key) accept({ ...o, room: k }).catch(e => console.warn(e)); });
      } catch (e) { bad++; onError(e.message); await sleep(Math.min(20000, 1500 * bad)); }
    }
  })();
  return {
    send: S => peers.forEach(p => p.role && p.say({ t: 'S', S })),
    renew: () => { key = room(true); [...peers].forEach(drop); return key; },
    close: () => { stop = true; [...peers].forEach(drop); },
  };
}

/* ---------- QR로 들어온 쪽 ---------- */
export function guest({ room, role, onDeck, onState, onFile, onStatus }){
  const have = []; let say = null, deckId = null;
  async function once(){
    const pc = new RTCPeerConnection(ICE), ctl = pc.createDataChannel('ctl'), bulk = pc.createDataChannel('bulk');
    bulk.binaryType = 'arraybuffer';
    let seen = Date.now(), over, timer;
    const ended = new Promise(ok => { over = ok; });
    try {
      let cur = null, parts = [], got = 0;
      bulk.onmessage = ({ data }) => {
        seen = Date.now();
        if (typeof data === 'string') { cur = JSON.parse(data); parts = []; got = 0; }
        else { parts.push(data); got += data.byteLength; }
        if (cur && got >= cur.size) { have.push(cur.k); onFile(cur.k, new Blob(parts, { type: cur.type })); cur = null; parts = []; }
      };
      const send = talk(ctl, m => {
        seen = Date.now();
        if (m.t === 'deck') {
          if (deckId && deckId !== m.deck.id) { location.reload(); return; }     // 조작자가 다른 자료를 열었음
          const first = !deckId; deckId = m.deck.id; say = send; onStatus('');
          if (first) onDeck(m.deck, m.S, m.now - Date.now()); else onState(m.S, true);
        } else if (m.t === 'S') onState(m.S);
      });
      ctl.onopen = () => { clearTimeout(timer); seen = Date.now(); send({ t: 'join', role, have }); timer = setInterval(() => { send({ t: 'ping' }); if (Date.now() - seen > DEAD) over(); }, 2500); };
      ctl.onclose = over;
      pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') over(); };
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const { sdp } = await call({ action: 'offer', room, id: Math.random().toString(36).slice(2, 12), sdp: pc.localDescription.sdp });
      if (!sdp) return 'nohost';
      await pc.setRemoteDescription({ type: 'answer', sdp });
      timer = timer || setTimeout(over, 15000);
      await ended;
      return seen && deckId && say === send ? 'lost' : 'blocked';
    } finally { say = null; clearInterval(timer); clearTimeout(timer); ctl.onclose = null; pc.close(); }
  }
  (async () => {
    onStatus('조작자 화면에 연결하는 중…');
    for (;;) {
      let r; try { r = await once(); } catch (e) { r = e.message; }
      onStatus(r === 'nohost' ? '조작자 화면을 기다리는 중… 조작자 PC에서 자료를 열어 두세요.'
        : r === 'blocked' ? '조작자 PC를 찾았지만 직접 연결이 막혔어요. 같은 와이파이인지 확인하고, 조작자 화면의 「연결이 안 되나요?」를 눌러 주세요.'
        : r === 'lost' ? '연결이 끊겨서 다시 연결하는 중…' : r);
      await sleep(r === 'lost' ? 300 : 2000);
    }
  })();
  return { send: S => say && say({ t: 'S', S }) };
}
