// 자료 읽기(PDF·그림·PPT)와 브라우저 저장소. 모든 처리는 이 브라우저 안에서만 하고, 파일을 외부로 보내지 않는다.

/* ---------- 1. 브라우저 저장소 (IndexedDB) ---------- */
const DB = 'daou-web-prompter';
function db(){
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('meta', { keyPath: 'id' }); r.result.createObjectStore('deck', { keyPath: 'id' }); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx(stores, mode, fn){
  const d = await db();
  try {
    return await new Promise((ok, no) => {
      const t = d.transaction(stores, mode);
      const out = fn(t);
      t.oncomplete = () => ok(out && 'result' in out ? out.result : undefined);
      t.onerror = t.onabort = () => no(t.error || new Error('저장소 오류'));
    });
  } finally { d.close(); }
}
export const listDecks = async () => (await tx(['meta'], 'readonly', t => t.objectStore('meta').getAll())).sort((a, b) => b.created - a.created);
export const loadDeck = id => tx(['deck'], 'readonly', t => t.objectStore('deck').get(id));
export const removeDeck = id => tx(['meta', 'deck'], 'readwrite', t => { t.objectStore('meta').delete(id); t.objectStore('deck').delete(id); });
export async function saveDeck(deck){
  const meta = {
    id: deck.id, name: deck.name, created: deck.created, count: deck.slides.length, thumb: deck.slides[0].img,
    notes: deck.slides.filter(s => s.notes).length, media: deck.slides.filter(s => s.media.length).length,
  };
  await tx(['meta', 'deck'], 'readwrite', t => { t.objectStore('meta').put(meta); t.objectStore('deck').put(deck); });
}

/* ---------- 2. PPTX(zip) 읽기 — 큰 파일도 필요한 조각만 읽는다 ---------- */
async function openZip(file){
  const tail = Math.min(file.size, 65557);
  const v = new DataView(await file.slice(file.size - tail).arrayBuffer());
  let e = tail - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('PPTX 파일이 아니거나 손상됐습니다: ' + file.name);
  const size = v.getUint32(e + 12, true), start = v.getUint32(e + 16, true);
  if (start === 0xffffffff) throw new Error('4GB가 넘는 PPT는 읽을 수 없습니다.');
  const c = new DataView(await file.slice(start, start + size).arrayBuffer());
  const dec = new TextDecoder(), map = new Map();
  for (let p = 0; p + 46 <= c.byteLength && c.getUint32(p, true) === 0x02014b50;) {
    const nl = c.getUint16(p + 28, true), xl = c.getUint16(p + 30, true), cl = c.getUint16(p + 32, true);
    map.set(dec.decode(new Uint8Array(c.buffer, p + 46, nl)), { method: c.getUint16(p + 10, true), size: c.getUint32(p + 20, true), at: c.getUint32(p + 42, true) });
    p += 46 + nl + xl + cl;
  }
  const blob = async (name, type = '') => {
    const f = map.get(name);
    if (!f) return null;
    const h = new DataView(await file.slice(f.at, f.at + 30).arrayBuffer());
    const s = f.at + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    const raw = file.slice(s, s + f.size, type);
    if (f.method === 0) return raw;
    const buf = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
    return new Blob([buf], { type });
  };
  const xml = async name => { const b = await blob(name); return b && new DOMParser().parseFromString(await b.text(), 'application/xml'); };
  return { blob, xml };
}

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
const all = (el, ns, tag) => [...el.getElementsByTagNameNS(ns, tag)];
const paras = el => all(el, A, 'p').map(p => [...p.getElementsByTagNameNS(A, '*')].map(x => x.localName === 't' ? x.textContent : x.localName === 'br' ? '\n' : '').join(''));

async function relsOf(zip, path){
  const cut = path.lastIndexOf('/') + 1;
  const x = await zip.xml(path.slice(0, cut) + '_rels/' + path.slice(cut) + '.rels');
  const out = {};
  if (x) for (const r of x.getElementsByTagName('Relationship')) {
    const ext = r.getAttribute('TargetMode') === 'External';
    out[r.getAttribute('Id')] = { ext, type: r.getAttribute('Type').split('/').pop(),
      path: ext ? '' : decodeURIComponent(new URL(r.getAttribute('Target'), 'http://x/' + path).pathname).slice(1) };
  }
  return out;
}

const MEDIA = { mp4: ['video', 'video/mp4'], m4v: ['video', 'video/mp4'], mov: ['video', 'video/mp4'], webm: ['video', 'video/webm'],
  mp3: ['audio', 'audio/mpeg'], m4a: ['audio', 'audio/mp4'], wav: ['audio', 'audio/wav'], gif: ['gif', 'image/gif'] };
// 그림 상자의 위치 (그룹 안에 있으면 그룹의 이동·확대까지 계산)
function boxOf(pic){
  const get = x => { const o = {}; for (const c of x.children) o[c.localName] = [+(c.getAttribute('x') || c.getAttribute('cx')), +(c.getAttribute('y') || c.getAttribute('cy'))]; return o; };
  const xf = all(pic, A, 'xfrm')[0];
  if (!xf) return null;
  let { off: [x, y], ext: [w, h] } = get(xf);
  for (let g = pic.parentNode; g && g.localName === 'grpSp'; g = g.parentNode) {
    const pr = [...g.children].find(c => c.localName === 'grpSpPr'), gx = pr && [...pr.children].find(c => c.localName === 'xfrm');
    if (!gx) continue;
    const { off, ext, chOff, chExt } = get(gx), sx = ext[0] / chExt[0], sy = ext[1] / chExt[1];
    x = off[0] + (x - chOff[0]) * sx; y = off[1] + (y - chOff[1]) * sy; w *= sx; h *= sy;
  }
  return { x, y, w, h };
}
// PDF에서는 멈춰 버리는 것들: 영상·움직이는 GIF·소리
async function mediaOf(zip, doc, rels, W, H, n, warn){
  const out = [], loop = all(doc, P, 'cTn').some(c => c.getAttribute('repeatCount') === 'indefinite');
  for (const pic of all(doc, P, 'pic')) {
    const file = all(pic, A, 'videoFile')[0] || all(pic, A, 'audioFile')[0], md = all(pic, P14, 'media')[0], blip = all(pic, A, 'blip')[0];
    const r = file ? rels[md && md.getAttributeNS(R, 'embed')] || rels[file.getAttributeNS(R, 'link')] : blip && rels[blip.getAttributeNS(R, 'embed')];
    const ext = r ? r.path.split('.').pop().toLowerCase() : '';
    if (!file && ext !== 'gif') continue;
    const [kind, type] = MEDIA[ext] || [], b = boxOf(pic);
    const crop = kind === 'gif' && all(pic, A, 'srcRect').some(c => c.attributes.length);
    const blob = kind && !r.ext && b && !crop && await zip.blob(r.path, type);
    if (!blob) { warn.push(n + '번 장표의 ' + (file ? '영상·소리' : 'GIF') + ' 하나는 웹에서 재생할 수 없어서 멈춘 그림으로 나와요.'); continue; }
    // 원본 PPT가 지워져도 재생되도록 따로 복사해 둔다
    out.push({ kind, loop, blob: new Blob([await blob.arrayBuffer()], { type }), x: b.x / W, y: b.y / H, w: b.w / W, h: b.h / H });
  }
  return out;
}

export async function readPptx(file, onStep = () => {}){
  const zip = await openZip(file), warn = [];
  const main = 'ppt/presentation.xml', pres = await zip.xml(main);
  if (!pres) throw new Error('PPTX 안에서 발표 자료를 찾지 못했습니다: ' + file.name);
  const rels = await relsOf(zip, main), sz = all(pres, P, 'sldSz')[0];
  const W = +sz.getAttribute('cx'), H = +sz.getAttribute('cy');
  const ids = all(pres, P, 'sldId'), slides = [];
  for (let k = 0; k < ids.length; k++) {
    onStep(k + 1, ids.length);
    const path = rels[ids[k].getAttributeNS(R, 'id')].path;
    const doc = await zip.xml(path), sr = await relsOf(zip, path);
    const hidden = ['0', 'false'].includes(doc.documentElement.getAttribute('show'));
    const nr = Object.values(sr).find(r => r.type === 'notesSlide');
    const nd = nr && await zip.xml(nr.path);
    const body = nd && all(nd, P, 'sp').find(sp => all(sp, P, 'ph').some(ph => ph.getAttribute('type') === 'body'));
    slides.push({
      n: k + 1, hidden, texts: paras(doc).map(t => t.trim()).filter(Boolean), notes: body ? paras(body).join('\n').trim() : '',
      media: hidden ? [] : await mediaOf(zip, doc, sr, W, H, k + 1, warn),
    });
  }
  return { slides, warn };
}

/* ---------- 3. 슬라이드 그림: PDF 또는 PNG·JPG 묶음 ---------- */
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/';
export async function pdfToImages(file, onStep = () => {}){
  const lib = await import(PDFJS + 'build/pdf.min.mjs');
  lib.GlobalWorkerOptions.workerSrc = PDFJS + 'build/pdf.worker.min.mjs';
  const task = lib.getDocument({ data: await file.arrayBuffer(), cMapUrl: PDFJS + 'cmaps/', cMapPacked: true, standardFontDataUrl: PDFJS + 'standard_fonts/' });
  const doc = await task.promise, out = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      onStep(i, doc.numPages);
      const page = await doc.getPage(i), w1 = page.getViewport({ scale: 1 }).width;
      const vp = page.getViewport({ scale: 1920 / w1 });
      const cv = document.createElement('canvas');
      cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      out.push(await new Promise((ok, no) => cv.toBlob(b => b ? ok(b) : no(new Error(i + '쪽을 그림으로 바꾸지 못했습니다')), 'image/jpeg', 0.9)));
      page.cleanup();
    }
  } finally { await task.destroy(); }
  return out;
}
export const sortImages = files => [...files].sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));

/* ---------- 4. 그림과 대본 합치기 ---------- */
export async function buildDeck({ name, images, ppt }){
  const warn = ppt ? [...ppt.warn] : [];
  let rows = images.map((_, i) => ({ n: i + 1, texts: [], notes: '', media: [] }));
  if (ppt) {
    const shown = ppt.slides.filter(s => !s.hidden);
    if (images.length === ppt.slides.length) rows = ppt.slides;          // PDF에 숨긴 장표까지 들어 있음
    else if (images.length === shown.length) rows = shown;               // 숨긴 장표를 뺀 PDF
    else throw new Error(`장수가 달라요. 그림은 ${images.length}장, PPT는 ${ppt.slides.length}장(숨김 제외 ${shown.length}장)이에요. 같은 PPT로 만든 PDF인지 확인해 주세요.`);
  }
  const bmp = await createImageBitmap(images[0]), ar = bmp.width / bmp.height;
  bmp.close();
  const slides = rows.map((s, i) => ({ s, img: images[i] })).filter(x => !x.s.hidden)
    .map(({ s, img }) => ({ n: s.n, img, texts: s.texts, notes: s.notes, media: s.media }));
  return { deck: { id: crypto.randomUUID(), name, created: Date.now(), ar, slides }, warn };
}
