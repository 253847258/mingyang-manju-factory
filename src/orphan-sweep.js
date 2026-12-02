// 孤儿渲染清理（明文层）
//
// 孤儿 = shot_renders 里 shot_id 已不存在于 shots 的记录（镜头被删/整集重生成后的残留）。
// 它们不计入待办（render-ops 已过滤），但会占用统计口径与磁盘。
//
// 口径：
//   · 默认只统计，不删；执行必须 confirm:'DELETE'
//   · 默认只删行；deleteFiles=true 时再删「删完后不再被任何行引用」的文件
//   · 文件路径相对项目根（data/...），绝对路径也支持；不存在则跳过
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run } from './db.js';

const ROOT = process.env.FACTORY_ROOT || process.cwd();
const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

function fileRefs(filePath) {
  return get('SELECT COUNT(*) AS n FROM shot_renders WHERE file_path=?', filePath)?.n || 0;
}

/** 盘点孤儿渲染（只读）。 */
export function scanOrphans({ limit = 20 } = {}) {
  const rows = all(`SELECT r.id, r.script_id, r.episode_id, r.shot_id, r.kind, r.status, r.backend, r.file_path, r.created_at
                    FROM shot_renders r
                    WHERE NOT EXISTS (SELECT 1 FROM shots s WHERE s.id=r.shot_id)`);
  const byKindStatus = {};
  let bytes = 0; let withFile = 0; let missingFile = 0;
  const samples = [];
  for (const r of rows) {
    const k = `${r.kind}/${r.status}`;
    byKindStatus[k] = (byKindStatus[k] || 0) + 1;
    if (r.file_path) {
      withFile += 1;
      const p = abs(r.file_path);
      if (fs.existsSync(p)) bytes += fs.statSync(p).size; else missingFile += 1;
    }
    if (samples.length < limit) samples.push({ id: r.id, kind: r.kind, status: r.status, scriptId: r.script_id, shotId: r.shot_id, file: r.file_path || null });
  }
  const episodes = new Set(rows.map((r) => r.episode_id).filter(Boolean));
  const scripts = new Set(rows.map((r) => r.script_id).filter(Boolean));
  return {
    ok: true, total: rows.length,
    withFile, missingFile,
    bytes, mb: Math.round((bytes / 1048576) * 10) / 10,
    byKindStatus: Object.entries(byKindStatus).sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count })),
    episodes: episodes.size, scripts: scripts.size,
    samples,
  };
}

/** 执行清理：默认删行 + 删可回收文件（文件删前确认无其他行引用）。 */
export function applyOrphanSweep({ confirm = '', deleteFiles = true } = {}) {
  if (confirm !== 'DELETE') throw new Error('未确认：需要 confirm:"DELETE" 才会执行清理');
  const rows = all(`SELECT r.id, r.file_path FROM shot_renders r
                    WHERE NOT EXISTS (SELECT 1 FROM shots s WHERE s.id=r.shot_id)`);
  const freed = [];
  const deletedFiles = [];
  for (const r of rows) {
    run('DELETE FROM shot_renders WHERE id=?', r.id);
    if (deleteFiles && r.file_path) {
      const still = fileRefs(r.file_path);
      if (still === 0) {
        const p = abs(r.file_path);
        try {
          if (fs.existsSync(p)) {
            const size = fs.statSync(p).size;
            fs.unlinkSync(p);
            deletedFiles.push({ file: r.file_path, bytes: size });
          } else freed.push({ file: r.file_path, why: '文件不存在' });
        } catch (error) {
          freed.push({ file: r.file_path, why: error.message || String(error) });
        }
      } else {
        freed.push({ file: r.file_path, why: `仍被 ${still} 行引用` });
      }
    }
  }
  return {
    ok: true,
    deletedRows: rows.length,
    deletedFiles: deletedFiles.length,
    freedMB: Math.round((deletedFiles.reduce((n, f) => n + f.bytes, 0) / 1048576) * 10) / 10,
    skippedFiles: freed.slice(0, 20),
  };
}
