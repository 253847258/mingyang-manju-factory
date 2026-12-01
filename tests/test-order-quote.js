// 订单报价自测：已花 + 预估 → 报价；订单写回三列。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-order-quote-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, get } = await import('../src/db.js');
const { quoteOrder, persistQuote, orderCodes } = await import('../src/order-quote.js');
const { createOrder, upsertEpisode } = await import('../src/production-order.js');
const { syncCosts } = await import('../src/cost-sync.js');

migrate();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

console.log(`=== 订单报价自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-Q1','N-Q','报价测试','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-Q1','SC-Q1',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-Q2','SC-Q1',1,2,'S01E002','第二集','storyboard',?,?)", now, now);
for (let i = 1; i <= 4; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,?,3,'draft',?)",
    `SH-Q${i}`, 'SC-Q1', i <= 2 ? 'EP-Q1' : 'EP-Q2', i, now);
}
// 第一集：2 镜全部出了关键帧（其中一张真出图有成本），且出过 1 条视频
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q1','SC-Q1','EP-Q1','SH-Q1','keyframe','generic-http','done',NULL,?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q2','SC-Q1','EP-Q1','SH-Q2','keyframe','placeholder','done',NULL,?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q3','SC-Q1','EP-Q1','SH-Q1','video','generic-http','done',3,?)", now);
const sync = syncCosts();
ok('成本对账先跑通（1 真图 + 1 占位图 + 1 视频）', sync.renders.added === 3, JSON.stringify(sync.renders));

const q = quoteOrder({ scriptId: 'SC-Q1' });
ok('两集都进入报价', q.episodes.length === 2, JSON.stringify(q.episodes.map((e) => e.code)));
const ep1 = q.episodes.find((e) => e.code === 'S01E001');
const ep2 = q.episodes.find((e) => e.code === 'S01E002');
ok('第一集：2 镜、关键帧 2 张、视频 1 条', ep1.shots === 2 && ep1.keyframeShots === 2 && ep1.videoShots === 1, JSON.stringify(ep1));
ok('第一集已花 = 真图 0.08 + 视频 3s×0.25 = 0.83', Math.abs(ep1.spent - 0.83) < 1e-6, `${ep1.spent}`);
ok('第一集预估 = 剩 1 条视频 × 3s × 0.25 = 0.75', Math.abs(ep1.estimated - 0.75) < 1e-6, `${ep1.estimated}`);
ok('第二集预估 = 2 镜出图 + 2 镜视频 = 0.16 + 1.5 = 1.66', Math.abs(ep2.estimated - 1.66) < 1e-6, `${ep2.estimated}`);
ok('报价合计 = 已花 + 预估', Math.abs(q.total - (q.spent + q.estimated)) < 1e-6, `${q.total}`);
const qm = quoteOrder({ scriptId: 'SC-Q1', markup: 0.5 });
ok('加价 50% 生效', Math.abs(qm.total - q.total * 1.5) < 1e-4, `${qm.total} vs ${q.total}`);
ok('可选关闭视频预估', Math.abs(quoteOrder({ scriptId: 'SC-Q1', codes: ['S01E002'], includeVideo: false }).episodes[0].estimated - 0.16) < 1e-6);

const order = createOrder({ projectId: 'SC-Q1', title: '报价订单', budgetLimit: 100 });
upsertEpisode({ orderId: order.id, code: 'S01E001', status: 'running', shotTotal: 2, shotDone: 2 });
upsertEpisode({ orderId: order.id, code: 'S01E002', status: 'pending', shotTotal: 2, shotDone: 0 });
ok('订单集号读取', orderCodes(order.id).join(',') === 'S01E001,S01E002', orderCodes(order.id).join(','));
const saved = persistQuote(order.id, q);
ok('报价写回订单（quote_total/cost_spent）', Number(saved.quote_total) === q.total && Number(saved.cost_spent) === q.spent,
  JSON.stringify({ q: saved.quote_total, c: saved.cost_spent }));
const row = get('SELECT quote_json FROM production_orders WHERE id=?', order.id);
ok('quote_json 明细可追溯', JSON.parse(row.quote_json).episodes.length === 2);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
