// 批量审核自测：范围筛选 / 只动 draft / 审计留痕 / 总览计数
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-review-batch-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, all } = await import('../src/db.js');
const { batchReviewEpisodes, reviewOverviewAll } = await import('../src/review-tools.js');
const { ensureReviewSchema } = await import('../src/script-review.js');

migrate();
ensureReviewSchema();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

console.log(`=== 批量审核自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-B1','N-B','批量审核','manju',?,?)", now, now);
for (const [i, code] of ['S01E001', 'S01E002', 'S01E003', 'S01E004'].entries()) {
  run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES(?,?,1,?,?,?,'storyboard',?,?)",
    `EP-B${i + 1}`, 'SC-B1', i + 1, code, `第${i + 1}集`, now, now);
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,1,3,'draft',?)", `SH-B${i + 1}`, 'SC-B1', `EP-B${i + 1}`, now);
}
// 先手工把 S01E003 设为已通过，验证「只动 draft」不会覆盖它
run("UPDATE script_episodes SET review_status='approved', reviewer='老王' WHERE id='EP-B3'");

const o1 = batchReviewEpisodes('SC-B1', { reviewer: '自检', note: '批量通过' });
ok('默认只改 draft：3 改 1 跳过', o1.changed.length === 3 && o1.skipped.length === 1, JSON.stringify({ c: o1.changed.length, s: o1.skipped }));
ok('已通过的集不会被改写（reviewer 仍是老王）', o1.skipped[0].code === 'S01E003' && all("SELECT reviewer FROM script_episodes WHERE id='EP-B3'")[0].reviewer === '老王');
const ov = reviewOverviewAll('SC-B1');
ok('总览：4 集全部 approved', ov.total === 4 && ov.counts.approved === 4, JSON.stringify(ov.counts));
ok('审计留痕 3 条 review:batch', all("SELECT id FROM audit_log WHERE action='review:batch'").length === 3);

// 指定 codes + 未知 code
run("UPDATE script_episodes SET review_status='draft' WHERE id='EP-B2'");
const o2 = batchReviewEpisodes('SC-B1', { codes: ['S01E002', 'S01E999'], reviewer: '自检' });
ok('指定 codes 精确命中', o2.changed.length === 1 && o2.changed[0].code === 'S01E002', JSON.stringify(o2.changed));
ok('未知 code 单独列出', o2.unknownCodes.length === 1 && o2.unknownCodes[0] === 'S01E999', JSON.stringify(o2.unknownCodes));

// 退回 draft
const o3 = batchReviewEpisodes('SC-B1', { codes: ['S01E001'], status: 'draft', reviewer: '自检', onlyDraft: false });
ok('允许退回 draft', o3.changed.length === 1 && o3.changed[0].to === 'draft', JSON.stringify(o3.changed));

// 连带镜头
run("UPDATE script_episodes SET review_status='draft' WHERE id='EP-B4'");
const o4 = batchReviewEpisodes('SC-B1', { codes: ['S01E004'], reviewer: '自检', withShots: true });
ok('withShots 连带镜头通过', o4.changed.length === 1 && all("SELECT review_status FROM shots WHERE id='SH-B4'")[0].review_status === 'approved',
  JSON.stringify(all("SELECT review_status FROM shots WHERE id='SH-B4'")));

// 同集号重复（真实库里出现过）：必须按 id 全部改到
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-DUP1','SC-B1',2,1,'S01E001','撞号集A','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-DUP2','SC-B1',2,1,'S01E001','撞号集B','storyboard',?,?)", now, now);
batchReviewEpisodes('SC-B1', { codes: ['S01E001'], reviewer: '自检', onlyDraft: false });
const dup = all("SELECT id, review_status FROM script_episodes WHERE script_id='SC-B1' AND code='S01E001' ORDER BY id");
ok('同集号重复时按 id 全部通过', dup.length >= 2 && dup.every((r) => r.review_status === 'approved'), JSON.stringify(dup));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
