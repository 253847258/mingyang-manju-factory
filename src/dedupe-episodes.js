// 分集撞号（同集号多行）检测与清理方案（明文层）
//
// 现状背景：SC-0010 有两代分集规划重叠，160 行只有 100 个唯一集号。
// 口径：
//   · 资产 = 镜头 / 渲染 / 成片任一非空
//   · 保留优先级：有渲染+成片 > 有镜头 > 无资产；同档取 rowid 较大（较新）
//   · 默认 onlyEmpty=true：只删「无镜头、无渲染、无成片」的重复行；有镜头的一律保留待人工定
//   · 删除前必须先 exportPlan 落盘（JSON），可回滚（备份库 + 清单）
import { all, get, run } from './db.js';

function statsOf(episodeId) {
  const shots = get('SELECT COUNT(*) AS n FROM shots WHERE episode_id=?', episodeId)?.n || 0;
  const renders = get('SELECT COUNT(*) AS n FROM shot_renders WHERE episode_id=?', episodeId)?.n || 0;
  const films = get('SELECT COUNT(*) AS n FROM episode_films WHERE episode_id=?', episodeId)?.n || 0;
  return { shots, renders, films, assets: shots + renders + films };
}

/** 预览：列出所有撞号组与每行资产，给出保留/删除建议（只读）。 */
export function scanDuplicates({ scriptId }) {
  const rows = all('SELECT rowid AS rid, * FROM script_episodes WHERE script_id=? ORDER BY season, episode, rowid', scriptId);
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.season || 1}|${r.code}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const report = [];
  for (const [key, members] of groups) {
    if (members.length < 2) continue;
    const scored = members.map((m) => ({ ...m, ...statsOf(m.id) }));
    scored.sort((a, b) => (b.films - a.films) || (b.renders - a.renders) || (b.shots - a.shots) || (b.rid - a.rid));
    const keep = scored[0];
    const drop = scored.slice(1);
    report.push({
      key,
      season: keep.season || 1,
      code: keep.code,
      keep: { id: keep.id, title: keep.title, ...statsOf(keep.id) },
      drop: drop.map((d) => ({ id: d.id, title: d.title, ...statsOf(d.id), safe: d.assets === 0 })),
      needsDecision: drop.some((d) => d.assets > 0),
    });
  }
  const safeDrops = report.flatMap((g) => g.drop.filter((d) => d.assets === 0));
  return {
    ok: true, scriptId,
    totalRows: rows.length,
    uniqueCodes: new Set(rows.map((r) => `${r.season || 1}|${r.code}`)).size,
    duplicateGroups: report.length,
    safeDeleteCount: safeDrops.length,
    decisionGroups: report.filter((g) => g.needsDecision).map((g) => ({ code: g.code, keep: g.keep.id, drop: g.drop.map((d) => d.id) })),
    groups: report,
  };
}

/** 导出方案（JSON 文本），用于删除前留档。 */
export function exportPlan({ scriptId }) {
  const plan = scanDuplicates({ scriptId });
  return { generatedAt: new Date().toISOString(), ...plan };
}

/**
 * 执行清理。onlyEmpty=true（默认）只删无资产重复行。
 * 必须显式传 confirm:'DELETE'，否则拒绝执行（防误调）。
 */
export function applyPlan({ scriptId, onlyEmpty = true, confirm = '' }) {
  if (confirm !== 'DELETE') throw new Error('未确认：需要 confirm:"DELETE" 才会执行删除');
  const plan = scanDuplicates({ scriptId });
  const targets = plan.groups.flatMap((g) => g.drop.filter((d) => (onlyEmpty ? d.assets === 0 : true)).map((d) => ({ ...d, code: g.code })));
  const deleted = [];
  for (const t of targets) {
    // 双保险：执行前再查一次资产，非空则不删
    const now = statsOf(t.id);
    if (onlyEmpty && now.assets > 0) continue;
    run('DELETE FROM script_episodes WHERE id=?', t.id);
    deleted.push({ id: t.id, code: t.code });
  }
  return { ok: true, scriptId, deleted: deleted.length, items: deleted, remainingGroups: scanDuplicates({ scriptId }).duplicateGroups };
}

/** 方案 Markdown（给运营/审计看）。 */
export function planMarkdown({ scriptId }) {
  const p = exportPlan({ scriptId });
  const lines = [
    `# 分集撞号清理方案 · ${scriptId}`,
    '',
    `- 生成时间：${p.generatedAt}`,
    `- 总行数：${p.totalRows}｜唯一集号：${p.uniqueCodes}｜撞号组：${p.duplicateGroups}`,
    `- 可安全删除（无镜头/无渲染/无成片）：**${p.safeDeleteCount}** 行`,
    `- 需人工决定（有资产）：**${p.decisionGroups.length}** 组`,
    '',
    '| 集号 | 保留 | 保留资产 | 删除 | 删除资产 | 安全 |',
    '|---|---|---|---|---|---|',
  ];
  for (const g of p.groups) {
    for (const d of g.drop) {
      lines.push(`| ${g.code} | ${g.keep.id} ${g.keep.title || ''} | ${g.keep.shots}镜/${g.keep.renders}渲染/${g.keep.films}片 | ${d.id} ${d.title || ''} | ${d.shots}镜/${d.renders}渲染/${d.films}片 | ${d.safe ? '是' : '**否**'} |`);
    }
  }
  return lines.join('\n');
}
