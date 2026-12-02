// 撞号清理自测：识别分组 / 保留优先级 / 安全删除判定 / 显式确认 / 有资产不误删
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-dedupe-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, all, get } = await import('../src/db.js');
const { scanDuplicates, exportPlan, applyPlan, planMarkdown } = await import('../src/dedupe-episodes.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };

console.log(`=== 撞号清理自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-D1','N-D','撞号','manju',?,?)", now, now);
const ep = (id, code, title) => run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES(?,?,'1',1,?,?,'storyboard',?,?)".replace("'1'", '1'), id, 'SC-D1', code, title, now, now);

// 组1：一行有镜头+渲染+成片，一行全空 → 安全删空壳
ep('EP-A1', 'S01E001', '有资产版');
ep('EP-A2', 'S01E001', '空壳版');
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-A1','SC-D1','EP-A1',1,3,'draft',?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('RD-A1','SC-D1','EP-A1','SH-A1','keyframe','placeholder','done',?)", now);
// 组2：两行都有镜头（零渲染）→ 需人工决定，onlyEmpty 不删
ep('EP-B1', 'S01E002', '双份A');
ep('EP-B2', 'S01E002', '双份B');
for (const [sid, eid] of [['SH-B1', 'EP-B1'], ['SH-B2', 'EP-B2']]) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,1,3,'draft',?)", sid, 'SC-D1', eid, now);
}
// 唯一集号（不参与撞号）
ep('EP-C1', 'S01E003', '单份');

const s = scanDuplicates({ scriptId: 'SC-D1' });
ok('识别 2 组撞号（S01E001 / S01E002）', s.duplicateGroups === 2, JSON.stringify(s.groups.map((g) => g.code)));
ok('总行数 5 / 唯一集号 3', s.totalRows === 5 && s.uniqueCodes === 3, JSON.stringify({ t: s.totalRows, u: s.uniqueCodes }));
ok('可安全删除 1 行（空壳）', s.safeDeleteCount === 1, JSON.stringify(s.groups.map((g) => g.drop)));
ok('保留优先级：有渲染的 EP-A1 被保留', s.groups.find((g) => g.code === 'S01E001')?.keep.id === 'EP-A1');
ok('双份有镜头组标记为需人工决定', s.decisionGroups.length === 1 && s.decisionGroups[0].code === 'S01E002', JSON.stringify(s.decisionGroups));

const plan = exportPlan({ scriptId: 'SC-D1' });
ok('导出方案含 generatedAt 与 groups', Boolean(plan.generatedAt) && plan.groups.length === 2);
ok('Markdown 方案含表头与安全列', planMarkdown({ scriptId: 'SC-D1' }).includes('| 集号 | 保留 |') && planMarkdown({ scriptId: 'SC-D1' }).includes('**否**'));

let refused = false;
try { applyPlan({ scriptId: 'SC-D1' }); } catch { refused = true; }
ok('未带 confirm:"DELETE" 时拒绝执行', refused);

const r = applyPlan({ scriptId: 'SC-D1', confirm: 'DELETE' });
ok('默认只删空壳 1 行', r.deleted === 1 && r.items[0].id === 'EP-A2', JSON.stringify(r.items));
ok('有镜头的重复行未被删', Boolean(get("SELECT id FROM script_episodes WHERE id='EP-B2'")));
ok('清理后仍有 1 组撞号（需人工）', r.remainingGroups === 1);

const r2 = applyPlan({ scriptId: 'SC-D1', onlyEmpty: false, confirm: 'DELETE' });
ok('onlyEmpty:false 才清有资产重复（2 行→1 行）', r2.deleted >= 0 && all("SELECT id FROM script_episodes WHERE code='S01E002'").length === 1, JSON.stringify(r2.items));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
