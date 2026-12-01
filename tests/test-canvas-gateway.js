// 明文画布网关自测：接口直连路径必须也能正确成组 / 建线 / 递增槽位
// 运行：node tests/test-canvas-gateway.js（或由 run-tests.mjs 统一注入临时库）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-canvas-gateway-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
const PORT = Number(process.env.PORT || 8896);
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { createApp, createServer } = await import('../src/http.js');
const { migrate, run } = await import('../src/db.js');
const { registerMetaRoutes } = await import('../src/routes/meta.js');
const { registerActorRoutes } = await import('../src/routes/actors.js');
const { registerCanvasGateway } = await import('../src/canvas-gateway.js');

migrate();
const { app, handle } = createApp();
registerMetaRoutes(app);
registerCanvasGateway(app);
registerActorRoutes(app);
const server = createServer((req, res) => handle(req, res, { staticMounts: [] }));
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

const api = async (method, p, body) => {
  const res = await fetch(BASE + p, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
};

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

console.log(`=== 画布网关自测 · DB=${DB} · PORT=${PORT} ===`);

// 1. 造 4 位演员（此时没有任何 canvas_nodes 行）
const ids = [];
for (let i = 0; i < 4; i++) {
  const r = await api('POST', '/api/actors', { name: `网关测试${i + 1}`, gender: 'female', race: 'asian-ea' });
  ids.push(r.json?.actor?.id);
}
ok('创建 4 位演员', ids.every(Boolean), JSON.stringify(ids));
const before = await api('GET', '/api/canvas?id=CV-MAIN');
const beforeNodes = before.json?.canvas?.nodes || before.json?.nodes || [];
ok('起始无画布节点', beforeNodes.length === 0, `nodes=${beforeNodes.length}`);

// 2. 直接 POST 建分组（审计/脚本就是这条路径）
const g = await api('POST', '/api/canvas/groups', { canvas_id: 'CV-MAIN', name: '网关分组', actorIds: ids });
ok('建分组成功', g.status === 200 && Boolean(g.json?.group?.id), g.text.slice(0, 160));
ok('网关补了 4 个节点', g.json?.materialized === 4, `materialized=${g.json?.materialized}`);

const after = await api('GET', '/api/canvas?id=CV-MAIN');
const nodes = after.json?.canvas?.nodes || after.json?.nodes || [];
ok('节点行数=4', nodes.length === 4, `nodes=${nodes.length}`);
ok('4 个节点都挂上分组', nodes.filter((n) => n.group_id === g.json?.group?.id).length === 4,
  JSON.stringify(nodes.map((n) => n.group_id)));

// 3. 按演员维度建关系线（旧调用方式）
const idx = await api('GET', '/api/canvas/links?id=CV-MAIN');
const idxCount = (idx.json?.links || []).length;
const l1 = await api('POST', '/api/canvas/links', { canvas_id: 'CV-MAIN', from_actor: ids[0], to_actor: ids[1], label: '对手戏' });
ok('按演员建线成功', l1.status === 200 && Boolean(l1.json?.link?.id), l1.text.slice(0, 160));
const afterLink = await api('GET', '/api/canvas/links?id=CV-MAIN');
ok('连线数 +1', (afterLink.json?.links || []).length === idxCount + 1);
const row = (afterLink.json?.links || []).find((l) => l.id === l1.json?.link?.id) || {};
ok('连线同时带演员与节点两侧', row.from_actor === ids[0] && row.to_actor === ids[1] && Boolean(row.from_node) && Boolean(row.to_node),
  JSON.stringify({ f: row.from_actor, t: row.to_actor, fn: row.from_node, tn: row.to_node }));

// 4. 数据流边槽位递增（actor.image → scene.ref1，连两条）
// 演员节点只有输出端口，必须给一个带输入端口的目标（scene/item 有 ref1/ref2）
const asset = await api('POST', '/api/canvas/assets', { canvas_id: 'CV-MAIN', kind: 'scene', title: '槽位测试场景', x: 600, y: 400, w: 260, h: 220 });
const sceneNode = asset.json?.asset?.id || asset.json?.node?.id || asset.json?.id;
ok('创建场景节点', Boolean(sceneNode), asset.text.slice(0, 160));
const n0 = nodes[0].id;
// 同一输入端口、两个不同来源节点：应排在 slot 0 / 1
// （createLink 对完全相同端点幂等，所以必须换来源节点才能形成「第二条边」）
const t1 = await api('POST', '/api/canvas/links', { canvas_id: 'CV-MAIN', from_node: n0, to_node: sceneNode, from_port: 'image', to_port: 'ref1', label: '参考' });
const t2 = await api('POST', '/api/canvas/links', { canvas_id: 'CV-MAIN', from_node: nodes[1].id, to_node: sceneNode, from_port: 'image', to_port: 'ref1', label: '参考' });
ok('类型化边 1 建立', Boolean(t1.json?.link?.id), t1.text.slice(0, 120));
ok('类型化边 2 建立', Boolean(t2.json?.link?.id), t2.text.slice(0, 120));
const slots = [t1.json?.link?.slot, t2.json?.link?.slot];
ok('槽位递增 0 → 1', slots[0] === 0 && slots[1] === 1, JSON.stringify(slots));

server.close();
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
