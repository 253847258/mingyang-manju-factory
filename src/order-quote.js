// 订单报价（明文层）：把「这一单要花多少钱」算清楚。
//
// 口径：
//   已花 = cost_ledger 里这些集的真实入账（sync 之后才有）
//   预估 = 还没出关键帧的镜头 × 出图单价 + 还没出视频的镜头 × 镜头时长 × 视频每秒单价
//   报价 = (已花 + 预估) × (1 + 加价率)
// 价格默认取 config.billing，可在请求里覆盖（unit），便于给客户单独报价。
import { all, get, run } from './db.js';
import { loadConfig } from './config.js';
import { ensureCostSchema } from './cost-ledger.js';
import { ensureOrderSchema } from './production-order.js';

function unitOf(override = {}) {
  let b = {};
  try { b = (loadConfig() || {}).billing || {}; } catch { b = {}; }
  const pick = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    image: pick(override.image, pick(b.image?.perCall, 0.08)),
    videoPerSecond: pick(override.videoPerSecond, pick(b.video?.perSecond, 0.25)),
    shotSeconds: pick(override.shotSeconds, 3),
    currency: override.currency || b.currency || 'CNY',
  };
}

const round = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** 季号过滤：接受 [1,2] / ['1','2'] / '1,2'，空 = 不限季。 */
function normalizeSeasons(seasons) {
  const raw = Array.isArray(seasons)
    ? seasons
    : (seasons === undefined || seasons === null || seasons === '' ? [] : String(seasons).split(','));
  const out = [];
  for (const item of raw) {
    const n = Number(String(item).trim());
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

function episodesOf(scriptId, codes, seasons = []) {
  if (!scriptId) return [];
  let rows;
  if (Array.isArray(codes) && codes.length) {
    rows = [];
    for (const code of codes) {
      const ep = get('SELECT * FROM script_episodes WHERE script_id=? AND code=?', scriptId, code);
      if (ep) rows.push(ep);
    }
  } else {
    rows = all('SELECT * FROM script_episodes WHERE script_id=? ORDER BY season, episode', scriptId);
  }
  if (seasons.length) rows = rows.filter((ep) => seasons.includes(Number(ep.season)));
  return rows;
}

/** 计算报价（不落库）。codes 为空 = 整个剧本；seasons 为空 = 不限季。 */
export function quoteOrder({ scriptId, codes = [], seasons = [], unit = {}, markup = 0, includeVideo = true } = {}) {
  ensureCostSchema();
  const price = unitOf(unit);
  const seasonFilter = normalizeSeasons(seasons);
  const eps = episodesOf(scriptId, codes, seasonFilter);
  if (!eps.length) {
    const scope = seasonFilter.length ? `（seasons=${seasonFilter.join(',')}）` : '';
    throw new Error(`剧本 ${scriptId || '(空)'} 下没有可报价的集${scope}`);
  }
  const perEpisode = [];
  let spentAll = 0; let estimateAll = 0;

  for (const ep of eps) {
    const shots = all('SELECT id, idx FROM shots WHERE episode_id=?', ep.id);
    const shotIds = new Set(shots.map((s) => s.id));
    const renders = all("SELECT id, shot_id, kind, status FROM shot_renders WHERE episode_id=? AND status='done'", ep.id);
    const keyframeShots = new Set(renders.filter((r) => String(r.kind) !== 'video').map((r) => r.shot_id));
    const videoShots = new Set(renders.filter((r) => String(r.kind) === 'video').map((r) => r.shot_id));

    const spentRows = all('SELECT amount FROM cost_ledger WHERE episode_id=?', ep.id);
    const spent = spentRows.reduce((n, r) => n + (Number(r.amount) || 0), 0);

    const shotsLeftImage = Math.max(0, shotIds.size - [...keyframeShots].filter((id) => shotIds.has(id)).length);
    const shotsLeftVideo = includeVideo
      ? Math.max(0, shotIds.size - [...videoShots].filter((id) => shotIds.has(id)).length)
      : 0;
    const estimated = shotsLeftImage * price.image + shotsLeftVideo * price.shotSeconds * price.videoPerSecond;

    spentAll += spent; estimateAll += estimated;
    perEpisode.push({
      season: Number(ep.season) || 0, episode: Number(ep.episode) || 0,
      code: ep.code, title: ep.title || '', episodeId: ep.id,
      shots: shotIds.size, keyframeShots: keyframeShots.size, videoShots: videoShots.size,
      spent: round(spent), estimated: round(estimated), subtotal: round(spent + estimated),
    });
  }

  const subtotal = spentAll + estimateAll;
  const total = subtotal * (1 + Number(markup || 0));
  return {
    ok: true,
    scriptId,
    seasons: seasonFilter,
    currency: price.currency,
    unitPrices: { image: price.image, videoPerSecond: price.videoPerSecond, shotSeconds: price.shotSeconds },
    markup: Number(markup) || 0,
    episodes: perEpisode,
    spent: round(spentAll),
    estimated: round(estimateAll),
    subtotal: round(subtotal),
    total: round(total),
    generatedAt: new Date().toISOString(),
  };
}

/** 金额一律两位小数（含 0 与非法值兜底）。 */
const money = (n) => {
  const value = Number(n);
  return (Number.isFinite(value) ? round(value) : 0).toFixed(2);
};

/** CSV 单元格：含逗号/引号/换行才加引号，内部引号翻倍。 */
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 报价单 CSV：表头 + 每集一行 + 合计行；金额两位小数，币种单独一列。 */
export function quoteCsv(quote) {
  if (!quote || !Array.isArray(quote.episodes) || !quote.episodes.length) {
    throw new Error('quoteCsv 需要一份含 episodes 的报价');
  }
  const currency = quote.currency || 'CNY';
  const rows = [['季', '集', '集号', '标题', '镜头数', '关键帧数', '视频数', '已花', '预估', '小计', '币种']];
  for (const ep of quote.episodes) {
    rows.push([
      ep.season ?? '', ep.episode ?? '', ep.code, ep.title,
      ep.shots, ep.keyframeShots, ep.videoShots,
      money(ep.spent), money(ep.estimated), money(ep.subtotal), currency,
    ]);
  }
  rows.push(['合计', '', '', '', '', '', '', money(quote.spent), money(quote.estimated), money(quote.total), currency]);
  return rows.map((row) => row.map(csvCell).join(',')).join('\n');
}

/** 把报价写进订单（quote_total / quote_json / cost_spent 三列，按需 ALTER）。 */
export function persistQuote(orderId, quote) {
  ensureOrderSchema();
  const cols = new Set(all("SELECT name FROM pragma_table_info('production_orders')").map((r) => r.name));
  if (!cols.has('quote_total')) run('ALTER TABLE production_orders ADD COLUMN quote_total REAL');
  if (!cols.has('quote_json')) run('ALTER TABLE production_orders ADD COLUMN quote_json TEXT');
  if (!cols.has('cost_spent')) run('ALTER TABLE production_orders ADD COLUMN cost_spent REAL');
  run('UPDATE production_orders SET quote_total=?, quote_json=?, cost_spent=?, updated_at=? WHERE id=?',
    quote.total, JSON.stringify(quote), quote.spent, new Date().toISOString(), orderId);
  return get('SELECT * FROM production_orders WHERE id=?', orderId);
}

/** 订单关联的集号（用来算报价范围）。 */
export function orderCodes(orderId) {
  return all('SELECT code FROM production_order_episodes WHERE order_id=? ORDER BY code', orderId).map((r) => r.code);
}
