// 订单控制台自测：逐集进度 / 同集号取渲染最多 / 同步回写 / 成片判定
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-order-console-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, get } = await import('../src/db.js');
const { createOrder, upsertEpisode, getOrder } = await import('../src/production-order.js');
const { orderEpisodes, syncOrderProgress } = await import('../src/order-console.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };

console.log(`=== 订单控制台自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-OC','N-OC','订单台','manju',?,?)", now, now);
// 两集：E001 有两条同集号（老的三镜有渲染，新的零渲染）；E002 无镜头
for (const [eid, code, title] of [['EP-OC1', 'S01E001', '旧版'], ['EP-OC2', 'S01E001', '新版'], ['EP-OC3', 'S01E002', '第二集']]) {
  run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES(?,?,1,1,?,?,'storyboard',?,?)", eid, 'SC-OC', code, title, now, now);
}
for (let i = 1; i <= 3; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,?,3,'draft',?)", `SH-OC${i}`, 'SC-OC', 'EP-OC1', i, now);
}
for (let i = 1; i <= 3; i++) {
  run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES(?,?,?,?, 'keyframe','placeholder','done',?)", `RD-K${i}`, 'SC-OC', 'EP-OC1', `SH-OC${i}`, now);
}
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('RD-V1','SC-OC','EP-OC1','SH-OC1','video','placeholder','done',?)", now);
run("INSERT INTO episode_films(id, script_id, episode_id, status, file_path, duration, created_at) VALUES('FM-OC','SC-OC','EP-OC3','done','data/finish/x.mp4',120,?)", now);

const order = createOrder({ projectId: 'SC-OC', title: '订单台样片', budgetLimit: 100 });
upsertEpisode({ orderId: order.id, code: 'S01E001', status: 'pending', shotTotal: 0, shotDone: 0 });
upsertEpisode({ orderId: order.id, code: 'S01E002', status: 'pending', shotTotal: 0, shotDone: 0 });

const view = orderEpisodes(order.id);
ok('两集都返回', view.episodes.length === 2, JSON.stringify(view.episodes.map((e) => e.code)));
const e1 = view.episodes.find((e) => e.code === 'S01E001');
ok('同集号取“有渲染”的那条（EP-OC1）', e1.scriptEpisodeId === 'EP-OC1', e1.scriptEpisodeId);
ok('E001：3 镜 / 3 关键帧 / 1 视频 / 无成片', e1.shots === 3 && e1.keyframes === 3 && e1.videos === 1 && e1.film === null, JSON.stringify(e1));
ok('E001 阶段=keyframe 之后（video）', e1.stage === 'video', e1.stage);
const e2 = view.episodes.find((e) => e.code === 'S01E002');
ok('E002：成片存在 → stage=filmed', e2.stage === 'filmed' && e2.film?.id === 'FM-OC', JSON.stringify({ s: e2.stage, f: e2.film }));

const sync = syncOrderProgress(order.id);
const s1 = sync.updated.find((x) => x.code === 'S01E001');
const s2 = sync.updated.find((x) => x.code === 'S01E002');
ok('同步：E001 shotTotal=3 / shotDone=3 / status=rendered', s1.shotTotal === 3 && s1.shotDone === 3 && s1.status === 'rendered', JSON.stringify(s1));
ok('同步：E002 有成片 → done', s2.status === 'done', JSON.stringify(s2));
const row = get("SELECT * FROM production_order_episodes WHERE order_id=? AND code='S01E001'", order.id);
ok('落库：shot_total/shot_done 已回写', Number(row.shot_total) === 3 && Number(row.shot_done) === 3, JSON.stringify(row));
ok('订单仍在（未误删）', Boolean(getOrder(order.id)));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
