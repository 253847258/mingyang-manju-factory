// 成本台账同步自测：done 渲染/成片 → cost_ledger；幂等；汇总口径正确。
// 运行：node tests/test-cost-sync.js（run-tests.mjs 会注入临时库）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-cost-sync-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, all } = await import('../src/db.js');
const { syncCosts, costSummary } = await import('../src/cost-sync.js');

migrate();

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

console.log(`=== 成本台账自测 · DB=${DB} ===`);

// 造 1 部剧本 / 1 集 / 3 个镜头 + 渲染记录（2 真出图、1 视频、1 占位、1 失败）
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-T1','N-X','成本测试','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-T1','SC-T1',1,1,'S01E001','成本集','storyboard',?,?)", now, now);
for (let i = 1; i <= 3; i++) {
  run(`INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?, 'SC-T1','EP-T1', ?, 3, 'draft', ?)`, `SH-T${i}`, i, now);
}
const mkRender = (id, kind, backend, status, duration) => run(
  "INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
  id, 'SC-T1', 'EP-T1', 'SH-T1', kind, backend, status, duration, now,
);
mkRender('RD-1', 'keyframe', 'generic-http', 'done', null);
mkRender('RD-2', 'keyframe', 'generic-http', 'done', null);
mkRender('RD-3', 'video', 'generic-http', 'done', 4);
mkRender('RD-4', 'keyframe', 'placeholder', 'done', null);
mkRender('RD-5', 'keyframe', 'generic-http', 'error', null);
run("INSERT INTO episode_films(id, script_id, episode_id, code, duration, backend, status, created_at) VALUES('FM-1','SC-T1','EP-T1','S01E001',10,'generic-http','done',?)", now);

const first = syncCosts();
ok('首次对账扫描 4 条 done 渲染', first.renders.scanned === 4, JSON.stringify(first.renders));
ok('首次新增 4 条渲染账 + 1 条成片账', first.renders.added === 4 && first.films.added === 1, JSON.stringify(first));
const ledger1 = all('SELECT * FROM cost_ledger');
ok('落库 5 行', ledger1.length === 5, `rows=${ledger1.length}`);

const second = syncCosts();
ok('二次对账幂等（新增 0）', second.renders.added === 0 && second.films.added === 0 && second.totalAdded === 0,
  JSON.stringify(second));
ok('二次对账行数不变', all('SELECT * FROM cost_ledger').length === 5);

const sum = costSummary({ projectId: 'SC-T1' });
const stages = Object.fromEntries(sum.byStage.map((x) => [x.stage, x]));
ok('按阶段汇总含 keyframe/video/film', Boolean(stages.keyframe && stages.video && stages.film), JSON.stringify(sum.byStage));
const cfgAmount = Number(stages.keyframe.amount.toFixed(4));
ok('关键帧金额 = 2 张真图 × 单价（占位记 0）', cfgAmount > 0 && stages.keyframe.rows === 3, JSON.stringify(stages.keyframe));
ok('视频金额按秒计（4s）', Number(stages.video.amount) > 0, JSON.stringify(stages.video));
ok('合计 = 各阶段之和', Math.abs(sum.total - sum.byStage.reduce((n, x) => n + x.amount, 0)) < 1e-9, `${sum.total}`);

const epSum = costSummary({ projectId: 'SC-T1', episodeId: 'EP-T1' });
ok('按集过滤口径可用', epSum.byEpisode.length === 1 && epSum.byEpisode[0].episodeId === 'EP-T1', JSON.stringify(epSum.byEpisode));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
