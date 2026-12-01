// 尾帧闭环自测：next-keyframe 继承 / 不覆盖 / 跨场开关 / 末镜与缺图
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-tails-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, all, get } = await import('../src/db.js');
const { linkTailFrames, tailReadiness } = await import('../src/tail-frames.js');

migrate();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

console.log(`=== 尾帧闭环自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-T1','N-T','尾帧测试','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-T1','SC-T1',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
// 4 镜：1,2,3 同场(1)，4 换场(2)
for (let i = 1; i <= 4; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, scene_no, duration, status, created_at) VALUES(?,?,?,?,?,3,'draft',?)",
    `SH-T${i}`, 'SC-T1', 'EP-T1', i, i <= 3 ? 1 : 2, now);
}
const kf = (id, shot, file, picked = 0) => run(
  "INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, file_path, status, picked, created_at) VALUES(?,?,?,?,?,?, 'done', ?, ?)",
  id, 'SC-T1', 'EP-T1', shot, 'keyframe', file, picked, now,
);
kf('RD-T1', 'SH-T1', '/img/s1.png');
kf('RD-T2', 'SH-T2', '/img/s2.png');
kf('RD-T3', 'SH-T3', '/img/s3.png');
// SH-T4 没有关键帧 → 作为 SH-T3 的下一镜应记 missing
kf('RD-T3b', 'SH-T3', '/img/s3-new.png', 1); // 同镜两张：picked 优先

const before = tailReadiness({ scriptId: 'SC-T1', code: 'S01E001' });
ok('就绪度：4 镜 / 3 有首帧 / 0 尾帧', before.shots === 4 && before.withKeyframe === 3 && before.withTail === 0, JSON.stringify(before));

const r1 = linkTailFrames({ scriptId: 'SC-T1' });
ok('链接 2 条（SH-T1→s2、SH-T2→s3 的 picked 版）', r1.counts.linked === 2
  && r1.linked.find((x) => x.shotId === 'SH-T1')?.tailImage === '/img/s2.png'
  && r1.linked.find((x) => x.shotId === 'SH-T2')?.tailImage === '/img/s3-new.png', JSON.stringify(r1.linked));
ok('SH-T3 因下一镜缺关键帧记为 missing', r1.missing.some((m) => m.shotId === 'SH-T3' && m.why.includes('没有关键帧')), JSON.stringify(r1.missing));
ok('SH-T4 本镜缺关键帧也记为 missing', r1.missing.some((m) => m.shotId === 'SH-T4' && m.why.includes('本镜')), JSON.stringify(r1.missing.map((m) => m.shotId)));

// 给 SH-T4 补图后再跑：SH-T2、SH-T3 都应链接；SH-T4 是末镜
kf('RD-T4', 'SH-T4', '/img/s4.png');
const r2 = linkTailFrames({ scriptId: 'SC-T1' });
ok('补图后只新增 SH-T3 尾帧（前两条已在）', r2.counts.linked === 1 && r2.linked[0].shotId === 'SH-T3' && r2.linked[0].tailImage === '/img/s4.png', JSON.stringify(r2.linked));
ok('SH-T1 已有尾帧被跳过（默认不覆盖）', r2.skipped.some((s) => s.shotId === 'SH-T1'), JSON.stringify(r2.skipped));
ok('末镜 SH-T4 记为 missing（需要模型终点帧）', r2.missing.some((m) => m.shotId === 'SH-T4' && m.why.includes('末镜')), JSON.stringify(r2.missing));

const after = tailReadiness({ scriptId: 'SC-T1', code: 'S01E001' });
ok('就绪度：3 尾帧 / 1 缺', after.withTail === 3 && after.missingTail === 1, JSON.stringify(after));

const r3 = linkTailFrames({ scriptId: 'SC-T1', overwrite: true, sameSceneOnly: true });
ok('同场限制：SH-T3（下一镜换场）被跳过', r3.skipped.some((s) => s.shotId === 'SH-T3' && s.why.includes('跨场')), JSON.stringify(r3.skipped));
const tail3 = get("SELECT tail_image FROM shots WHERE id='SH-T3'");
ok('多张关键帧取 picked 最新', String(tail3.tail_image) === '/img/s4.png', String(tail3.tail_image));

// 幂等：再跑一次（不覆盖）应 0 新增
const r4 = linkTailFrames({ scriptId: 'SC-T1' });
ok('幂等：再跑 0 新增', r4.counts.linked === 0, JSON.stringify(r4.counts));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
