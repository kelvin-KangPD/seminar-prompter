// 구글 스크립트와 주고받기: 자료 저장·불러오기, 기기 연결 첫 인사
import { GAS } from './config.js';
export const ready = () => !!url();
const url = () => (location.hostname === '127.0.0.1' && window.TEST_GAS) || GAS;
const ERR = { auth: '비밀번호가 달라요.', locked: '비밀번호를 여러 번 틀려서 한 시간 동안 잠겼어요.', nopw: '구글 스크립트에 비밀번호(PW)가 아직 없어요.' };

export async function call(q, ms = 60000){
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  let r;
  try { r = await (await fetch(url(), { method: 'POST', body: JSON.stringify(q), signal: c.signal })).json(); }
  catch (e) { throw new Error('구글에 연결하지 못했어요. 인터넷을 확인해 주세요.'); }
  finally { clearTimeout(t); }
  if (!r.ok) { const e = new Error(ERR[r.error] || '구글 저장 오류: ' + r.error); e.code = r.error; throw e; }
  return r;
}

/* ---------- 비밀번호: 기본은 이 창을 닫으면 잊는다 ---------- */
const PK = 'prompter.pw';
export const getPw = () => sessionStorage.getItem(PK) || localStorage.getItem(PK) || '';
export const setPw = (pw, keep) => { forgetPw(); if (pw) (keep ? localStorage : sessionStorage).setItem(PK, pw); };
export const forgetPw = () => { sessionStorage.removeItem(PK); localStorage.removeItem(PK); };
const auth = q => call({ ...q, pw: getPw() }, 180000);
async function retry(q){ for (let i = 0; ; i++) try { return await auth(q); } catch (e) { if (e.code || i >= 2) throw e; } }

export const listCloud = async () => (await auth({ action: 'list' })).decks.sort((a, b) => b.savedAt - a.savedAt);
export const removeCloud = id => auth({ action: 'del', id });

const PART = 4 * 1024 * 1024;
const parts = size => Math.max(1, Math.ceil(size / PART));
const names = (key, size) => Array.from({ length: parts(size) }, (_, i) => key + '_' + i);
const b64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1)); r.onerror = () => no(r.error); r.readAsDataURL(blob); });
const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
async function pool(jobs, n){ let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) await jobs[i++](); })); }

// edits: 조작자 화면에서 고친 대본 { 장표순서: 글 } → 올릴 때 대본에 합친다
export async function upload(deck, { edits = {}, withMedia = false, force = false, onStep = () => {} }){
  const { have } = await auth({ action: 'begin', id: deck.id }), has = new Set(have), todo = [];
  let skipped = 0;
  const add = (key, blob) => names(key, blob.size).forEach((name, i) => { if (!has.has(name)) todo.push({ name, blob: blob.slice(i * PART, (i + 1) * PART) }); });
  const slides = deck.slides.map((s, i) => {
    add(`s${i}_i`, s.img);
    const media = [];
    s.media.forEach(({ blob, ...m }, j) => {
      const key = `s${i}_m${j}`;
      if (withMedia) add(key, blob); else if (!names(key, blob.size).every(n => has.has(n))) { skipped++; return; }
      media.push({ ...m, key, size: blob.size, type: blob.type });
    });
    return { n: s.n, texts: s.texts, notes: i in edits ? edits[i] : s.notes, img: { key: `s${i}_i`, size: s.img.size, type: s.img.type }, media };
  });
  const total = todo.reduce((a, t) => a + t.blob.size, 0); let done = 0;
  onStep(0, total);
  await pool(todo.map(t => async () => { await retry({ action: 'put', id: deck.id, name: t.name, data: await b64(t.blob) }); done += t.blob.size; onStep(done, total); }), 3);
  const meta = { name: deck.name, created: deck.created, count: slides.length, notes: slides.filter(s => s.notes).length, media: slides.filter(s => s.media.length).length, skipped };
  const r = await auth({ action: 'commit', id: deck.id, base: deck.rev || 0, force, meta, text: JSON.stringify({ id: deck.id, name: deck.name, created: deck.created, ar: deck.ar, slides }) });
  return { deck: { ...deck, rev: r.rev, slides: deck.slides.map((s, i) => ({ ...s, notes: slides[i].notes })) }, skipped };
}
export async function download(id, onStep = () => {}){
  const r = await auth({ action: 'load', id }), d = JSON.parse(r.text), jobs = [], files = [];
  let done = 0, total = 0;
  const want = f => {
    const buf = []; total += f.size;
    names(f.key, f.size).forEach((name, i) => jobs.push(async () => { buf[i] = unb64((await retry({ action: 'get', id, name })).data); done += buf[i].length; onStep(done, total); }));
    files.push(() => { const b = new Blob(buf, { type: f.type }); if (b.size !== f.size) throw new Error('파일이 덜 받아졌어요. 다시 해 주세요.'); return b; });
    return files.length - 1;
  };
  const rows = d.slides.map(s => ({ s, img: want(s.img), media: s.media.map(want) }));
  await pool(jobs, 4);
  return { id: d.id, name: d.name, created: d.created, ar: d.ar, rev: r.rev, slides: rows.map(({ s, img, media }) => ({
    n: s.n, texts: s.texts, notes: s.notes, img: files[img](), media: s.media.map(({ key, size, type, ...m }, j) => ({ ...m, blob: files[media[j]]() })) })) };
}
