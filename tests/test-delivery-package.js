// 交付包自测：清单/报价/成片复制/zip 内容/缺失项
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-delivery-${RANDOM}.db`);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-root-'));
process.env.FACTORY_DB = DB;
process.env.FACTORY_ROOT = ROOT;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }
fs.mkdirSync(path.join(ROOT, 'data/finish'), { recursive: true });

const { migrate, run } = await import('../src/db.js');
const { createOrder, upsertEpisode } = await import('../src/production-order.js');
const { planDelivery, buildDelivery } = await import('../src/delivery-package.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };

console.log(`=== 交付包自测 · DB=${DB} ROOT=${ROOT} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-DL','N-DL','交付','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-DL1','SC-DL',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-DL2','SC-DL',1,2,'S01E002','第二集','storyboard',?,?)", now, now);
for (let i = 1; i <= 2; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,?,3,'draft',?)", `SH-DL${i}`, 'SC-DL', 'EP-DL1', i, now);
  run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES(?,?,?,?, 'keyframe','generic-http','done',?)", `RD-DLK${i}`, 'SC-DL', 'EP-DL1', `SH-DL${i}`, now);
  run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES(?,?,?,?, 'video','generic-http','done',?)", `RD-DLV${i}`, 'SC-DL', 'EP-DL1', `SH-DL${i}`, now);
}

const filmRel = 'data/finish/S01E001_final.mp4';
fs.writeFileSync(path.join(ROOT, filmRel), Buffer.alloc(2048, 1));
run("INSERT INTO episode_films(id, script_id, episode_id, status, backend, file_path, duration, created_at) VALUES('FM-DL1','SC-DL','EP-DL1','done','ffmpeg',?,120,?)", filmRel, now);

const order = createOrder({ projectId: 'SC-DL', title: '交付样片单', budgetLimit: 100 });
upsertEpisode({ orderId: order.id, code: 'S01E001', status: 'done', shotTotal: 2, shotDone: 2 });
upsertEpisode({ orderId: order.id, code: 'S01E002', status: 'pending', shotTotal: 0, shotDone: 0 });

const plan = planDelivery({ orderId: order.id });
ok('预览：2 集 / 1 部成片', plan.episodes.length === 2 && plan.films.length === 1, JSON.stringify({ e: plan.episodes.length, f: plan.films.length }));
ok('预览：成片文件存在且大小 2KB', plan.films[0].exists && plan.films[0].bytes === 2048);
ok('预览：含报价（2 集）', plan.quote && plan.quote.episodes.length === 2, JSON.stringify(plan.quote?.episodes?.length));

// 再加一集占位产物：应被闸门排除
run("INSERT INTO episode_films(id, script_id, episode_id, status, backend, file_path, duration, created_at) VALUES('FM-DL2','SC-DL','EP-DL2','done','placeholder','data/finish/fake.mp4',60,?)", now);
const plan2 = planDelivery({ orderId: order.id });
ok('占位成片被排除（excluded=1）', plan2.excluded.length === 1 && plan2.excluded[0].code === 'S01E002', JSON.stringify(plan2.excluded));
const built = buildDelivery({ orderId: order.id, markup: 0.2 });
ok('生成 zip 且存在', built.ok && fs.existsSync(path.join(ROOT, built.zip)), JSON.stringify(built));
ok('统计：1 部成片 / 2 集 / 排除 1 部占位', built.films === 1 && built.totalEpisodes === 2 && built.excluded.length === 1, JSON.stringify({ f: built.films, e: built.excluded }));

const list = spawnSync('unzip', ['-l', path.join(ROOT, built.zip)], { encoding: 'utf8' });
const names = list.stdout || '';
ok('zip 含成片 S01E001.mp4', /S01E001\.mp4/.test(names), names.slice(0, 200));

// 解包校验清单内容
const unpack = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-unzip-'));
spawnSync('unzip', ['-q', path.join(ROOT, built.zip), '-d', unpack]);
const pkgDir = path.join(unpack, fs.readdirSync(unpack)[0]);
ok('zip 含 films/quote/MANIFEST 三类文件（ASCII 命名）', fs.existsSync(path.join(pkgDir, 'films', 'S01E001.mp4')) && fs.existsSync(path.join(pkgDir, 'quote.md')) && fs.existsSync(path.join(pkgDir, 'MANIFEST.md')), JSON.stringify(fs.readdirSync(pkgDir)));
const manifestPath = path.join(pkgDir, 'MANIFEST.md');
const manifest = fs.readFileSync(manifestPath, 'utf8');
ok('清单写明占位拦截项（S01E002）', manifest.includes('S01E002') && manifest.includes('占位产物拦截'));
const quoteMd = fs.readFileSync(path.join(pkgDir, 'quote.md'), 'utf8');
ok('报价单含加价 20% 与合计', quoteMd.includes('20%') && quoteMd.includes('合计'));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
