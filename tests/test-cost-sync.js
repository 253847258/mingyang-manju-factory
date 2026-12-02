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

// ---------- 过滤：scriptId / from / to ----------
const core = (s) => ({ total: s.total, currency: s.currency, byStage: s.byStage, byEpisode: s.byEpisode });
const baseNoArgs = costSummary();

ok('无参数汇总字段与旧版一致（ok/scope/total/currency/byStage/byEpisode）',
  JSON.stringify(Object.keys(baseNoArgs)) === JSON.stringify(['ok', 'scope', 'total', 'currency', 'byStage', 'byEpisode']),
  JSON.stringify(Object.keys(baseNoArgs)));
ok('无参数 scope 仍只有 projectId/episodeId',
  JSON.stringify(Object.keys(baseNoArgs.scope)) === JSON.stringify(['projectId', 'episodeId']),
  JSON.stringify(baseNoArgs.scope));
const dbTotal = Number(all('SELECT COALESCE(SUM(amount),0) AS amount FROM cost_ledger')[0].amount);
ok('无参数合计 = 全表 SQL 求和（口径未变）', Math.abs(baseNoArgs.total - dbTotal) < 1e-9, `${baseNoArgs.total} vs ${dbTotal}`);
ok('无参数时 costSummary({}) 与 costSummary() 完全一致', JSON.stringify(costSummary({})) === JSON.stringify(baseNoArgs));

const mkLedger = (id, scriptId, episodeId, stage, amount, at) => run(
  "INSERT INTO cost_ledger(id, project_id, episode_id, stage, amount, currency, meta, created_at) VALUES(?,?,?,?,?,'CNY',NULL,?)",
  id, scriptId, episodeId, stage, amount, at,
);
mkLedger('CL-T2', 'SC-T2', 'EP-T2', 'keyframe', 9.5, now);

const onlyT1 = costSummary({ scriptId: 'SC-T1' });
ok('scriptId 过滤后合计与不过滤原合计一致（只含该剧本）',
  Math.abs(onlyT1.total - baseNoArgs.total) < 1e-9, `${onlyT1.total} vs ${baseNoArgs.total}`);
ok('scriptId 过滤后 byStage 与不过滤完全一致',
  JSON.stringify(onlyT1.byStage) === JSON.stringify(baseNoArgs.byStage), JSON.stringify(onlyT1.byStage));
ok('scriptId 与 projectId 两种口径结果一致',
  JSON.stringify(core(onlyT1)) === JSON.stringify(core(costSummary({ projectId: 'SC-T1' }))));
const onlyT2 = costSummary({ scriptId: 'SC-T2' });
ok('scriptId 过滤不混入其他剧本（SC-T2 只有 1 行 9.5）',
  onlyT2.total === 9.5 && onlyT2.byStage.length === 1 && onlyT2.byStage[0].rows === 1, JSON.stringify(onlyT2));
const noneScript = costSummary({ scriptId: 'SC-NOPE' });
ok('scriptId 无匹配返回空汇总',
  noneScript.total === 0 && noneScript.byStage.length === 0 && noneScript.byEpisode.length === 0, JSON.stringify(noneScript));
ok('scriptId 可与 episodeId 组合', costSummary({ scriptId: 'SC-T1', episodeId: 'EP-T1' }).total === baseNoArgs.total);
ok('scope 回显新过滤且不塞旧键之外的空值',
  onlyT2.scope.scriptId === 'SC-T2' && !('from' in onlyT2.scope) && !('to' in onlyT2.scope), JSON.stringify(onlyT2.scope));

mkLedger('CL-OLD', 'SC-T3', 'EP-T3', 'legacy', 1.25, '2000-01-01T00:00:00.000Z');
mkLedger('CL-FUT', 'SC-T3', 'EP-T3', 'future', 2.5, '2099-01-01T00:00:00.000Z');
const anchorMs = Date.parse(String(all("SELECT created_at FROM cost_ledger WHERE id='CL-T2'")[0].created_at));
ok('时间锚点可解析为 ISO', !Number.isNaN(anchorMs), String(anchorMs));
const inWindow = costSummary({ from: new Date(anchorMs - 60000).toISOString(), to: new Date(anchorMs + 60000).toISOString() });
ok('from/to 窗口过滤掉历史与未来账', Math.abs(inWindow.total - (baseNoArgs.total + 9.5)) < 1e-9, `${inWindow.total}`);
ok('from/to 窗口内不出现窗口外的 stage',
  inWindow.byStage.every((x) => !['legacy', 'future'].includes(x.stage)), JSON.stringify(inWindow.byStage));
const dayOld = costSummary({ from: '2000-01-01', to: '2000-01-01' });
ok('纯日期 to 覆盖当天（含 00:00:00 入账）',
  dayOld.total === 1.25 && dayOld.byStage.length === 1 && dayOld.byStage[0].stage === 'legacy', JSON.stringify(dayOld));
const futureOnly = costSummary({ from: '2099-01-01T00:00:00.000Z' });
ok('仅传 from 只算该时间之后的账',
  futureOnly.total === 2.5 && futureOnly.byStage.length === 1 && futureOnly.byStage[0].stage === 'future', JSON.stringify(futureOnly));
const oldOnly = costSummary({ to: '2000-12-31' });
ok('仅传 to 只算该时间之前的账', oldOnly.total === 1.25, JSON.stringify(oldOnly));
const t3Old = costSummary({ scriptId: 'SC-T3', from: '2000-01-01', to: '2000-12-31' });
ok('scriptId 与 from/to 可组合过滤',
  t3Old.total === 1.25 && t3Old.scope.scriptId === 'SC-T3' && t3Old.scope.to === '2000-12-31T23:59:59.999Z', JSON.stringify(t3Old));
let badTime = false;
try { costSummary({ from: '不是时间' }); } catch (error) { badTime = /时间过滤/.test(error.message); }
ok('非法时间过滤抛中文错误', badTime);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
