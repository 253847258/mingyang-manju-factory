// 批量审核工具（明文层）：把「180 集全 draft」这类运营欠账一次补齐，并留审计。
//
// 与单集审核共用同一套状态机（script-review.js#setEpisodeReview），不另造状态。
// 只做三件事：范围筛选（codes / 只要 draft）、逐集流转、写 audit_log。
import { all, run } from './db.js';
const nowISO = () => new Date().toISOString();
import { ensureReviewSchema } from './script-review.js';

// 与 script-review 同一套状态值（这里按 id 更新，避免同集号重复时错改第一条）
const REVIEW_STATUSES = ['draft', 'review', 'approved', 'locked'];
function normalizeStatus(status, fallback = 'draft') {
  const s = String(status || '').trim().toLowerCase();
  if (REVIEW_STATUSES.includes(s)) return s;
  if (s === 'pending' || s === 'reviewing') return 'review';
  if (s === 'ok' || s === 'pass' || s === 'passed') return 'approved';
  if (s === 'reject' || s === 'rejected') return 'draft';
  return fallback;
}
const clipNote = (note) => String(note ?? '').trim().slice(0, 500);

let auditReady = false;
function ensureAuditTable() {
  if (auditReady) return;
  try {
    run('CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, detail TEXT, at TEXT)');
  } catch { /* 旧库可能已有不同结构，下面写入会再兜底 */ }
  auditReady = true;
}

function audit(actor, action, entityId, detail) {
  try {
    ensureAuditTable();
    run('INSERT INTO audit_log(id,actor,action,entity,entity_id,detail,at) VALUES(?,?,?,?,?,?,?)',
      `AU-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      String(actor || '未署名').slice(0, 40), action, 'episode', entityId, JSON.stringify(detail || {}), nowISO());
  } catch { /* 审计失败不阻断业务 */ }
}

function episodeRows(scriptId, codes) {
  const rows = all('SELECT id, code, review_status FROM script_episodes WHERE script_id=? ORDER BY season, episode', scriptId);
  if (Array.isArray(codes) && codes.length) {
    const want = new Set(codes.map((c) => String(c).trim()).filter(Boolean));
    return { all: rows, picked: rows.filter((r) => want.has(r.code)), unknown: [...want].filter((c) => !rows.some((r) => r.code === c)) };
  }
  return { all: rows, picked: rows, unknown: [] };
}

/** 批量设集状态。onlyDraft=true（默认）只动 draft，避免把已通过/已锁定的集改回去。 */
export function batchReviewEpisodes(scriptId, {
  codes = [], status = 'approved', reviewer = '', note = '', onlyDraft = true, withShots = false,
} = {}) {
  ensureReviewSchema();
  const { all: rows, picked, unknown } = episodeRows(scriptId, codes);
  if (!rows.length) throw new Error(`剧本 ${scriptId} 下没有分集`);
  const changed = []; const skipped = [];
  for (const ep of picked) {
    const current = ep.review_status || 'draft';
    if (onlyDraft && current !== 'draft') { skipped.push({ code: ep.code, reason: `当前 ${current}` }); continue; }
    try {
      const next = normalizeStatus(status, current);
      run('UPDATE script_episodes SET review_status=?, reviewer=?, reviewed_at=?, review_note=?, updated_at=? WHERE id=?',
        next, String(reviewer || '').slice(0, 60), nowISO(), clipNote(note), nowISO(), ep.id);
      audit(reviewer, 'review:batch', ep.id, { scriptId, code: ep.code, from: current, to: next });
      if (withShots) {
        try {
          run("UPDATE shots SET review_status=?, reviewer=?, reviewed_at=?, review_note=? WHERE episode_id=? AND COALESCE(locked,0)=0 AND (?=0 OR review_status IS NULL OR review_status='draft')",
            next, String(reviewer || '').slice(0, 60), nowISO(), clipNote(note), ep.id, onlyDraft ? 1 : 0);
        } catch { /* 镜头批量失败不阻断集级 */ }
      }
      changed.push({ code: ep.code, from: current, to: next });
    } catch (error) {
      skipped.push({ code: ep.code, reason: error.message || String(error) });
    }
  }
  return {
    ok: true, scriptId, status, reviewer: String(reviewer || ''),
    total: rows.length, picked: picked.length,
    changed, skipped, unknownCodes: unknown,
    remaining: rows.filter((r) => (r.review_status || 'draft') === 'draft').length - changed.filter((c) => c.to !== 'draft').length,
  };
}

/** 审核进度总览：按状态计数 + 每集一行（给运营看板用）。 */
export function reviewOverviewAll(scriptId) {
  const rows = all(`SELECT e.id, e.code, e.title, e.review_status, e.reviewer, e.reviewed_at,
                           (SELECT COUNT(*) FROM shots s WHERE s.episode_id=e.id) AS shots
                    FROM script_episodes e WHERE e.script_id=? ORDER BY e.season, e.episode`, scriptId);
  const counts = {};
  for (const r of rows) counts[r.review_status || 'draft'] = (counts[r.review_status || 'draft'] || 0) + 1;
  return { ok: true, scriptId, total: rows.length, counts, episodes: rows };
}

/** 本剧本下 review:batch 审计条数（按集 id 归属，避免同集号重复时串账）。 */
function countBatchAudits(scriptId) {
  try {
    ensureAuditTable();
    const row = all(`SELECT COUNT(*) AS n FROM audit_log
                     WHERE action='review:batch'
                       AND entity_id IN (SELECT id FROM script_episodes WHERE script_id=?)`, scriptId)[0];
    return Number(row?.n) || 0;
  } catch { return 0; }
}

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

/**
 * 审核报告（Markdown）：总览状态计数 + 每集一行（集号/标题/状态/审核人/时间/镜头数）+ 底部审计条数。
 * 返回字符串，路由层直接以 text/markdown 下发；只读，不写库。
 */
export function reviewReportMarkdown(scriptId) {
  ensureReviewSchema();
  const ov = reviewOverviewAll(scriptId);
  if (!ov.total) throw new Error(`剧本 ${scriptId} 下没有分集`);
  let scriptTitle = '';
  try {
    const row = all('SELECT title FROM scripts WHERE id=?', scriptId)[0];
    scriptTitle = String(row?.title || '');
  } catch { /* 旧库没有 scripts 表时留空 */ }
  const auditCount = countBatchAudits(scriptId);
  const countsLine = REVIEW_STATUSES.map((s) => `${s}=${ov.counts[s] || 0}`).join(' · ');
  const lines = [
    `# 审核报告 · ${scriptTitle || scriptId}`,
    '',
    `- 剧本：${scriptId}${scriptTitle ? `（${scriptTitle}）` : ''}`,
    `- 集数：${ov.total}`,
    `- 状态计数：${countsLine}`,
    `- 生成时间：${nowISO()}`,
    '',
    '| 集号 | 标题 | 状态 | 审核人 | 审核时间 | 镜头数 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const ep of ov.episodes) {
    lines.push(`| ${cell(ep.code)} | ${cell(ep.title)} | ${cell(ep.review_status || 'draft')} | ${cell(ep.reviewer)} | ${cell(ep.reviewed_at)} | ${Number(ep.shots) || 0} |`);
  }
  lines.push('', `- 审计条数（review:batch）：${auditCount}`, '');
  return lines.join('\n');
}
