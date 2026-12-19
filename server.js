// GIF Studio - local server (no external npm deps; engine = ffmpeg on PATH)
// Optional: gifski (higher-quality GIF encoder) and gifsicle (lossy GIF compression),
// detected at start-up via /caps; the UI only offers them when installed.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const UPLOADS = path.join(ROOT, 'uploads');
const OUTPUT = path.join(ROOT, 'output');
const WORK = path.join(ROOT, 'work');
const NORM = path.join(WORK, 'norm');
const PORT = process.env.PORT || 8800;
for (const d of [UPLOADS, OUTPUT, WORK, NORM]) fs.mkdirSync(d, { recursive: true });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.gif': 'image/gif' };
const OUT_TYPE = { gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm' };

// allowed fps = 100/n so GIF centisecond timing stays accurate
const FPS_STEPS = [50, 100 / 3, 25, 20, 100 / 6, 12.5, 10, 100 / 12, 8, 5];
const nearestLowerFps = (f) => { for (const s of FPS_STEPS) if (s <= f + 1e-6) return s; return 5; };

function which(bin) { try { return execFileSync('/usr/bin/which', [bin], { env: { PATH: process.env.PATH + ':/opt/homebrew/bin:/usr/local/bin' } }).toString().trim() || null; } catch { return null; } }
const CAPS = { gifski: which('gifski'), gifsicle: which('gifsicle') };

let currentPreview = null; // kill stale preview jobs

// ---------- helpers ----------
function sendStatic(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 80 * 1024 * 1024) req.destroy(); chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function ffprobe(file) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,duration:format=duration',
      '-of', 'json', file], (err, stdout) => {
      if (err) return resolve({});
      try {
        const j = JSON.parse(stdout);
        const s = (j.streams && j.streams[0]) || {};
        const dur = parseFloat(s.duration) || parseFloat(j.format && j.format.duration) || 0;
        resolve({ width: s.width, height: s.height, duration: dur });
      } catch { resolve({}); }
    });
  });
}
function run(bin, args, isPreview) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    if (isPreview) { if (currentPreview && !currentPreview.killed) currentPreview.kill('SIGKILL'); currentPreview = p; }
    p.on('close', (code, sig) => {
      if (isPreview && currentPreview === p) currentPreview = null;
      if (code === 0) resolve(); else reject(new Error(sig === 'SIGKILL' ? 'killed' : err.split('\n').slice(-8).join('\n')));
    });
    p.on('error', reject);
  });
}
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// ---------- inputs ----------
// Sequence: every frame is normalised to the first frame's size (pad / crop / stretch),
// cached in work/norm, then fed through the concat demuxer with a per-frame duration.
async function prepareInput(s) {
  if (s.kind === 'video') {
    const file = path.join(UPLOADS, path.basename(s.inputId));
    if (!fs.existsSync(file)) throw new Error('input not found: ' + s.inputId);
    return { args: [...(s.trimStart ? ['-ss', String(s.trimStart)] : []), ...(s.trimEnd && s.trimEnd > (s.trimStart || 0) ? ['-t', String(s.trimEnd - (s.trimStart || 0))] : []), '-i', file] };
  }
  const frames = (s.frames || []).filter((f) => f && f.id);
  if (!frames.length) throw new Error('no frames');
  const first = path.join(UPLOADS, path.basename(frames[0].id));
  const m0 = await ffprobe(first);
  const W = even(m0.width || 640), H = even(m0.height || 480);
  const fit = s.seqFit || 'pad', bg = /^#[0-9a-f]{6}$/i.test(s.seqBg || '') ? s.seqBg : '#ffffff';
  const vf = fit === 'crop' ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`
    : fit === 'stretch' ? `scale=${W}:${H}`
    : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x${bg.slice(1)}`;
  const list = [];
  for (const f of frames) {
    const src = path.join(UPLOADS, path.basename(f.id));
    if (!fs.existsSync(src)) throw new Error('frame missing: ' + f.id);
    const key = crypto.createHash('md5').update([f.id, W, H, fit, bg].join('|')).digest('hex').slice(0, 16);
    const out = path.join(NORM, key + '.png');
    if (!fs.existsSync(out)) await run('ffmpeg', ['-hide_banner', '-y', '-i', src, '-vf', vf + ',format=rgb24', '-frames:v', '1', out], false);
    const sec = Math.max(0.02, (+f.ms || 100) / 1000);
    list.push(`file '${out.replace(/'/g, "'\\''")}'`, `duration ${sec.toFixed(3)}`);
  }
  list.push(list[list.length - 2]); // concat demuxer: repeat the last file so its duration is honoured
  const listFile = path.join(WORK, 'seq-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.txt');
  fs.writeFileSync(listFile, list.join('\n') + '\n');
  const total = frames.reduce((t, f) => t + Math.max(0.02, (+f.ms || 100) / 1000), 0);
  return { args: ['-f', 'concat', '-safe', '0', '-i', listFile], cleanup: [listFile], dur: total };
}
// captions arrive as transparent PNGs drawn in the browser (this ffmpeg has no drawtext)
function prepareCaptions(s, tag) {
  const caps = [];
  (s.captions || []).forEach((c, i) => {
    const m = /^data:image\/png;base64,(.+)$/.exec(c.png || '');
    if (!m) return;
    const f = path.join(WORK, `cap-${tag}-${i}.png`);
    fs.writeFileSync(f, Buffer.from(m[1], 'base64'));
    caps.push({ ...c, file: f });
  });
  return caps;
}

// ---------- filter graph ----------
function baseChain(s, preview) {
  const chain = [];
  if (s._seqDur) chain.push(`trim=end=${s._seqDur.toFixed(3)}`, 'setpts=PTS-STARTPTS'); // drop the concat demuxer's repeated last frame
  if (s.crop && s.crop.w > 1 && s.crop.h > 1) chain.push(`crop=${even(s.crop.w)}:${even(s.crop.h)}:${Math.round(s.crop.x)}:${Math.round(s.crop.y)}`);
  if (s.kind === 'video' && s.speed && s.speed !== 1) chain.push(`setpts=${(1 / s.speed).toFixed(5)}*PTS`);
  chain.push(`fps=${(+s.fps).toFixed(4)}`);
  if (s.scaleMode === 'pixel') {
    const n = Math.max(1, Math.min(8, Math.round(s.pixelScale || 1)));
    chain.push(`scale=iw*${n}:ih*${n}:flags=neighbor`);
  } else {
    let w = Math.max(16, Math.round(s.fitWidth || 480));
    if (preview && w > 480) w = 480;
    chain.push(`scale=${even(w)}:-2:flags=lanczos`);
  }
  return chain;
}
function buildGraph(s, caps, preview, mode /* 'gif' | 'frames' | 'video' */) {
  let fc = `[0:v]${baseChain(s, preview).join(',')}[b0];`;
  let cur = 'b0';
  caps.forEach((c, i) => {
    const k = i + 1, st = Math.max(0, +c.start || 0), en = +c.end > st ? +c.end : 0, fi = Math.max(0, +c.fadeIn || 0), fo = Math.max(0, +c.fadeOut || 0);
    let cf = `[${k}:v]format=rgba`;
    if (fi > 0) cf += `,fade=t=in:st=${st.toFixed(3)}:d=${fi.toFixed(3)}:alpha=1`;
    if (fo > 0 && en > 0) cf += `,fade=t=out:st=${Math.max(st, en - fo).toFixed(3)}:d=${fo.toFixed(3)}:alpha=1`;
    fc += `${cf}[c${k}];[c${k}][${cur}]scale2ref[c${k}s][r${k}];`;
    const enable = (st > 0 || en > 0) ? `:enable='between(t,${st.toFixed(3)},${en > 0 ? en.toFixed(3) : 99999})'` : '';
    fc += `[r${k}][c${k}s]overlay=0:0:shortest=1${enable}[o${k}];`;
    cur = `o${k}`;
  });
  if (s.boomerang) { fc += `[${cur}]split[bf][bb];[bb]reverse[br];[bf][br]concat=n=2:v=1[bm];`; cur = 'bm'; }
  if (mode === 'gif') {
    const colors = Math.max(2, Math.min(256, Math.round(s.colors || 128)));
    const dm = ['none', 'bayer', 'floyd_steinberg', 'sierra2_4a'].includes(s.ditherMode) ? s.ditherMode : 'none';
    const pgen = `palettegen=max_colors=${colors}` + (s.perFrame ? ':stats_mode=single' : '');
    const puse = `paletteuse=dither=${dm}` + (dm === 'bayer' ? ':bayer_scale=3' : '') + (s.perFrame ? ':new=1' : '') + (s.diffRect ? ':diff_mode=rectangle' : '');
    fc += `[${cur}]split[p0][p1];[p1]${pgen}[pal];[p0][pal]${puse}[out]`;
  } else if (mode === 'video') {
    fc += `[${cur}]pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[out]`;
  } else {
    fc += `[${cur}]format=rgba[out]`;
  }
  return fc;
}
function inputArgs(inp, caps, s) {
  const a = [...inp.args];
  caps.forEach((c) => a.push('-loop', '1', '-framerate', String((+s.fps).toFixed(4)), '-i', c.file));
  return a;
}
function gifLoop(s) { return s.loop === 'once' ? ['-loop', '-1'] : ['-loop', '0']; }

// one render pass → outPath
async function encode(s, inp, caps, outPath, preview) {
  const fmt = s.format || 'gif';
  const base = ['-hide_banner', '-y', ...inputArgs(inp, caps, s)];
  if (fmt === 'mp4' || fmt === 'webm') {
    const crf = Math.round(s.crf || (fmt === 'mp4' ? 23 : 33));
    const enc = fmt === 'mp4'
      ? ['-c:v', 'libx264', '-preset', preview ? 'ultrafast' : 'slow', '-crf', String(crf), '-movflags', '+faststart']
      : ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(crf), '-row-mt', '1', '-deadline', preview ? 'realtime' : 'good', '-cpu-used', preview ? '8' : '2'];
    await run('ffmpeg', [...base, '-filter_complex', buildGraph(s, caps, preview, 'video'), '-map', '[out]', '-an', ...enc, outPath], preview);
    return;
  }
  if (s.encoder === 'gifski' && CAPS.gifski && !preview) {
    const dir = path.join(WORK, 'gs-' + Date.now()); fs.mkdirSync(dir);
    try {
      await run('ffmpeg', [...base, '-filter_complex', buildGraph(s, caps, preview, 'frames'), '-map', '[out]', path.join(dir, 'f-%05d.png')], false);
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort().map((f) => path.join(dir, f));
      await run(CAPS.gifski, ['--fps', String(+s.fps), '--quality', String(Math.round(s.gsQuality || 90)), '--repeat', s.loop === 'once' ? '-1' : '0', '-o', outPath, ...files], false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  } else {
    await run('ffmpeg', [...base, '-filter_complex', buildGraph(s, caps, preview, 'gif'), '-map', '[out]', ...gifLoop(s), '-f', 'gif', outPath], preview);
  }
  if (!preview && CAPS.gifsicle && s.lossy > 0) await run(CAPS.gifsicle, ['-b', '-O3', `--lossy=${Math.round(s.lossy)}`, outPath], false);
}

async function handleRender(req, res) {
  let s;
  try { s = await readJson(req); } catch { res.writeHead(400); res.end('bad json'); return; }
  const preview = !!s.preview, fmt = ['gif', 'mp4', 'webm'].includes(s.format) ? s.format : 'gif';
  s.format = fmt;
  const tag = (preview ? 'p' : 'e') + Date.now();
  let inp, caps = [];
  try { inp = await prepareInput(s); caps = prepareCaptions(s, tag); if (inp.dur) s._seqDur = inp.dur; }
  catch (e) { res.writeHead(400); res.end(String(e.message)); return; }
  const outPath = path.join(preview ? WORK : OUTPUT,
    (preview ? 'preview' : ((s.name || 'out').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 60) + '-' +
      new Date().toTimeString().slice(0, 8).replace(/:/g, ''))) + '.' + fmt);
  const cleanup = () => { (inp.cleanup || []).forEach((f) => fs.rmSync(f, { force: true })); caps.forEach((c) => fs.rmSync(c.file, { force: true })); };
  try {
    const settled = { ...s };
    await encode(settled, inp, caps, outPath, preview);
    let hitTarget = true;
    if (!preview && s.maxBytes) {
      const steps = fmt === 'gif' ? [
        (x) => { x.ditherMode = 'none'; x.diffRect = true; },
        (x) => { if (CAPS.gifsicle) x.lossy = Math.max(x.lossy || 0, 60); else x.colors = Math.max(32, Math.round((x.colors || 128) * 0.75)); },
        (x) => { if (x.scaleMode === 'fit') x.fitWidth = Math.round((x.fitWidth || 480) * 0.8); else x.pixelScale = Math.max(1, x.pixelScale - 1); },
        (x) => { x.fps = nearestLowerFps((+x.fps) - 0.01); },
        (x) => { x.colors = Math.max(16, Math.round((x.colors || 128) / 2)); if (CAPS.gifsicle) x.lossy = 120; },
        (x) => { if (x.scaleMode === 'fit') x.fitWidth = Math.round((x.fitWidth || 480) * 0.7); },
      ] : [
        (x) => { x.crf = (x.crf || 26) + 4; }, (x) => { x.crf += 4; },
        (x) => { if (x.scaleMode === 'fit') x.fitWidth = Math.round((x.fitWidth || 480) * 0.75); },
        (x) => { x.crf += 4; x.fps = nearestLowerFps((+x.fps) - 0.01); },
      ];
      for (let i = 0; i < steps.length && fs.statSync(outPath).size > s.maxBytes; i++) {
        steps[i](settled);
        await encode(settled, inp, caps, outPath, false);
      }
      hitTarget = fs.statSync(outPath).size <= s.maxBytes;
    }
    cleanup();
    const data = fs.readFileSync(outPath);
    res.writeHead(200, {
      'Content-Type': OUT_TYPE[fmt],
      'X-Size': String(data.length),
      'X-Settled': encodeURIComponent(JSON.stringify({ fps: +(+settled.fps).toFixed(2), colors: settled.colors, fitWidth: settled.fitWidth, crf: settled.crf, lossy: settled.lossy, hitTarget, format: fmt })),
      ...(preview ? {} : { 'X-Saved-Path': outPath, 'Content-Disposition': `attachment; filename="${path.basename(outPath)}"` }),
    });
    res.end(data);
  } catch (e) {
    cleanup();
    if (/killed/i.test(e.message)) { res.writeHead(499); res.end('superseded'); return; }
    res.writeHead(500); res.end('ffmpeg failed:\n' + e.message);
  }
}

async function handleUpload(req, res, url) {
  const ext = (url.searchParams.get('ext') || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 5);
  const id = crypto.randomBytes(8).toString('hex') + '.' + ext;
  const dest = path.join(UPLOADS, id);
  const ws = fs.createWriteStream(dest);
  req.pipe(ws);
  ws.on('finish', async () => {
    const meta = await ffprobe(dest);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id, ...meta }));
  });
  ws.on('error', () => { res.writeHead(500); res.end('upload failed'); });
  req.on('error', () => ws.destroy());
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'POST' && url.pathname === '/upload') return handleUpload(req, res, url);
  if (req.method === 'POST' && url.pathname === '/render') return handleRender(req, res);
  if (req.method === 'GET' && url.pathname === '/caps') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ gifski: !!CAPS.gifski, gifsicle: !!CAPS.gifsicle })); return; }
  if (req.method === 'GET' && url.pathname === '/source') { // original upload, for the crop tool / caption preview
    const f = path.join(UPLOADS, path.basename(url.searchParams.get('id') || ''));
    if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); fs.createReadStream(f).pipe(res); return;
  }
  if (req.method === 'GET') {
    const p = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end('forbidden'); return; }
    return sendStatic(res, file);
  }
  res.writeHead(405); res.end('method not allowed');
});
server.listen(PORT, '127.0.0.1', () => console.log(`\n  GIF Studio → http://127.0.0.1:${PORT}\n  Exports: ${OUTPUT}\n  gifski: ${CAPS.gifski ? 'yes' : 'no'} · gifsicle: ${CAPS.gifsicle ? 'yes' : 'no'}\n`));
