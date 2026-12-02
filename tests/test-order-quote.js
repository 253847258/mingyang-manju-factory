// 订单报价自测：已花 + 预估 → 报价；订单写回三列；按季过滤；CSV 导出。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-order-quote-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, get } = await import('../src/db.js');
const { quoteOrder, quoteCsv, persistQuote, orderCodes } = await import('../src/order-quote.js');
const { createOrder, upsertEpisode } = await import('../src/production-order.js');
const { syncCosts } = await import('../src/cost-sync.js');

migrate();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

// 最小 CSV 解析器（支持引号、逗号、双写引号），用来验证导出的确实是合法 CSV。
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  row.push(cell); rows.push(row);
  return rows;
}

console.log(`=== 订单报价自测 · DB=${DB} ===`);
const now = new Date().toISOString();
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-Q1','N-Q','报价测试','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-Q1','SC-Q1',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-Q2','SC-Q1',1,2,'S01E002','第二集','storyboard',?,?)", now, now);
for (let i = 1; i <= 4; i++) {
  run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES(?,?,?,?,3,'draft',?)",
    `SH-Q${i}`, 'SC-Q1', i <= 2 ? 'EP-Q1' : 'EP-Q2', i, now);
}
// 第一集：2 镜全部出了关键帧（其中一张真出图有成本），且出过 1 条视频
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q1','SC-Q1','EP-Q1','SH-Q1','keyframe','generic-http','done',NULL,?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q2','SC-Q1','EP-Q1','SH-Q2','keyframe','placeholder','done',NULL,?)", now);
run("INSERT INTO shot_renders(id, script_id, episode_id, shot_id, kind, backend, status, duration, created_at) VALUES('RD-Q3','SC-Q1','EP-Q1','SH-Q1','video','generic-http','done',3,?)", now);
const sync = syncCosts();
ok('成本对账先跑通（1 真图 + 1 占位图 + 1 视频）', sync.renders.added === 3, JSON.stringify(sync.renders));

const q = quoteOrder({ scriptId: 'SC-Q1' });
ok('两集都进入报价', q.episodes.length === 2, JSON.stringify(q.episodes.map((e) => e.code)));
const ep1 = q.episodes.find((e) => e.code === 'S01E001');
const ep2 = q.episodes.find((e) => e.code === 'S01E002');
ok('第一集：2 镜、关键帧 2 张、视频 1 条', ep1.shots === 2 && ep1.keyframeShots === 2 && ep1.videoShots === 1, JSON.stringify(ep1));
ok('第一集已花 = 真图 0.08 + 视频 3s×0.25 = 0.83', Math.abs(ep1.spent - 0.83) < 1e-6, `${ep1.spent}`);
ok('第一集预估 = 剩 1 条视频 × 3s × 0.25 = 0.75', Math.abs(ep1.estimated - 0.75) < 1e-6, `${ep1.estimated}`);
ok('第二集预估 = 2 镜出图 + 2 镜视频 = 0.16 + 1.5 = 1.66', Math.abs(ep2.estimated - 1.66) < 1e-6, `${ep2.estimated}`);
ok('报价合计 = 已花 + 预估', Math.abs(q.total - (q.spent + q.estimated)) < 1e-6, `${q.total}`);
const qm = quoteOrder({ scriptId: 'SC-Q1', markup: 0.5 });
ok('加价 50% 生效', Math.abs(qm.total - q.total * 1.5) < 1e-4, `${qm.total} vs ${q.total}`);
ok('可选关闭视频预估', Math.abs(quoteOrder({ scriptId: 'SC-Q1', codes: ['S01E002'], includeVideo: false }).episodes[0].estimated - 0.16) < 1e-6);

const order = createOrder({ projectId: 'SC-Q1', title: '报价订单', budgetLimit: 100 });
upsertEpisode({ orderId: order.id, code: 'S01E001', status: 'running', shotTotal: 2, shotDone: 2 });
upsertEpisode({ orderId: order.id, code: 'S01E002', status: 'pending', shotTotal: 2, shotDone: 0 });
ok('订单集号读取', orderCodes(order.id).join(',') === 'S01E001,S01E002', orderCodes(order.id).join(','));
const saved = persistQuote(order.id, q);
ok('报价写回订单（quote_total/cost_spent）', Number(saved.quote_total) === q.total && Number(saved.cost_spent) === q.spent,
  JSON.stringify({ q: saved.quote_total, c: saved.cost_spent }));
const row = get('SELECT quote_json FROM production_orders WHERE id=?', order.id);
ok('quote_json 明细可追溯', JSON.parse(row.quote_json).episodes.length === 2);

// ---------- 按季过滤 ----------
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-Q3','SC-Q1',2,1,'S02E001','第二季,首集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, status, created_at) VALUES('SH-Q5','SC-Q1','EP-Q3',1,3,'draft',?)", now);

const s1 = quoteOrder({ scriptId: 'SC-Q1', seasons: [1] });
ok('seasons:[1] 只含第一季两集',
  s1.episodes.length === 2 && s1.episodes.every((e) => e.season === 1) && s1.episodes.map((e) => e.code).join(',') === 'S01E001,S01E002',
  JSON.stringify(s1.episodes.map((e) => `${e.code}@S${e.season}`)));
ok('按季过滤不改变金额（第一季合计 = 全量报价）', Math.abs(s1.total - q.total) < 1e-9, `${s1.total} vs ${q.total}`);
const s2 = quoteOrder({ scriptId: 'SC-Q1', seasons: [2] });
ok('seasons:[2] 只含第二季一集', s2.episodes.length === 1 && s2.episodes[0].code === 'S02E001' && s2.episodes[0].season === 2,
  JSON.stringify(s2.episodes.map((e) => `${e.code}@S${e.season}`)));
ok('按季过滤后只算该季（第二季 1 镜 = 0.08 + 0.75 = 0.83）',
  Math.abs(s2.spent) < 1e-9 && Math.abs(s2.total - 0.83) < 1e-6, JSON.stringify({ spent: s2.spent, total: s2.total }));
ok('季号可传字符串并去重（["1","2","1"] → 3 集）', quoteOrder({ scriptId: 'SC-Q1', seasons: ['1', '2', '1'] }).episodes.length === 3);
const both = quoteOrder({ scriptId: 'SC-Q1', codes: ['S01E002', 'S02E001'], seasons: [1] });
ok('seasons 与 codes 同时生效（取交集）', both.episodes.length === 1 && both.episodes[0].code === 'S01E002',
  JSON.stringify(both.episodes.map((e) => e.code)));
ok('不传 seasons = 全剧本（3 集）', quoteOrder({ scriptId: 'SC-Q1' }).episodes.length === 3);
let seasonErr = '';
try { quoteOrder({ scriptId: 'SC-Q1', seasons: [9] }); } catch (error) { seasonErr = error.message; }
ok('过滤后没有集时明确报错（不返回空单）', seasonErr.includes('seasons=9'), seasonErr);
const cents = (n) => Math.round(Number(n) * 100) / 100;
const moneyValues = [q, qm, s1, s2].flatMap((x) => [x.spent, x.estimated, x.subtotal, x.total, ...x.episodes.flatMap((e) => [e.spent, e.estimated, e.subtotal])]);
ok('报价金额一律精确到分（无浮点尾巴）', moneyValues.every((n) => n === cents(n)), JSON.stringify(moneyValues.filter((n) => n !== cents(n))));

// ---------- CSV 导出 ----------
const table = parseCsv(quoteCsv(s1));
ok('CSV 表头固定 11 列', table[0].join('|') === '季|集|集号|标题|镜头数|关键帧数|视频数|已花|预估|小计|币种', table[0].join('|'));
ok('CSV 行数 = 表头 1 + 集数 2 + 合计 1', table.length === 4, `rows=${table.length}`);
ok('CSV 每集一行、顺序与报价一致', table.slice(1, 3).map((r) => r[2]).join(',') === 'S01E001,S01E002',
  table.slice(1, 3).map((r) => r[2]).join(','));
ok('CSV 季列与集号同源', table[1][0] === '1' && table[2][0] === '1' && table[1][1] === '1' && table[2][1] === '2',
  JSON.stringify(table.slice(1, 3).map((r) => r.slice(0, 2))));
ok('CSV 金额列一律两位小数', [7, 8, 9].every((i) => table.slice(1).every((r) => /^\d+\.\d{2}$/.test(r[i]))),
  JSON.stringify(table.slice(1).map((r) => r.slice(7, 10))));
ok('CSV 合计行 = 报价 spent/estimated/total', table[3][0] === '合计'
  && Number(table[3][7]) === s1.spent && Number(table[3][8]) === s1.estimated && Number(table[3][9]) === s1.total,
  JSON.stringify(table[3]));
const t2 = parseCsv(quoteCsv(s2));
ok('按季报价的 CSV 只含该季（1 集 → 3 行）', t2.length === 3 && t2[1][2] === 'S02E001' && t2[1][0] === '2' && !quoteCsv(s2).includes('S01E00'),
  JSON.stringify(t2.map((r) => r[2])));
ok('CSV 标题含逗号时正确加引号', t2[1][3] === '第二季,首集' && t2[1].length === 11, JSON.stringify(t2[1]));
const t3 = parseCsv(quoteCsv({
  currency: 'USD', spent: 0, estimated: 1.5, total: 1.5,
  episodes: [{ season: 3, episode: 7, code: 'S03E007', title: '他说"好",然后走了', shots: 1, keyframeShots: 0, videoShots: 0, spent: 0, estimated: 1.5, subtotal: 1.5 }],
}));
ok('CSV 标题里的双引号双写转义', t3[1][3] === '他说"好",然后走了', t3[1][3]);
ok('CSV 金额补零到两位、币种随报价（USD）', t3[1][7] === '0.00' && t3[1][8] === '1.50' && t3[1][10] === 'USD' && t3[2][10] === 'USD',
  JSON.stringify(t3.slice(1).map((r) => [r[7], r[8], r[10]])));
let csvErr = '';
try { quoteCsv({ episodes: [] }); } catch (error) { csvErr = error.message; }
ok('空报价导 CSV 明确报错', csvErr.includes('episodes'), csvErr);

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
