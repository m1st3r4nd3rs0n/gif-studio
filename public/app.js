const $ = (id) => document.getElementById(id);
const FPS_STEPS = [50, 100 / 3, 25, 20, 100 / 6, 12.5, 10, 100 / 12, 8, 5];

const state = {
  source: 'video',
  video: null,        // {id, duration, width, height, url}
  seq: [],            // [{id, url, name, ms, w, h}]
  scaleMode: 'fit', pixelScale: 1, loop: 'forever',
  format: 'gif', encoder: 'ffmpeg', seqFit: 'pad',
  crop: null,         // {x,y,w,h} in source pixels
  captions: [],
  caps: { gifski: false, gifsicle: false },
};
let renderToken = 0, debounceT = null;

// ---------- fps select ----------
const fpsSel = $('fps');
FPS_STEPS.forEach((f) => {
  const o = document.createElement('option');
  o.value = f; o.textContent = (Math.round(f * 10) / 10) + ' fps';
  if (Math.abs(f - 20) < 0.01) o.selected = true;
  fpsSel.appendChild(o);
});

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
  t.classList.add('active');
  state.source = t.dataset.src;
  ['video', 'sequence', 'screen'].forEach((s) => { $('src-' + s).hidden = s !== state.source; });
  state.crop = null; syncCrop(); updateReady(); schedulePreview();
}));

// ---------- segmented controls ----------
function segWire(id, attr, fn) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('.segbtn'); if (!b || b.disabled) return;
    $(id).querySelectorAll('.segbtn').forEach((x) => x.classList.toggle('active', x === b));
    fn(b.dataset[attr]); schedulePreview();
  });
}
segWire('scaleMode', 'm', (v) => { state.scaleMode = v; $('fitRow').hidden = v !== 'fit'; $('pixelRow').hidden = v !== 'pixel'; });
segWire('pixelScale', 'n', (v) => { state.pixelScale = +v; });
segWire('loop', 'l', (v) => { state.loop = v; });
segWire('format', 'v', (v) => { state.format = v; syncFormat(); });
segWire('encoder', 'v', (v) => { state.encoder = v; syncFormat(); });
segWire('seqFit', 'f', (v) => { state.seqFit = v; });

function syncFormat() {
  const gif = state.format === 'gif';
  $('gifOpts').hidden = !gif; $('vidOpts').hidden = gif;
  $('export').textContent = 'Export ' + state.format.toUpperCase();
  const gs = gif && state.encoder === 'gifski' && state.caps.gifski;
  $('gsRow').hidden = !gs; $('ffGif').hidden = gs;
  $('fmtHint').textContent = gif ? '' : (state.format === 'mp4' ? 'MP4 (H.264): plays everywhere — websites, WhatsApp, Instagram.' : 'WebM (VP9): smallest for websites; not for WhatsApp/iOS apps.');
  if (!$('crf').dataset.touched) { $('crf').value = state.format === 'webm' ? 33 : 24; $('crfV').textContent = $('crf').value; }
}
async function loadCaps() {
  try { state.caps = await (await fetch('/caps')).json(); } catch {}
  $('gifskiBtn').disabled = !state.caps.gifski;
  $('lossyRow').hidden = !state.caps.gifsicle;
  const miss = [];
  if (!state.caps.gifski) miss.push('gifski (best-quality GIFs)');
  if (!state.caps.gifsicle) miss.push('gifsicle (lossy compression, 30–50% smaller)');
  $('toolHint').textContent = miss.length ? `Optional extras not installed: ${miss.join(', ')}. Install with: brew install ${[!state.caps.gifski && 'gifski', !state.caps.gifsicle && 'gifsicle'].filter(Boolean).join(' ')} — then restart GIF Studio.` : 'gifski + gifsicle available.';
  syncFormat();
}

// ---------- value labels + live preview wiring ----------
const bindVal = (id, fmt) => { const el = $(id), v = $(id + 'V'); el.addEventListener('input', () => { if (v) v.textContent = fmt(el.value); schedulePreview(); }); };
bindVal('fitWidth', (x) => x + 'px');
bindVal('colors', (x) => x);
bindVal('gsQuality', (x) => x);
bindVal('lossy', (x) => +x ? x : 'off');
bindVal('crf', (x) => x);
bindVal('speed', (x) => (+x).toFixed(2).replace(/0$/, '') + '×');
$('crf').addEventListener('input', () => { $('crf').dataset.touched = '1'; });
['ditherMode', 'perFrame', 'diffRect', 'boomerang', 'fps', 'maxKb', 'seqBg'].forEach((id) => $(id).addEventListener('input', schedulePreview));
$('trimIn').addEventListener('input', onTrim);
$('trimOut').addEventListener('input', onTrim);
$('autoPreview').addEventListener('change', () => { if ($('autoPreview').checked) schedulePreview(); });

function onTrim() {
  const dur = (state.video && state.video.duration) || 1;
  const a = +$('trimIn').value / 100 * dur, b = +$('trimOut').value / 100 * dur;
  $('trimInV').textContent = a.toFixed(1) + 's';
  $('trimOutV').textContent = b.toFixed(1) + 's';
  schedulePreview();
}

// ---------- uploads ----------
async function upload(file, kind) {
  const ext = (file.name.split('.').pop() || (kind === 'video' ? 'mp4' : 'png')).toLowerCase();
  const res = await fetch(`/upload?kind=${kind}&ext=${ext}`, { method: 'POST', body: file });
  if (!res.ok) throw new Error('upload failed');
  return res.json();
}
async function setVideo(file) {
  setStatus('Uploading…', '');
  try {
    const meta = await upload(file, 'video');
    if (state.video && state.video.url) URL.revokeObjectURL(state.video.url);
    state.video = { ...meta, url: URL.createObjectURL(file) };
    state.crop = null; syncCrop();
    $('trimBox').hidden = false;
    $('dropVideo').querySelector('p').textContent = file.name + (meta.duration ? ` · ${meta.duration.toFixed(1)}s · ${meta.width}×${meta.height}` : '');
    $('trimIn').value = 0; $('trimOut').value = 100; onTrim();
    if (meta.width && state.scaleMode === 'fit') { $('fitWidth').value = Math.min(640, meta.width); $('fitWidthV').textContent = $('fitWidth').value + 'px'; }
    setStatus('', ''); updateReady(); schedulePreview();
  } catch (e) { setStatus(String(e.message), 'err'); }
}
const curFps = () => +$('fps').value;
async function addSeq(files) {
  setStatus('Uploading…', '');
  try {
    for (const f of files) {
      const meta = await upload(f, 'image');
      state.seq.push({ id: meta.id, url: URL.createObjectURL(f), name: f.name, ms: Math.round(1000 / curFps()), w: meta.width, h: meta.height });
    }
    renderSeq(); setStatus('', ''); updateReady(); schedulePreview();
  } catch (e) { setStatus(String(e.message), 'err'); }
}

// ---------- image sequence list: drag to reorder, per-frame time, remove ----------
let dragIdx = -1;
function renderSeq() {
  const ul = $('seqlist'); ul.innerHTML = '';
  $('seqTools').hidden = !state.seq.length;
  state.seq.forEach((s, i) => {
    const li = document.createElement('li'); li.className = 'frame'; li.draggable = true;
    li.innerHTML = `<span class="fnum">${i + 1}</span><img src="${s.url}" title="${s.name}${s.w ? ` · ${s.w}×${s.h}` : ''}"><input type="number" min="20" step="10" value="${s.ms}" title="Frame time (ms)"><span class="ms">ms</span><button class="fx" title="Remove">✕</button>`;
    const [, , inp, , rm] = li.children;
    inp.addEventListener('input', () => { s.ms = Math.max(20, +inp.value || 100); schedulePreview(); });
    rm.addEventListener('click', () => { state.seq.splice(i, 1); renderSeq(); updateReady(); schedulePreview(); });
    li.addEventListener('dragstart', (e) => { dragIdx = i; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
    li.addEventListener('dragend', () => { li.classList.remove('dragging'); });
    li.addEventListener('dragover', (e) => { e.preventDefault(); li.classList.add('dropto'); });
    li.addEventListener('dragleave', () => li.classList.remove('dropto'));
    li.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); li.classList.remove('dropto'); if (dragIdx < 0 || dragIdx === i) return;
      const [m] = state.seq.splice(dragIdx, 1); state.seq.splice(i, 0, m); dragIdx = -1; renderSeq(); schedulePreview(); });
    ul.appendChild(li);
  });
}
$('seqAllBtn').addEventListener('click', () => { const v = Math.max(20, +$('seqAllMs').value || 100); state.seq.forEach((s) => { s.ms = v; }); renderSeq(); schedulePreview(); });
$('seqRev').addEventListener('click', () => { state.seq.reverse(); renderSeq(); schedulePreview(); });

// drops
function wireDrop(dropId, cb, multi) {
  const d = $(dropId);
  ['dragover', 'dragenter'].forEach((ev) => d.addEventListener(ev, (e) => { e.preventDefault(); d.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => d.addEventListener(ev, (e) => { e.preventDefault(); d.classList.remove('over'); }));
  d.addEventListener('drop', (e) => { const fs = e.dataTransfer.files; cb(multi ? fs : fs[0]); });
}
wireDrop('dropVideo', (f) => f && setVideo(f), false);
wireDrop('dropSeq', (fs) => addSeq([...fs]), true);
$('fileVideo').addEventListener('change', (e) => e.target.files[0] && setVideo(e.target.files[0]));
$('fileSeq').addEventListener('change', (e) => addSeq([...e.target.files]));

// ---------- screen recording ----------
let mediaRec = null, recChunks = [];
$('recBtn').addEventListener('click', async () => {
  if (mediaRec && mediaRec.state === 'recording') { mediaRec.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
    recChunks = [];
    const mime = MediaRecorder.isTypeSupported('video/mp4') ? 'video/mp4' : 'video/webm';
    mediaRec = new MediaRecorder(stream, { mimeType: mime });
    mediaRec.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
    mediaRec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      $('recBtn').classList.remove('rec'); $('recBtn').textContent = '● Start recording';
      const blob = new Blob(recChunks, { type: mime });
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      $('recStatus').textContent = 'uploading ' + (blob.size / 1e6).toFixed(1) + 'MB…';
      await setVideo(new File([blob], 'screen.' + ext, { type: mime }));
      $('recStatus').textContent = 'recorded';
    };
    mediaRec.start();
    $('recBtn').classList.add('rec'); $('recBtn').textContent = '■ Stop recording';
    $('recStatus').textContent = 'recording…';
  } catch (e) { $('recStatus').textContent = 'cancelled'; }
});

// ---------- source dimensions (for crop + caption aspect) ----------
function srcDims() {
  if (state.source === 'sequence') { const f = state.seq[0]; return f && f.w ? { w: f.w, h: f.h } : null; }
  return state.video && state.video.width ? { w: state.video.width, h: state.video.height } : null;
}
function outAspect() { const c = state.crop, d = srcDims(); if (c) return c.w / c.h; return d ? d.w / d.h : 16 / 9; }

// ---------- crop tool ----------
const cropCv = $('cropCv'), cx = cropCv.getContext('2d');
let cropImg = null, cropSc = 1, draft = null, aspect = 0, drag = null;
function syncCrop() {
  const ready = !!srcDims(); $('cropBtn').disabled = !ready;
  $('cropChip').hidden = !state.crop;
  if (state.crop) $('cropTxt').textContent = `crop ${Math.round(state.crop.w)}×${Math.round(state.crop.h)}`;
}
$('cropReset').addEventListener('click', () => { state.crop = null; syncCrop(); schedulePreview(); });
async function grabFrame() {
  if (state.source === 'sequence') {
    const im = new Image(); im.src = state.seq[0].url; await im.decode(); return im;
  }
  const v = document.createElement('video'); v.muted = true; v.src = state.video.url; v.preload = 'auto';
  await new Promise((r) => { v.onloadeddata = r; v.onerror = r; });
  const t = +$('trimIn').value / 100 * (state.video.duration || 0);
  await new Promise((r) => { v.onseeked = r; v.currentTime = Math.min(t + 0.05, Math.max(0, (state.video.duration || 1) - 0.05)); setTimeout(r, 1500); });
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0); return c;
}
$('cropBtn').addEventListener('click', async () => {
  const d = srcDims(); if (!d) return;
  try { cropImg = await grabFrame(); } catch { cropImg = null; }
  $('cropModal').hidden = false;
  const maxW = Math.min(window.innerWidth * 0.86, 1100), maxH = window.innerHeight * 0.66;
  cropSc = Math.min(maxW / d.w, maxH / d.h);
  cropCv.width = Math.round(d.w * cropSc); cropCv.height = Math.round(d.h * cropSc);
  draft = state.crop ? { ...state.crop } : { x: 0, y: 0, w: d.w, h: d.h };
  drawCrop();
});
function drawCrop() {
  const d = srcDims(), W = cropCv.width, H = cropCv.height;
  cx.clearRect(0, 0, W, H);
  if (cropImg) cx.drawImage(cropImg, 0, 0, W, H); else { cx.fillStyle = '#333'; cx.fillRect(0, 0, W, H); }
  const r = { x: draft.x * cropSc, y: draft.y * cropSc, w: draft.w * cropSc, h: draft.h * cropSc };
  cx.fillStyle = 'rgba(0,0,0,.55)';
  cx.fillRect(0, 0, W, r.y); cx.fillRect(0, r.y + r.h, W, H - r.y - r.h); cx.fillRect(0, r.y, r.x, r.h); cx.fillRect(r.x + r.w, r.y, W - r.x - r.w, r.h);
  cx.strokeStyle = '#5b9dff'; cx.lineWidth = 2; cx.strokeRect(r.x, r.y, r.w, r.h);
  cx.strokeStyle = 'rgba(255,255,255,.35)'; cx.lineWidth = 1;
  for (let i = 1; i < 3; i++) { cx.beginPath(); cx.moveTo(r.x + r.w * i / 3, r.y); cx.lineTo(r.x + r.w * i / 3, r.y + r.h); cx.moveTo(r.x, r.y + r.h * i / 3); cx.lineTo(r.x + r.w, r.y + r.h * i / 3); cx.stroke(); }
  cx.fillStyle = '#5b9dff'; [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].forEach(([a, b]) => cx.fillRect(a - 5, b - 5, 10, 10));
  $('cropDims').textContent = `${Math.round(draft.w)} × ${Math.round(draft.h)} px  (source ${d.w}×${d.h})`;
}
function clampDraft() {
  const d = srcDims();
  draft.w = Math.max(16, Math.min(draft.w, d.w)); draft.h = Math.max(16, Math.min(draft.h, d.h));
  draft.x = Math.max(0, Math.min(draft.x, d.w - draft.w)); draft.y = Math.max(0, Math.min(draft.y, d.h - draft.h));
}
function applyAspect(anchor) {
  if (!aspect) return; const d = srcDims();
  let w = draft.w, h = w / aspect; if (h > d.h) { h = d.h; w = h * aspect; } if (w > d.w) { w = d.w; h = w / aspect; }
  if (anchor === 'center') { draft.x += (draft.w - w) / 2; draft.y += (draft.h - h) / 2; }
  draft.w = w; draft.h = h; clampDraft();
}
$('cropAspect').addEventListener('click', (e) => {
  const b = e.target.closest('.segbtn'); if (!b) return;
  $('cropAspect').querySelectorAll('.segbtn').forEach((x) => x.classList.toggle('active', x === b));
  aspect = b.dataset.a === 'free' ? 0 : +b.dataset.a; applyAspect('center'); drawCrop();
});
const pt = (e) => { const r = cropCv.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * cropCv.width / cropSc, y: (e.clientY - r.top) / r.height * cropCv.height / cropSc }; };
cropCv.addEventListener('pointerdown', (e) => {
  const p = pt(e), tol = 12 / cropSc, c = [[draft.x, draft.y], [draft.x + draft.w, draft.y], [draft.x, draft.y + draft.h], [draft.x + draft.w, draft.y + draft.h]];
  const ci = c.findIndex(([a, b]) => Math.abs(a - p.x) < tol && Math.abs(b - p.y) < tol);
  if (ci >= 0) { const opp = c[3 - ci]; drag = { mode: 'corner', ox: opp[0], oy: opp[1] }; }
  else if (p.x > draft.x && p.x < draft.x + draft.w && p.y > draft.y && p.y < draft.y + draft.h) drag = { mode: 'move', dx: p.x - draft.x, dy: p.y - draft.y };
  else drag = { mode: 'corner', ox: p.x, oy: p.y };
  cropCv.setPointerCapture(e.pointerId);
});
cropCv.addEventListener('pointermove', (e) => {
  if (!drag) return; const p = pt(e), d = srcDims();
  if (drag.mode === 'move') { draft.x = p.x - drag.dx; draft.y = p.y - drag.dy; clampDraft(); }
  else {
    const px = Math.max(0, Math.min(d.w, p.x)), py = Math.max(0, Math.min(d.h, p.y));
    let w = Math.abs(px - drag.ox), h = Math.abs(py - drag.oy);
    if (aspect) { if (w / h > aspect) w = h * aspect; else h = w / aspect; }
    draft = { x: px < drag.ox ? drag.ox - w : drag.ox, y: py < drag.oy ? drag.oy - h : drag.oy, w, h }; clampDraft();
  }
  drawCrop();
});
cropCv.addEventListener('pointerup', () => { drag = null; });
$('cropFull').addEventListener('click', () => { const d = srcDims(); draft = { x: 0, y: 0, w: d.w, h: d.h }; applyAspect('center'); drawCrop(); });
$('cropCancel').addEventListener('click', () => { $('cropModal').hidden = true; });
$('cropModal').addEventListener('pointerdown', (e) => { if (e.target === $('cropModal')) $('cropModal').hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('cropModal').hidden) $('cropModal').hidden = true; });
$('cropApply').addEventListener('click', () => {
  const d = srcDims(); const full = draft.w >= d.w - 1 && draft.h >= d.h - 1;
  state.crop = full ? null : { x: Math.round(draft.x), y: Math.round(draft.y), w: Math.round(draft.w), h: Math.round(draft.h) };
  $('cropModal').hidden = true; syncCrop(); schedulePreview();
});

// ---------- captions (drawn here as transparent PNGs; ffmpeg overlays them) ----------
const FONTS = [['-apple-system, "Helvetica Neue", Arial, sans-serif', 'System sans'], ['"Arial Hebrew", Arial, sans-serif', 'Arial Hebrew'], ['Georgia, serif', 'Georgia'], ['"Avenir Next", Avenir, sans-serif', 'Avenir Next'], ['Futura, sans-serif', 'Futura'], ['Impact, "Arial Black", sans-serif', 'Impact'], ['"American Typewriter", Courier, monospace', 'Typewriter'], ['Menlo, monospace', 'Mono']];
const POS = ['tl', 't', 'tr', 'l', 'c', 'r', 'bl', 'b', 'br'];
function newCaption() { return { text: 'Your text', font: FONTS[0][0], size: 8, bold: true, color: '#ffffff', stroke: '#000000', strokeW: 12, box: false, boxColor: '#000000', boxOp: 55, pos: 'b', start: 0, end: 0, fadeIn: 0.3, fadeOut: 0.3 }; }
function renderCaptions() {
  const box = $('capList'); box.innerHTML = '';
  if (!state.captions.length) { box.innerHTML = '<p class="muted" style="margin:4px 0 0">No captions. Text is drawn in the browser, so Hebrew and emoji work.</p>'; return; }
  state.captions.forEach((c, i) => {
    const d = document.createElement('div'); d.className = 'cap';
    d.innerHTML = `
      <div class="cap-top"><b>Caption ${i + 1}</b><button class="fx" title="Remove">✕</button></div>
      <textarea rows="2" dir="auto">${c.text.replace(/</g, '&lt;')}</textarea>
      <div class="row"><select class="f">${FONTS.map(([v, n]) => `<option value='${v}' ${v === c.font ? 'selected' : ''}>${n}</option>`).join('')}</select>
        <label class="mini"><input type="checkbox" class="bold" ${c.bold ? 'checked' : ''}> Bold</label></div>
      <div class="row"><span class="lbl">Size</span><input type="range" class="size" min="2" max="25" step="0.5" value="${c.size}"><span class="val sizeV">${c.size}%</span></div>
      <div class="row"><span class="lbl">Colours</span><input type="color" class="col" value="${c.color}" title="Text"> <input type="color" class="stc" value="${c.stroke}" title="Outline"> <input type="range" class="stw" min="0" max="30" value="${c.strokeW}" title="Outline width"></div>
      <div class="row"><label class="mini"><input type="checkbox" class="bx" ${c.box ? 'checked' : ''}> Background box</label> <input type="color" class="bxc" value="${c.boxColor}"> <input type="range" class="bxo" min="10" max="100" value="${c.boxOp}" title="Box opacity"></div>
      <div class="row"><span class="lbl">Position</span><div class="posgrid">${POS.map((p) => `<button data-p="${p}" class="${p === c.pos ? 'on' : ''}"></button>`).join('')}</div>
        <div class="timing"><label>from <input type="number" class="st" step="0.1" min="0" value="${c.start}">s</label><label>to <input type="number" class="en" step="0.1" min="0" value="${c.end}">s</label>
        <label>fade in <input type="number" class="fi" step="0.1" min="0" value="${c.fadeIn}"></label><label>out <input type="number" class="fo" step="0.1" min="0" value="${c.fadeOut}"></label></div></div>
      <p class="muted" style="margin:0">"to 0" = until the end. Times are in the finished GIF.</p>`;
    const q = (s) => d.querySelector(s), on = (s, ev, fn) => q(s).addEventListener(ev, () => { fn(); schedulePreview(); });
    q('.fx').addEventListener('click', () => { state.captions.splice(i, 1); renderCaptions(); schedulePreview(); });
    on('textarea', 'input', () => { c.text = q('textarea').value; });
    on('.f', 'change', () => { c.font = q('.f').value; }); on('.bold', 'change', () => { c.bold = q('.bold').checked; });
    on('.size', 'input', () => { c.size = +q('.size').value; q('.sizeV').textContent = c.size + '%'; });
    on('.col', 'input', () => { c.color = q('.col').value; }); on('.stc', 'input', () => { c.stroke = q('.stc').value; }); on('.stw', 'input', () => { c.strokeW = +q('.stw').value; });
    on('.bx', 'change', () => { c.box = q('.bx').checked; }); on('.bxc', 'input', () => { c.boxColor = q('.bxc').value; }); on('.bxo', 'input', () => { c.boxOp = +q('.bxo').value; });
    ['st', 'en', 'fi', 'fo'].forEach((k) => on('.' + k, 'input', () => { const v = Math.max(0, +q('.' + k).value || 0); if (k === 'st') c.start = v; if (k === 'en') c.end = v; if (k === 'fi') c.fadeIn = v; if (k === 'fo') c.fadeOut = v; }));
    d.querySelectorAll('.posgrid button').forEach((b) => b.addEventListener('click', () => { c.pos = b.dataset.p; d.querySelectorAll('.posgrid button').forEach((x) => x.classList.toggle('on', x === b)); schedulePreview(); }));
    box.appendChild(d);
  });
}
$('capAdd').addEventListener('click', () => { state.captions.push(newCaption()); renderCaptions(); schedulePreview(); });
function hexA(h, a) { h = h.replace('#', ''); return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`; }
function captionPng(c, W) {
  const H = Math.max(16, Math.round(W / outAspect())), cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d'), fs = c.size / 100 * W, lines = c.text.split('\n'), lh = fs * 1.18, m = W * 0.05;
  x.font = `${c.bold ? 700 : 400} ${fs}px ${c.font}`; x.textBaseline = 'middle';
  const rtl = /[֐-׿؀-ۿ]/.test(c.text); x.direction = rtl ? 'rtl' : 'ltr';
  const tw = Math.max(...lines.map((l) => x.measureText(l).width)), th = lines.length * lh, pad = c.box ? fs * 0.38 : 0;
  const hz = c.pos.includes('l') ? 'l' : c.pos.includes('r') ? 'r' : 'c', vt = c.pos[0] === 't' ? 't' : c.pos[0] === 'b' ? 'b' : 'c';
  const bx = hz === 'l' ? m : hz === 'r' ? W - m - tw - 2 * pad : (W - tw) / 2 - pad;
  const by = vt === 't' ? m : vt === 'b' ? H - m - th - 2 * pad : (H - th) / 2 - pad;
  if (c.box) { x.fillStyle = hexA(c.boxColor, c.boxOp / 100); const r = fs * 0.25, w = tw + 2 * pad, h = th + 2 * pad; x.beginPath(); x.roundRect ? x.roundRect(bx, by, w, h, r) : x.rect(bx, by, w, h); x.fill(); }
  x.textAlign = hz === 'l' ? (rtl ? 'right' : 'left') : hz === 'r' ? (rtl ? 'left' : 'right') : 'center';
  const ax = hz === 'l' ? bx + pad + (rtl ? tw : 0) : hz === 'r' ? bx + pad + (rtl ? 0 : tw) : W / 2;
  lines.forEach((l, i) => {
    const y = by + pad + lh * (i + 0.5);
    if (c.strokeW > 0) { x.lineJoin = 'round'; x.strokeStyle = c.stroke; x.lineWidth = fs * c.strokeW / 100; x.strokeText(l, ax, y); }
    x.fillStyle = c.color; x.fillText(l, ax, y);
  });
  return cv.toDataURL('image/png');
}

// ---------- settings + render ----------
function updateReady() {
  const ready = (state.source === 'sequence') ? state.seq.length > 0 : !!state.video;
  $('export').disabled = !ready;
  $('emptyHint').style.display = ready ? 'none' : 'block';
  syncCrop();
  return ready;
}
function gather(preview) {
  const kind = state.source === 'sequence' ? 'sequence' : 'video';
  const s = {
    kind, preview, format: state.format, encoder: state.encoder,
    fps: curFps(), scaleMode: state.scaleMode, fitWidth: +$('fitWidth').value, pixelScale: state.pixelScale,
    colors: +$('colors').value, ditherMode: $('ditherMode').value, perFrame: $('perFrame').checked, diffRect: $('diffRect').checked,
    gsQuality: +$('gsQuality').value, lossy: state.caps.gifsicle ? +$('lossy').value : 0, crf: +$('crf').value,
    boomerang: $('boomerang').checked, loop: state.loop, name: $('name').value || 'my-gif', crop: state.crop,
  };
  if (kind === 'video') {
    s.inputId = state.video.id;
    const dur = state.video.duration || 0;
    s.trimStart = +$('trimIn').value / 100 * dur;
    s.trimEnd = +$('trimOut').value / 100 * dur;
    s.speed = +$('speed').value;
  } else {
    s.frames = state.seq.map((x) => ({ id: x.id, ms: x.ms }));
    s.seqFit = state.seqFit; s.seqBg = $('seqBg').value;
  }
  const capW = preview ? 640 : Math.max(800, Math.min(1920, state.scaleMode === 'fit' ? +$('fitWidth').value * 2 : 1600));
  s.captions = state.captions.filter((c) => c.text.trim()).map((c) => ({ png: captionPng(c, capW), start: c.start, end: c.end, fadeIn: c.fadeIn, fadeOut: c.fadeOut }));
  const kb = parseInt($('maxKb').value, 10);
  if (!preview && kb > 0) s.maxBytes = kb * 1024;
  return s;
}

function schedulePreview() {
  if (!$('autoPreview').checked || !updateReady()) return;
  clearTimeout(debounceT);
  debounceT = setTimeout(() => render(true), 400);
}

async function render(preview) {
  if (!updateReady()) return;
  const token = ++renderToken;
  $('spinner').hidden = false;
  try {
    const res = await fetch('/render', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(gather(preview)) });
    if (res.status === 499) return;
    if (token !== renderToken && preview) return;
    if (!res.ok) throw new Error(await res.text());
    const size = +res.headers.get('X-Size');
    const settled = JSON.parse(decodeURIComponent(res.headers.get('X-Settled') || '{}'));
    const blob = await res.blob(), url = URL.createObjectURL(blob), isVid = settled.format && settled.format !== 'gif';
    const img = $('out'), vid = $('outVid');
    [img.src, vid.src].forEach((u) => { if (u && u.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(u), 2000); });
    if (isVid) { img.hidden = true; vid.hidden = false; vid.src = url; vid.play().catch(() => {}); } else { vid.hidden = true; vid.removeAttribute('src'); img.hidden = false; img.src = url; }
    const q = settled.format === 'gif' ? (state.encoder === 'gifski' && !preview && state.caps.gifski ? 'gifski' : `${settled.colors} colors`) + (settled.lossy ? ` · lossy ${settled.lossy}` : '') : `crf ${settled.crf}`;
    $('info').textContent = `${(size / 1024).toFixed(0)} KB · ${(settled.format || 'gif').toUpperCase()} · ${settled.fps} fps · ${q}${preview && settled.format === 'gif' && state.encoder === 'gifski' ? ' · preview uses ffmpeg' : ''}`;
    if (!preview) {
      const saved = res.headers.get('X-Saved-Path');
      const a = document.createElement('a'); a.href = url; a.download = (saved && saved.split('/').pop()) || ('my-gif.' + (settled.format || 'gif')); a.click();
      const miss = settled.hitTarget === false ? ` (couldn't reach max size; smallest was ${(size / 1024).toFixed(0)} KB)` : '';
      setStatus('Saved: ' + (saved || a.download) + miss, settled.hitTarget === false ? 'err' : 'ok');
    }
  } catch (e) {
    if (!/superseded/.test(String(e))) setStatus(String(e.message || e), 'err');
  } finally {
    if (token === renderToken) $('spinner').hidden = true;
  }
}

$('export').addEventListener('click', () => { setStatus('Rendering…', ''); render(false); });
function setStatus(m, c) { $('status').textContent = m; $('status').className = 'status ' + (c || ''); }
renderCaptions(); loadCaps();
