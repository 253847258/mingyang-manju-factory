// 占位闸门自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-ph-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }
const { migrate, run } = await import('../src/db.js');
const { qualityOfEpisode, qualityOfFilm, isFakeBackend } = await import('../src/placeholder-guard.js');
migrate();
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-PH','N-PH','占位','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-PH','SC-PH',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
for (let i = 1; i <= 2; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,?,3,'draft',?)", `SH-PH${i}`, 'SC-PH', 'EP-PH', i, now);
  run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES(?,?,?,?, 'keyframe','generic-http','done',?)", `RD-PHK${i}`, 'SC-PH', 'EP-PH', `SH-PH${i}`, now);
  run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES(?,?,?,?, 'video','generic-http','done',?)", `RD-PHV${i}`, 'SC-PH', 'EP-PH', `SH-PH${i}`, now);
}
ok('全真实 → 合格', qualityOfEpisode({ episodeId: 'EP-PH' }).ok === true, JSON.stringify(qualityOfEpisode({ episodeId: 'EP-PH' })));
run("UPDATE shot_renders SET backend='placeholder' WHERE id='RD-PHV2'");
const q = qualityOfEpisode({ episodeId: 'EP-PH' });
ok('一镜占位视频 → 不合格', q.ok === false && q.missing.some((m) => m.includes('占位视频')), JSON.stringify(q.missing));
run("UPDATE shot_renders SET backend='generic-http' WHERE id='RD-PHV2'");
run("INSERT INTO episode_films(id, script_id, episode_id, status, backend, file_path, duration, created_at) VALUES('FM-PH','SC-PH','EP-PH','done','placeholder','data/finish/x.mp4',120,?)", now);
ok('成片后端占位 → 不可交付', qualityOfFilm({ filmId: 'FM-PH' }).ok === false);
run("UPDATE episode_films SET backend='ffmpeg' WHERE id='FM-PH'");
ok('成片真实后端 + 镜头合格 → 可交付', qualityOfFilm({ filmId: 'FM-PH' }).ok === true, JSON.stringify(qualityOfFilm({ filmId: 'FM-PH' })));
ok('isFakeBackend 识别 placeholder/mock', isFakeBackend('Placeholder') && isFakeBackend('mock') && !isFakeBackend('ffmpeg'));
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
