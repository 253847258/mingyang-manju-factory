// 交付包（明文层）：把一单的成片 + 报价单 + 交付清单打成一个 zip。
//
// 口径：
//   · 成片取 episode_films 里该集最新一条 status='done'，按集号命名（S01E001.mp4）
//   · 报价单用 order-quote 的口径（已花 + 预估 × 加价），落 Markdown
//   · 清单列出每集：镜头/成片文件/时长/体积，以及缺失项
//   · 打包调用系统 zip（macOS/Linux 自带；Windows 需装 zip 或用 PowerShell，本机不涉及）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { all, get } from './db.js';
import { getOrder } from './production-order.js';
import { quoteOrder, orderCodes } from './order-quote.js';
import { orderEpisodes } from './order-console.js';
import { qualityOfFilm } from './placeholder-guard.js';

const ROOT = process.env.FACTORY_ROOT || process.cwd();
const rel = (p) => (p ? p.replace(/^\/+/, '') : p);

function safe(s) {
  return String(s || '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60);
}

/** 组装交付包（不打包，返回待打包清单）。 */
export function planDelivery({ orderId, markup = 0, allowPlaceholder = false } = {}) {
  const order = getOrder(orderId);
  if (!order) throw new Error(`订单不存在：${orderId}`);
  const view = orderEpisodes(orderId);
  const codes = orderCodes(orderId);
  let quote = null;
  try { quote = quoteOrder({ scriptId: order.project_id, codes, markup }); } catch { quote = null; }

  const films = []; const excluded = [];
  for (const e of view.episodes) {
    if (!e.film || !e.film.file) continue;
    const quality = qualityOfFilm({ filmId: e.film.id });
    if (!quality.ok && !allowPlaceholder) {
      excluded.push({ code: e.code, filmId: e.film.id, reasons: quality.reasons });
      continue;
    }
    const src = path.join(ROOT, rel(e.film.file));
    films.push({ code: e.code, file: e.film.file, abs: src, exists: fs.existsSync(src), duration: e.film.duration, bytes: fs.existsSync(src) ? fs.statSync(src).size : 0, shots: e.shots, quality });
  }
  return { ok: true, order: { id: order.id, title: order.title, projectId: order.project_id }, quote, episodes: view.episodes, films, excluded };
}

/** 执行打包：生成 zip 并返回路径。 */
export function buildDelivery({ orderId, markup = 0, allowPlaceholder = false } = {}) {
  const plan = planDelivery({ orderId, markup, allowPlaceholder });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // 包内目录/文件名一律 ASCII：Windows 资源管理器解压不会因编码乱码（内容仍是中文）
  const dirName = `order-${safe(plan.order.id).replace(/[^A-Za-z0-9_-]/g, '')}-${stamp}`;
  const outDir = path.join(ROOT, 'data', 'deliveries');
  fs.mkdirSync(outDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(outDir, 'tmp-'));
  const pkgDir = path.join(workDir, dirName);
  fs.mkdirSync(path.join(pkgDir, 'films'), { recursive: true });

  const copied = [];
  for (const f of plan.films) {
    if (!f.exists) continue;
    const dest = path.join(pkgDir, 'films', `${safe(f.code)}.mp4`);
    fs.copyFileSync(f.abs, dest);
    copied.push({ code: f.code, dest: `films/${safe(f.code)}.mp4`, bytes: f.bytes });
  }

  // 报价单
  let quoteFile = null;
  if (plan.quote) {
    const q = plan.quote;
    const lines = [
      `# 报价单 · ${plan.order.title || plan.order.id}`,
      '', `- 订单：${plan.order.id}`, `- 剧本：${plan.order.projectId}`, `- 币种：${q.currency}`,
      `- 单价：出图 ${q.unitPrices.image}/张；视频 ${q.unitPrices.videoPerSecond}/秒（${q.unitPrices.shotSeconds}s/镜）`,
      `- 加价率：${Math.round((q.markup || 0) * 100)}%`, '',
      '| 集号 | 镜头 | 已花 | 预估 | 小计 |', '|---|---:|---:|---:|---:|',
      ...(q.episodes || []).map((e) => `| ${e.code} | ${e.shots} | ${e.spent.toFixed(2)} | ${e.estimated.toFixed(2)} | ${e.subtotal.toFixed(2)} |`),
      '', `**已花**：${q.spent.toFixed(2)} ${q.currency}`, `**预估**：${q.estimated.toFixed(2)} ${q.currency}`, `**合计**：${q.total.toFixed(2)} ${q.currency}`, '',
      '> 已花来自实际入账；预估按剩余镜头折算，最终以完成后的台账为准。',
    ];
    quoteFile = 'quote.md';
    fs.writeFileSync(path.join(pkgDir, quoteFile), lines.join('\n'), 'utf8');
  }

  // 交付清单
  const manifest = [
    `# 交付清单 · ${plan.order.title || plan.order.id}`, '',
    `- 订单：${plan.order.id}`, `- 剧本：${plan.order.projectId}`, `- 生成时间：${new Date().toISOString()}`,
    `- 成片：${copied.length} / ${plan.episodes.length} 集`, '',
    '| 集号 | 镜头 | 成片 | 时长(s) | 体积(MB) |', '|---|---:|---|---:|---:|',
    ...plan.episodes.map((e) => {
      const f = copied.find((x) => x.code === e.code);
      return `| ${e.code} | ${e.shots} | ${f ? '✓ ' + f.dest : (e.film ? '✗ 文件缺失' : '— 未合成')} | ${e.film?.duration ?? ''} | ${f ? (f.bytes / 1048576).toFixed(2) : ''} |`;
    }),
    '', '## 缺失项', '',
    ...(plan.episodes.filter((e) => !e.film).map((e) => `- ${e.code}：未合成（阶段 ${e.stage}）`).length
      ? plan.episodes.filter((e) => !e.film).map((e) => `- ${e.code}：未合成（阶段 ${e.stage}）`)
      : ['- 无']),
    '', '## 占位产物拦截', '',
    ...((plan.excluded || []).length
      ? plan.excluded.map((x) => `- ${x.code}（${x.filmId}）：${x.reasons.join('；')}`)
      : ['- 无']),
  ].join('\n');
  fs.writeFileSync(path.join(pkgDir, 'MANIFEST.md'), manifest, 'utf8');

  // 打包
  const zipName = `${dirName}.zip`;
  const zipPath = path.join(outDir, zipName);
  const r = spawnSync('zip', ['-rq', zipPath, dirName], { cwd: workDir });
  fs.rmSync(workDir, { recursive: true, force: true });
  if (r.status !== 0) throw new Error(`zip 打包失败：${String(r.stderr || '').slice(0, 200) || 'zip 未安装'}`);
  if (!fs.existsSync(zipPath)) throw new Error('zip 未生成');

  return {
    ok: true,
    orderId: plan.order.id,
    zip: rel(path.relative(ROOT, zipPath)),
    url: '/' + rel(path.relative(ROOT, zipPath)),
    bytes: fs.statSync(zipPath).size,
    films: copied.length,
    totalEpisodes: plan.episodes.length,
    includesQuote: Boolean(quoteFile),
    missing: plan.episodes.filter((e) => !e.film).map((e) => e.code),
    excluded: plan.excluded || [],
    generatedAt: new Date().toISOString(),
  };
}
