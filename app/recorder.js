// Server recording. LiveKit's recording service (egress) saves every camera and microphone as its own file in RAW.
// After the call this merges them into one side-by-side MP4: customer left, agent right, both voices.
// Self-test of the merge: node recorder.js selftest
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const FPS = 15, W = 640, H = 480;

function run(cmd, args) { // low priority, so live calls come first
  const nice = process.platform === 'linux' ? ['nice', '-n', '19'] : [], all = [...nice, cmd, ...args];
  return new Promise((ok, no) => {
    const p = spawn(all[0], all.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }), timer = setTimeout(() => p.kill('SIGKILL'), 3 * 36e5); let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err = (err + d).slice(-2000));
    p.on('error', e => { clearTimeout(timer); no(e); });
    p.on('close', c => { clearTimeout(timer); c === 0 ? ok(out) : no(new Error(`${cmd} failed (${c}): ${err.trim().split('\n').slice(-3).join(' / ')}`)); });
  });
}
const FFMPEG = process.env.FFMPEG || 'ffmpeg', FFPROBE = process.env.FFPROBE || 'ffprobe';
const ffmpeg = args => run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '2', ...args]);
const seconds = async f => { const s = parseFloat(await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nk=1:nw=1', f])); if (!(s > 0)) throw new Error('empty clip'); return s; };

// clips: [{ file, who: 'agent'|'customer', kind: 'audio'|'video', at: start in ms }], from/to: part of the call to keep, in ms
async function merge(clips, from, to, out, tmp) {
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  try {
    // 1. Bring each clip to one steady format. Phones change picture size during a call, which would upset the merge.
    const ready = []; let skipped = 0;
    for (const [i, c] of clips.entries()) try {
      const f = path.join(tmp, i + (c.kind === 'video' ? '.mp4' : '.m4a'));
      await ffmpeg(c.kind === 'video'
        ? ['-i', c.file, '-an', '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS},format=yuv420p`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', f]
        : ['-i', c.file, '-vn', '-af', 'aresample=48000:async=1', '-ac', '1', '-c:a', 'aac', '-b:a', '96k', f]);
      ready.push({ ...c, file: f, len: await seconds(f) });
    } catch (e) { skipped++; console.error('Recording clip skipped:', path.basename(c.file), e.message); }
    // 2. Place each clip at its time. A clip that began before "from" is cut (skip), a later one is delayed (off).
    const use = ready.map(c => { const d = (c.at - from) / 1000, skip = Math.max(0, -d); return { ...c, skip, off: Math.max(0, d), len: c.len - skip }; }).filter(c => c.len > 0.05 && c.off < (to - from) / 1000);
    if (!use.length) throw new Error('No usable clips');
    const total = Math.min((to - from) / 1000, Math.max(...use.map(c => c.off + c.len))), n = x => x.toFixed(3);
    const args = ['-f', 'lavfi', '-i', `color=c=black:s=${2 * W}x${H}:r=${FPS}:d=${n(total)}`], graph = []; let last = '0:v', voices = '', count = 0;
    use.forEach((c, i) => {
      const k = i + 1; args.push('-ss', n(c.skip), '-i', c.file);
      if (c.kind === 'video') {
        graph.push(`[${k}:v]setpts=PTS-STARTPTS+${n(c.off)}/TB[p${k}]`, `[${last}][p${k}]overlay=x=${c.who === 'agent' ? W : 0}:y=0:eof_action=pass:enable='between(t,${n(c.off)},${n(c.off + c.len)})'[o${k}]`); last = 'o' + k;
      } else { graph.push(`[${k}:a]asetpts=PTS-STARTPTS,adelay=${Math.round(c.off * 1000)}:all=1[a${k}]`); voices += `[a${k}]`; count++; }
    });
    if (count) graph.push(`${voices}amix=inputs=${count}:duration=longest:normalize=0,alimiter=limit=0.95[voice]`);
    if (last === '0:v') { graph.push('[0:v]null[pic]'); last = 'pic'; }
    const part = path.join(tmp, 'done.mp4');
    await ffmpeg([...args, '-filter_complex', graph.join(';'), '-map', `[${last}]`, ...(count ? ['-map', '[voice]', '-c:a', 'aac', '-b:a', '64k'] : []), '-t', n(total),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '1M', '-bufsize', '2M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', part]);
    const got = await seconds(part); if (Math.abs(got - total) > Math.max(2, total * 0.02)) throw new Error(`Merged video is ${got}s long, expected ${n(total)}s`);
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(part, out);
    return { size: fs.statSync(out).size, skipped };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

module.exports = function recorder({ lk, calls, save, raw, files, tmp, newName }) {
  fs.mkdirSync(raw, { recursive: true });
  const LIVE = ['EGRESS_STARTING', 'EGRESS_ACTIVE'], missing = new Map(); // track -> when it was first seen without a recording
  const GRACE = +(process.env.RECORD_GRACE_SECONDS || 15) * 1000, SETTLE = +(process.env.MERGE_AFTER_SECONDS || 10) * 1000, RETRY = +(process.env.MERGE_RETRY_SECONDS || 300) * 1000;
  for (const c of Object.values(calls)) if (['merging', 'failed'].includes(c.rec?.state)) c.rec = { ...c.rec, state: 'waiting', tries: 0, next: 0 }; // a restart gives old problems another chance

  // During a call: is every camera and microphone being recorded? Starts what is missing. Returns false while something is not recorded.
  async function check(c, people) {
    const tracks = people.flatMap(p => (p.tracks || []).map(t => t.sid)); if (!tracks.length) return c.recOk;
    const live = new Set((await lk.recordings(c.id)).filter(e => LIVE.includes(e.status)).map(e => e.track));
    let ok = true;
    for (const t of tracks) {
      if (live.has(t)) { missing.delete(t); continue; }
      const since = missing.get(t) ?? Date.now(); missing.set(t, since);
      if (Date.now() - since < GRACE) continue; // it normally starts by itself within seconds
      ok = false; c.recGap = true;
      await lk.record(c.id, t).catch(e => console.error(e.message));
    }
    return ok;
  }
  const manifests = id => fs.readdirSync(raw).filter(f => f.endsWith('.json')).map(f => { try { return { ...JSON.parse(fs.readFileSync(path.join(raw, f), 'utf8')), json: f }; } catch { return {}; } }).filter(m => m.room_name === id);
  const rawFiles = id => { const own = manifests(id).map(m => m.json); return fs.readdirSync(raw).filter(f => f.startsWith(id + '_') || own.includes(f)); };
  const drop = id => rawFiles(id).forEach(f => fs.rmSync(path.join(raw, f), { force: true }));

  async function finishOne(c) { // returns false if the files are not complete yet
    const list = await lk.recordings(c.id).catch(() => null), late = Date.now() - c.ended > 10 * 60e3;
    if (!late && (!list || list.some(e => [...LIVE, 'EGRESS_ENDING'].includes(e.status)))) return false;
    if (!c.joined) { drop(c.id); c.rec = { state: 'none' }; save(); return true; } // nobody came: nothing worth keeping
    const starts = new Map((list || []).flatMap(e => e.files.map(f => [path.basename(f.name), f.start])));
    const clips = manifests(c.id).flatMap(m => (m.files || []).map(f => { const name = path.basename(f.filename || f.location || ''); return { name, file: path.join(raw, name), who: m.publisher_identity,
      kind: /^(camera|screen_share)$/i.test(m.track_source || '') || /video/i.test(m.track_kind || '') ? 'video' : 'audio', at: (starts.get(name) || +m.started_at || 0) / 1e6 }; }))
      .filter(x => x.name.startsWith(c.id + '_') && x.at && ['agent', 'customer'].includes(x.who) && fs.existsSync(x.file)).sort((a, b) => a.at - b.at);
    if (!clips.length) throw new Error('No recording files were found');
    c.rec = { ...c.rec, state: 'merging' }; save();
    const name = newName('recording', 'mp4'), r = await merge(clips, c.joined - 1000, c.ended + 1000, path.join(files, c.id, name), tmp);
    const partial = !!(c.recGap || r.skipped || (list || []).some(e => /FAILED|ABORTED|LIMIT/.test(e.status)));
    c.files = [...c.files, { name, kind: 'recording', size: r.size, at: Date.now() }]; c.rec = { state: 'done', partial }; save(); drop(c.id);
    return true;
  }
  let busy = false;
  async function next() { // one merge at a time
    if (busy) return; busy = true;
    try {
      const now = Date.now(), due = Object.values(calls).filter(c => c.rec?.state === 'waiting' && now - c.ended > SETTLE && now >= (c.rec.next || 0)).sort((a, b) => a.ended - b.ended);
      for (const c of due) try { await finishOne(c); } catch (e) {
        console.error('Recording of call', c.id.slice(0, 6), 'failed:', e.message); const tries = (c.rec.tries || 0) + 1;
        c.rec = { ...c.rec, tries, state: tries < 3 ? 'waiting' : 'failed', next: Date.now() + RETRY }; save(); // the raw files stay
      }
    } catch (e) { console.error(e); } finally { busy = false; }
  }
  const cleanup = limit => { for (const f of fs.readdirSync(raw)) { const p = path.join(raw, f); if (fs.statSync(p).mtimeMs < limit) fs.rmSync(p, { force: true }); } };
  return { check, next, cleanup };
};
module.exports.merge = merge;

if (require.main === module && process.argv[2] === 'selftest') (async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rec-')), f = x => path.join(dir, x), t = 1e12;
  const vid = (out, size, len, color) => ffmpeg(['-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=24:d=${len}`, '-c:v', 'libvpx', '-b:v', '300k', '-deadline', 'realtime', '-cpu-used', '8', out]);
  const aud = (out, hz, len) => ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${len}:sample_rate=48000`, '-c:a', 'libopus', out]);
  try {
    await vid(f('a.webm'), '1280x720', 10, 'blue'); await vid(f('c1.webm'), '480x640', 3, 'red'); await vid(f('c2.webm'), '640x360', 3, 'red'); await aud(f('a.ogg'), 400, 10); await aud(f('c.ogg'), 900, 6);
    // a phone turned sideways: the picture size changes inside one file
    await fs.promises.writeFile(f('list.txt'), "file 'c1.webm'\nfile 'c2.webm'\n"); await ffmpeg(['-f', 'concat', '-safe', '0', '-i', f('list.txt'), '-c', 'copy', f('c.webm')]);
    const out = f('out/r.mp4');
    const r = await merge([{ file: f('a.webm'), who: 'agent', kind: 'video', at: t }, { file: f('a.ogg'), who: 'agent', kind: 'audio', at: t }, { file: f('c.webm'), who: 'customer', kind: 'video', at: t + 3000 }, { file: f('c.ogg'), who: 'customer', kind: 'audio', at: t + 3000 }], t + 2000, t + 10000, out, f('tmp'));
    const len = await seconds(out); if (r.skipped || Math.abs(len - 8) > 0.5) throw new Error(`length ${len}, skipped ${r.skipped}`);
    // colour of each half at 0.5 s (customer not there yet), 2 s, 5 s (after turning) and 7.6 s (customer gone)
    const px = async (at, x) => { const o = f('px.raw'); await ffmpeg(['-ss', String(at), '-i', out, '-frames:v', '1', '-vf', `crop=8:8:${x}:236,scale=1:1,format=rgb24`, '-f', 'rawvideo', o]); const [R, , B] = fs.readFileSync(o); return R > 150 ? 'red' : B > 150 ? 'blue' : 'black'; };
    const seen = []; for (const at of [0.5, 2, 5, 7.6]) seen.push(await px(at, 316) + '/' + await px(at, 956));
    if (seen.join(' ') !== 'black/blue red/blue red/blue black/blue') throw new Error('wrong picture: ' + seen.join(' '));
    const streams = await run(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]); if (!/h264/.test(streams) || !/aac/.test(streams)) throw new Error('streams: ' + streams);
    console.log('Recording self-test passed');
  } catch (e) { console.error('Recording self-test FAILED:', e.message); process.exitCode = 1; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
