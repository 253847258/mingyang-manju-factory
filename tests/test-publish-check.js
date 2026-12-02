// 发布检查自测：真 ffmpeg 生成样片 → 容器级校验（分辨率/时长/编码/音轨/体积）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-publish-${RANDOM}.db`);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-root-'));
process.env.FACTORY_DB = DB;
process.env.FACTORY_ROOT = ROOT;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }
fs.mkdirSync(path.join(ROOT, 'data/finish'), { recursive: true });

const FFMPEG = ['ffmpeg', '/opt/homebrew/bin/ffmpeg', path.join(process.env.PWD || '', 'bin/ffmpeg')].find((c) => {
  const r = spawnSync(c, ['-version'], { encoding: 'utf8' }); return r.status === 0;
});
if (!FFMPEG) { console.log('SKIP：本机没有 ffmpeg'); process.exit(0); }

function makeFilm(name, { w = 720, h = 1280, sec = 5, audio = true } = {}) {
  const rel = `data/finish/${name}`;
  const abs = path.join(ROOT, rel);
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:d=${sec}`];
  if (audio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-shortest', '-c:a', 'aac');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', abs);
  const r = spawnSync(FFMPEG, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg 生成失败：' + String(r.stderr).slice(0, 200));
  return rel;
}

const { migrate, run } = await import('../src/db.js');
const { createOrder, upsertEpisode } = await import('../src/production-order.js');
const { checkFilm, checkOrder, PLATFORMS } = await import('../src/publish-check.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };

console.log(`=== 发布检查自测 · ROOT=${ROOT} ===`);
const good = makeFilm('good.mp4');
const short = makeFilm('short.mp4', { sec: 1 });
const landscape = makeFilm('landscape.mp4', { w: 1280, h: 720 });
const silent = makeFilm('silent.mp4', { audio: false });

const cg = checkFilm({ file: good, platform: 'douyin' });
ok('合规竖屏片：全部通过', cg.ok === true && cg.checks.every((c) => c.pass), JSON.stringify(cg.checks.filter((c) => !c.pass)));
ok('读到 720×1280 与 h264/aac', cg.video?.width === 720 && cg.video?.height === 1280 && cg.video?.codec === 'h264' && cg.audio?.codec === 'aac', JSON.stringify({ v: cg.video, a: cg.audio }));

const cs = checkFilm({ file: short, platform: 'douyin' });
ok('1 秒片：时长项不通过', cs.ok === false && cs.checks.find((c) => c.key === 'duration')?.pass === false, JSON.stringify(cs.checks.find((c) => c.key === 'duration')));

const cl = checkFilm({ file: landscape, platform: 'douyin' });
ok('横屏片：方向项不通过', cl.ok === false && cl.checks.find((c) => c.key === 'orient')?.pass === false);
ok('横屏片在 B 站规则下方向通过', checkFilm({ file: landscape, platform: 'bilibili' }).checks.find((c) => c.key === 'orient')?.pass === true);

const ca = checkFilm({ file: silent, platform: 'douyin' });
ok('无音轨：音轨项不通过', ca.ok === false && ca.checks.find((c) => c.key === 'audio')?.pass === false);

ok('文件不存在：exists=false 且不抛错', checkFilm({ file: 'data/finish/nope.mp4' }).checks[0].pass === false);
ok('平台表含抖音/视频号/B站', Boolean(PLATFORMS.douyin && PLATFORMS.shipinhao && PLATFORMS.bilibili));

// 订单级：一集有成片、一集没有
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-PB','N-PB','发布','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-PB1','SC-PB',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-PB2','SC-PB',1,2,'S01E002','第二集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-PB1','SC-PB','EP-PB1',1,3,'draft',?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('RD-PBK','SC-PB','EP-PB1','SH-PB1','keyframe','generic-http','done',?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('RD-PBV','SC-PB','EP-PB1','SH-PB1','video','generic-http','done',?)", now);
run("INSERT INTO episode_films(id, script_id, episode_id, status, backend, file_path, duration, created_at) VALUES('FM-PB','SC-PB','EP-PB1','done','ffmpeg',?,5,?)", good, now);
const order = createOrder({ projectId: 'SC-PB', title: '发布检查单' });
upsertEpisode({ orderId: order.id, code: 'S01E001', status: 'done', shotTotal: 1, shotDone: 1 });
upsertEpisode({ orderId: order.id, code: 'S01E002', status: 'pending', shotTotal: 0, shotDone: 0 });
const co = checkOrder({ orderId: order.id, platform: 'douyin' });
ok('订单级：1 集检查通过 / 1 集未合成跳过', co.checked === 1 && co.passed === 1 && co.total === 2, JSON.stringify({ c: co.checked, p: co.passed, t: co.total }));
ok('订单级：因有未合成集 → allPass=false', co.allPass === false);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
