// 明文画布网关：补齐「接口直连」路径的两处断点，不改动混淆层。
//
// 背景（模块地图：混淆层只读）：
//   · createGroup(actorIds) 只在「已有 canvas_nodes 行」的演员上落 group_id；
//     宫格/未落位演员是虚拟项（id=`actor:C-xxx`），没有节点行 → 分组只覆盖一小部分卡片。
//   · createLink 只认 from_node/to_node；调用方若按演员维度传 from_actor/to_actor，会静默建不出线。
//   · 同输入端口的多条数据流边需要槽位递增，原实现不做。
//
// 本网关在 actorRoutes 之前注册，先补节点（必要时补槽位）再调用原有 createGroup/createLink，
// 让 UI、审计脚本、外部系统走同一条行为。业务实现仍在原模块，网关只做「入参整形」。
import { badRequest } from './http.js';
import { createGroup, createLink, listLinks, bulkUpsertNodes, getCanvas } from './modules/actors.js';
import { run } from './db.js';

const DEFAULT_CANVAS = 'CV-MAIN';
const CELL = 180;
const GAP = 16;
const COLS = 8;

function canvasNodes(canvasId) {
  const canvas = getCanvas(canvasId || DEFAULT_CANVAS) || {};
  const nodes = canvas.nodes || canvas.items || [];
  return Array.isArray(nodes) ? nodes : [];
}

/** 给没有画布节点的演员补节点行；返回新增数量。幂等：已有节点不动。 */
function ensureActorNodes(canvasId, actorIds = []) {
  const id = canvasId || DEFAULT_CANVAS;
  const nodes = canvasNodes(id);
  const have = new Set(nodes.map((n) => n.actor_id).filter(Boolean));
  const missing = [...new Set(actorIds.filter((a) => a && !have.has(a)))];
  if (!missing.length) return 0;
  const start = nodes.length;
  const rows = missing.map((actorId, i) => {
    const idx = start + i;
    return {
      canvas_id: id,
      actor_id: actorId,
      x: 20 + (idx % COLS) * (CELL + GAP),
      y: 20 + Math.floor(idx / COLS) * (CELL + GAP),
      w: CELL,
      h: CELL,
    };
  });
  bulkUpsertNodes(rows);
  return rows.length;
}

/** 同 (to_node,to_port) 的下一条数据流边槽位 */
function nextSlot(canvasId, toNode, toPort) {
  if (!toNode || !toPort) return null;
  const links = listLinks(canvasId || DEFAULT_CANVAS) || [];
  const used = links
    .filter((l) => l.to_node === toNode && (l.to_port || null) === toPort)
    .map((l) => Number(l.slot) || 0);
  return used.length ? Math.max(...used) + 1 : 0;
}

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;            // 已是 HttpError（badRequest/notFound）
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerCanvasGateway(app) {
  // 建分组：先补节点，再走原 createGroup
  app.post('/api/canvas/groups', route('建分组失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    const canvasId = body.canvas_id || DEFAULT_CANVAS;
    const actorIds = Array.isArray(body.actorIds) ? body.actorIds : [];
    const created = ensureActorNodes(canvasId, actorIds);
    const result = createGroup({ ...body, canvas_id: canvasId });
    ctx.json(created ? { ...result, materialized: created } : result);
  }));

  // 建连线：演员 → 节点自动换算；补节点；数据流边补槽位
  app.post('/api/canvas/links', route('建连线失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    const canvasId = body.canvas_id || DEFAULT_CANVAS;
    const fromActor = body.from_actor ?? null;
    const toActor = body.to_actor ?? null;

    if (fromActor || toActor) ensureActorNodes(canvasId, [fromActor, toActor].filter(Boolean));

    const nodes = canvasNodes(canvasId);
    const nodeIdOf = (actorId) => nodes.find((n) => n.actor_id === actorId)?.id || null;

    const fromNode = body.from_node || (fromActor ? nodeIdOf(fromActor) : null);
    const toNode = body.to_node || (toActor ? nodeIdOf(toActor) : null);

    const payload = { ...body, canvas_id: canvasId };
    if (fromNode) payload.from_node = fromNode;
    if (toNode) payload.to_node = toNode;
    if (payload.slot == null) {
      const slot = nextSlot(canvasId, payload.to_node, payload.to_port || null);
      if (slot != null) payload.slot = slot;
    }

    const link = createLink(payload);
    // 原 createLink 不落槽位（永远 0）：网关算好的槽位直接补写，保证同输入端口可排序
    if (payload.slot != null && Number(link.slot ?? 0) !== payload.slot) {
      try {
        run('UPDATE canvas_links SET slot = ? WHERE id = ?', [payload.slot, link.id]);
        link.slot = payload.slot;
      } catch { /* 旧库可能没有 slot 列，忽略 */ }
    }
    ctx.json({ ok: true, link });
  }));
}
