// 排产运维自测：失败归因（归一化/去重）+ 重排计划（dryRun 不真发）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-render-ops-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run } = await import('../src/db.js');
const { failureDigest, retryFailures } = await import('../src/render-ops.js');
const { ensureReviewSchema } = await import('../src/script-review.js');

migrate();
ensureReviewSchema();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

console.log(`=== 排产运维自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-O1','N-O','排产','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-O1','SC-O1',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-O2','SC-O1',1,2,'S01E002','第二集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-O1','SC-O1','EP-O1',1,3,'draft',?)", now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-O2','SC-O1','EP-O1',2,3,'draft',?)", now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-O3','SC-O1','EP-O2',1,3,'draft',?)", now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-O3','SC-O1',1,3,'S01E003','第三集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-O4','SC-O1','EP-O3',1,3,'draft',?)", now);
// 审核通过前两集（重排闸门要求 approved）
run("UPDATE script_episodes SET review_status='approved' WHERE id IN ('EP-O1','EP-O2')");

const err = (id, ep, shot, kind, backend, error) => run(
  "INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, error, created_at) VALUES(?,?,?,?,?,?, 'error', ?, ?)",
  id, 'SC-O1', ep, shot, kind, backend, error, now,
);
err('RD-O1', 'EP-O1', 'SH-O1', 'keyframe', 'generic-http', 'HTTP 500: upstream timeout after 12345 ms (req 9f3a2b1c)');
err('RD-O2', 'EP-O1', 'SH-O1', 'keyframe', 'generic-http', 'HTTP 500: upstream timeout after 9999 ms (req 12ab34cd)');
err('RD-O3', 'EP-O1', 'SH-O2', 'keyframe', 'placeholder', 'ENOENT: missing font /fonts/Arial-1.ttf');
err('RD-O4', 'EP-O2', 'SH-O3', 'video', 'generic-http', 'quota exceeded: 429');
err('RD-O5', 'EP-O3', 'SH-O4', 'keyframe', 'generic-http', 'HTTP 502 bad gateway');
// 幽灵失败：镜头已被删掉，只剩渲染记录 → 不应进待办
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, error, created_at) VALUES('RD-GHOST','SC-O1','EP-O1','SH-DELETED','keyframe','generic-http','error','fetch failed',?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('RD-OK','SC-O1','EP-O1','SH-O1','keyframe','placeholder','done',?)", now);

const d = failureDigest({ scriptId: 'SC-O1' });
ok('未解决失败 3 / 去重镜头 3（失败后已补成功的 SH-O1 被排除）', d.total === 3 && d.uniqueShots === 3, JSON.stringify({ t: d.total, u: d.uniqueShots }));
ok('幽灵失败不计入待办，单独计数', d.orphaned === 1, JSON.stringify({ orphaned: d.orphaned }));
ok('按类型：keyframe 2 / video 1', d.byKind.find((x) => x.key === 'keyframe')?.count === 2 && d.byKind.find((x) => x.key === 'video')?.count === 1, JSON.stringify(d.byKind));
ok('错误文本归一化（数字/id 变 <n>/<id>）', d.byError.some((x) => x.key === 'quota exceeded: <n>') && d.byError.every((x) => !/\d{3,}/.test(x.key)), JSON.stringify(d.byError));
ok('按集：三集各 1 条', ['S01E001', 'S01E002', 'S01E003'].every((c) => d.byEpisode.find((x) => x.key === c)?.count === 1), JSON.stringify(d.byEpisode));

const plan = await retryFailures({ scriptId: 'SC-O1', kind: 'keyframe', dryRun: true });
ok('关键帧重排计划：1 集（S01E002 只有视频失败，S01E003 未过审被拦）', plan.planned === 1 && plan.jobs[0].code === 'S01E001', JSON.stringify(plan.jobs?.map((j) => j.code)));
ok('未过审的集进入 blocked 且写明原因', plan.blocked.length === 1 && plan.blocked[0].code === 'S01E003' && plan.blocked[0].reason.includes('未通过审核'), JSON.stringify(plan.blocked));
const forced = await retryFailures({ scriptId: 'SC-O1', kind: 'keyframe', dryRun: true, force: true });
ok('force=true 时不被闸门拦', forced.planned === 2, JSON.stringify(forced.jobs?.map((j) => j.code)));
ok('S01E001 只提交未解决的 1 个镜头（不含已补成功的）', plan.jobs.find((j) => j.code === 'S01E001')?.shotIds.length === 1, JSON.stringify(plan.jobs));

const planVideo = await retryFailures({ scriptId: 'SC-O1', kind: 'video', dryRun: true });
ok('视频重排走 /api/render/videos', planVideo.jobs[0]?.endpoint === '/api/render/videos', JSON.stringify(planVideo.jobs));
ok('不支持的 kind 会报错', await retryFailures({ scriptId: 'SC-O1', kind: 'audio' }).then(() => false).catch(() => true));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
