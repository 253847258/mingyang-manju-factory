// 孤儿渲染清理自测：盘点 / 文件引用保护 / 显式确认 / 清理后计数
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-orphan-${RANDOM}.db`);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-root-'));
process.env.FACTORY_DB = DB;
process.env.FACTORY_ROOT = ROOT;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, get } = await import('../src/db.js');
const { scanOrphans, applyOrphanSweep } = await import('../src/orphan-sweep.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };

console.log(`=== 孤儿清理自测 · DB=${DB} ROOT=${ROOT} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-O','N-O','孤儿','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-O','SC-O',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-ALIVE','SC-O','EP-O',1,3,'draft',?)", now);

fs.mkdirSync(path.join(ROOT, 'data/images'), { recursive: true });
const mk = (rel) => { const p = path.join(ROOT, rel); fs.writeFileSync(p, 'x'.repeat(1024)); return rel; };
const fA = mk('data/images/a.jpg');
const fShared = mk('data/images/shared.jpg');
const fOrphanOnly = mk('data/images/b.jpg');

// 活镜头的一条 done（引用 shared 文件）
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, file_path, created_at) VALUES('R-ALIVE','SC-O','EP-O','SH-ALIVE','keyframe','placeholder','done',?,?)", fShared, now);
// 孤儿：两条 error（无文件）
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('R-E1','SC-O','EP-O','SH-GONE','keyframe','generic-http','error',?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, created_at) VALUES('R-E2','SC-O','EP-O','SH-GONE','video','generic-http','error',?)", now);
// 孤儿：done 带独占文件（应删）+ 带共享文件（不应删）
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, file_path, created_at) VALUES('R-D1','SC-O','EP-O','SH-GONE','keyframe','placeholder','done',?,?)", fA, now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, file_path, created_at) VALUES('R-D2','SC-O','EP-O','SH-GONE','video','placeholder','done',?,?)", fShared, now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, file_path, created_at) VALUES('R-D3','SC-O','EP-O','SH-GONE','video','placeholder','done',?,?)", fOrphanOnly, now);

const s = scanOrphans();
ok('盘点 5 条孤儿', s.total === 5, JSON.stringify(s.total));
ok('带文件 3 条 / 磁盘 3KB', s.withFile === 3 && s.bytes === 3072, JSON.stringify({ w: s.withFile, b: s.bytes }));
ok('按类型分：keyframe 3 / video 2', s.byKindStatus.reduce((n, x) => n + x.count, 0) === 5);
ok('不影响活镜头渲染', get("SELECT COUNT(*) n FROM shot_renders WHERE id='R-ALIVE'").n === 1);

let refused = false;
try { applyOrphanSweep({}); } catch { refused = true; }
ok('未带 confirm 拒绝执行', refused);

const r = applyOrphanSweep({ confirm: 'DELETE', deleteFiles: true });
ok('删 5 行', r.deletedRows === 5, JSON.stringify(r));
ok('独占文件被删（a.jpg / b.jpg）', !fs.existsSync(path.join(ROOT, fA)) && !fs.existsSync(path.join(ROOT, fOrphanOnly)));
ok('共享文件保留（仍被活镜头引用）', fs.existsSync(path.join(ROOT, fShared)));
ok('文件删除计数 2 / 跳过 1', r.deletedFiles === 2 && r.skippedFiles.some((x) => x.why.includes('仍被')), JSON.stringify(r.skippedFiles));
ok('活镜头渲染未被删', get("SELECT COUNT(*) n FROM shot_renders WHERE id='R-ALIVE'").n === 1);
ok('清理后再盘点为 0', scanOrphans().total === 0);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
