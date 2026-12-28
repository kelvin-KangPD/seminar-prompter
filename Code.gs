// 세미나 프롬프터 - 구글 저장 서버 (GitHub Pages 화면이 fetch로 호출)
// 자료는 처음 저장할 때 만드는 드라이브 폴더 「세미나프롬프터_저장소」에 들어간다. 자료 하나 = 폴더 하나.
// 비밀번호는 코드에 두지 않는다: 프로젝트 설정 → 스크립트 속성에 PW 로 넣는다.
const TRIES = 10, LOCK_SEC = 3600; // 비밀번호를 한 시간에 10번 틀리면 한 시간 잠근다
const HOLD = 25000;                // 기기 연결을 기다려 주는 시간(ms)

function auth_(pw) {
  const PW = PropertiesService.getScriptProperties().getProperty('PW'), lock = LockService.getScriptLock();
  if (!PW) return 'nopw';
  lock.waitLock(15000);
  try {
    const cache = CacheService.getScriptCache(), n = Number(cache.get('fail')) || 0;
    if (n >= TRIES) return 'locked';
    if (pw === PW) return '';
    if (pw) cache.put('fail', String(n + 1), LOCK_SEC);
    return 'auth';
  } finally { lock.releaseLock(); }
}

// ── 자료 저장·불러오기 ──
function root_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty('FOLDER_ID');
  if (id) return DriveApp.getFolderById(id); // 못 열면 오류로 알린다(새로 만들어 버리지 않는다)
  const f = DriveApp.createFolder('세미나프롬프터_저장소'); props.setProperty('FOLDER_ID', f.getId()); return f;
}
function dir_(id, make) {
  const it = root_().getFoldersByName(id);
  return it.hasNext() ? it.next() : make ? root_().createFolder(id) : null;
}
function file_(dir, name) { const it = dir.getFilesByName(name); return it.hasNext() ? it.next() : null; }
function meta_(dir) { try { return JSON.parse(dir.getDescription() || 'null'); } catch (e) { return null; } }

const STORE = {
  list: function () {
    const out = [], it = root_().getFolders();
    while (it.hasNext()) { const d = it.next(), m = meta_(d); if (m) { m.id = d.getName(); out.push(m); } }
    return { ok: true, decks: out };
  },
  begin: function (q) {
    const lock = LockService.getScriptLock(); lock.waitLock(15000);
    let d; try { d = dir_(q.id, true); } finally { lock.releaseLock(); }
    const have = [], it = d.getFiles(); while (it.hasNext()) have.push(it.next().getName());
    return { ok: true, have: have };
  },
  put: function (q) {
    const d = dir_(q.id, false); if (!d) return { ok: false, error: 'gone' };
    if (!file_(d, q.name)) d.createFile(Utilities.newBlob(Utilities.base64Decode(q.data), 'application/octet-stream', q.name));
    return { ok: true };
  },
  commit: function (q) {
    const lock = LockService.getScriptLock(); lock.waitLock(15000);
    try {
      const d = dir_(q.id, false); if (!d) return { ok: false, error: 'gone' };
      const cur = (meta_(d) || {}).rev || 0;
      if (!q.force && cur && cur !== Number(q.base)) return { ok: false, error: 'conflict' };
      const f = file_(d, 'deck.json'), m = q.meta; m.rev = cur + 1; m.savedAt = Date.now();
      if (f) f.setContent(q.text); else d.createFile('deck.json', q.text, 'application/json');
      d.setDescription(JSON.stringify(m));
      return { ok: true, rev: m.rev };
    } finally { lock.releaseLock(); }
  },
  load: function (q) {
    const d = dir_(q.id, false), f = d && file_(d, 'deck.json'); if (!f) return { ok: false, error: 'gone' };
    return { ok: true, text: f.getBlob().getDataAsString('UTF-8'), rev: meta_(d).rev };
  },
  get: function (q) {
    const d = dir_(q.id, false), f = d && file_(d, q.name); if (!f) return { ok: false, error: 'gone' };
    return { ok: true, data: Utilities.base64Encode(f.getBlob().getBytes()) };
  },
  del: function (q) { const d = dir_(q.id, false); if (d) d.setTrashed(true); return { ok: true }; } // 드라이브 휴지통으로
};

// ── 기기 연결 첫 인사 (비밀번호 없이, QR에 든 긴 열쇠를 아는 기기끼리만 만난다. 캐시에 1~2분만 남는다) ──
function until_(fn) { const end = Date.now() + HOLD; for (;;) { const v = fn(); if (v || Date.now() > end) return v; Utilities.sleep(350); } }
const MEET = {
  offer: function (q) { // 들어온 기기: 신청을 넣고 답을 기다린다
    const c = CacheService.getScriptCache(), k = 'q_' + q.room, lock = LockService.getScriptLock(); lock.waitLock(15000);
    try { const a = JSON.parse(c.get(k) || '[]').slice(-7); a.push({ id: q.id, sdp: q.sdp, at: Date.now() }); c.put(k, JSON.stringify(a), 60); } finally { lock.releaseLock(); }
    return { ok: true, sdp: until_(function () { return c.get('a_' + q.room + '_' + q.id); }) || '' };
  },
  wait: function (q) { // 조작자 화면: 처음 보는 신청이 들어오길 기다린다. 신청은 답할 때 지운다(닫힌 창의 요청이 가로채지 못하게)
    const c = CacheService.getScriptCache(), seen = Array.isArray(q.seen) ? q.seen : [];
    return { ok: true, offers: until_(function () {
      const a = JSON.parse(c.get('q_' + q.room) || '[]').filter(function (o) { return Date.now() - o.at < HOLD && seen.indexOf(o.id) < 0; });
      return a.length ? a : null;
    }) || [] };
  },
  answer: function (q) {
    const c = CacheService.getScriptCache(), k = 'q_' + q.room, lock = LockService.getScriptLock();
    c.put('a_' + q.room + '_' + q.id, q.sdp, 60);
    lock.waitLock(15000);
    try { c.put(k, JSON.stringify(JSON.parse(c.get(k) || '[]').filter(function (o) { return o.id !== q.id; })), 60); } finally { lock.releaseLock(); }
    return { ok: true };
  }
};

function doPost(e) {
  let out;
  try {
    const q = JSON.parse(e.postData.contents || '{}'), a = String(q.action);
    if (Object.prototype.hasOwnProperty.call(MEET, a)) {
      const ok = /^[a-z0-9]{20}$/.test(q.room) && (a === 'wait' || (/^[a-z0-9]{4,12}$/.test(q.id) && typeof q.sdp === 'string' && q.sdp.length < 12000));
      out = ok ? MEET[a](q) : { ok: false, error: 'bad request' };
    } else if (Object.prototype.hasOwnProperty.call(STORE, a)) {
      const bad = auth_(String(q.pw || ''));
      if (bad) out = { ok: false, error: bad };
      else if ((a !== 'list' && !/^[a-f0-9-]{36}$/.test(q.id)) || ((a === 'put' || a === 'get') && !/^s\d+_(i|m\d+)_\d+$/.test(q.name))) out = { ok: false, error: 'bad request' };
      else out = STORE[a](q);
    } else out = { ok: false, error: 'unknown action' };
  } catch (err) { out = { ok: false, error: String(err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
// 편집기에서 한 번 실행하면 구글이 권한을 묻고, 저장 폴더를 만든다
function setup() { Logger.log('저장 폴더 준비됨: ' + root_().getName() + (PropertiesService.getScriptProperties().getProperty('PW') ? '' : ' / 스크립트 속성에 PW를 넣어 주세요')); }
