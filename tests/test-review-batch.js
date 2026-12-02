// 批量审核自测：范围筛选 / 只动 draft / 审计留痕 / 总览计数 / 审核报告
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-review-batch-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, all } = await import('../src/db.js');
const { batchReviewEpisodes, reviewOverviewAll, reviewReportMarkdown } = await import('../src/review-tools.js');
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

// ── 审核报告（Markdown）：总览计数 / 每集一行 / 底部审计条数 ──
const ovEnd = reviewOverviewAll('SC-B1');
const md = reviewReportMarkdown('SC-B1');
const rowLines = md.split('\n').filter((l) => /^\| S\d+E\d+ \|/.test(l));
ok('报告是 Markdown 表格且每集一行', md.startsWith('# 审核报告') && rowLines.length === ovEnd.total,
  JSON.stringify({ rows: rowLines.length, total: ovEnd.total }));
ok('报告含全部集号', ovEnd.episodes.every((ep) => md.includes(`| ${ep.code} |`)),
  JSON.stringify(ovEnd.episodes.map((e) => e.code)));
ok('报告含状态计数（approved=6）', ovEnd.counts.approved === 6 && md.includes(`状态计数：draft=${ovEnd.counts.draft || 0} · review=${ovEnd.counts.review || 0} · approved=6 · locked=${ovEnd.counts.locked || 0}`),
  JSON.stringify(ovEnd.counts));
ok('报告每行带状态/审核人/时间/镜头数', rowLines.every((l) => l.split('|').length === 8)
  && rowLines.some((l) => l.includes('| S01E004 |') && l.includes('| 自检 |') && /\| 1 \|$/.test(l)),
  JSON.stringify(rowLines[0]));
const auditN = all("SELECT COUNT(*) AS n FROM audit_log WHERE action='review:batch'")[0].n;
ok('报告底部审计条数与库一致', auditN === 9 && md.includes(`审计条数（review:batch）：${auditN}`), `db=${auditN}`);

// 路由层：GET /api/scripts/:id/review-report.md 必须以 text/markdown 返回同一份内容
const { createApp } = await import('../src/http.js');
const { registerReviewToolsRoutes } = await import('../src/routes/review-tools.js');
const { app } = createApp();
registerReviewToolsRoutes(app);
const reportRoute = app.routes.find((r) => r.method === 'GET' && r.pattern === '/api/scripts/:id/review-report.md');
const chunks = []; let head = null;
const res = { writeHead(code, headers) { head = { code, ...headers }; }, end(buf) { chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))); } };
if (reportRoute) await reportRoute.handler({ params: { id: 'SC-B1' }, res, json() { throw new Error('报告不应走 ctx.json'); } });
const served = Buffer.concat(chunks).toString('utf8');
ok('路由以 text/markdown 返回报告', !!reportRoute && head?.code === 200
  && head['content-type'] === 'text/markdown; charset=utf-8' && head['content-length'] === Buffer.byteLength(served),
  JSON.stringify(head));
const stripTime = (s) => s.replace(/^- 生成时间：.*$/m, '');
ok('路由返回内容与 reviewReportMarkdown 一致', stripTime(served) === stripTime(md) && served.includes('| S01E001 |'));

let threw = '';
try { reviewReportMarkdown('SC-NONE'); } catch (error) { threw = error.message; }
ok('无分集的剧本报错而不是返回空报告', threw.includes('没有分集'), threw);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
