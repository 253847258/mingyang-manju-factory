// 项目级访问范围助手（纯函数，零依赖、不碰数据库）。
//
// 把 auth.js 的「角色 + 项目白名单」口径收敛成一套可复用的判定，供路由做
// 403 收口、列表按项目过滤，避免各处重复写 client 白名单逻辑。
//
// 口径与 src/auth.js 的 can() 对齐：
//   admin    全部项目、可写
//   operator 全部项目、可写
//   client   仅 projects 内的项目、只读
// 有意差异：未知/空角色按最小权限拒绝（can() 的兜底是放行，这里不复刻兜底）。
// 未指定 projectId 时只做角色/写权限判定（client 可读列表），与 can() 一致；
// 需要落到具体项目时用 assertProject，它要求 projectId 非空。
//
// 四个导出：
//   scopeProjects(identity)                      → { role, all, ids, write }
//   canProject(identity, projectId, { write })   → { allowed, reason, code, status, ... }
//   assertProject(identity, projectId, { write })→ 放行返回 { ok, projectId, write }；拒绝抛 403
//   filterByProject(identity, rows, key)         → 只保留授权项目内的行

const ROLES = new Set(['admin', 'operator', 'client']);
const ALL_PROJECTS_ROLES = new Set(['admin', 'operator']);

/** 拒绝访问（默认 HTTP 403），带上 code/projectId 方便路由直接回包。 */
export class AccessDeniedError extends Error {
  constructor(message, { code = 'forbidden', projectId = null, status = 403 } = {}) {
    super(message);
    this.name = 'AccessDeniedError';
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.projectId = projectId;
    this.expose = true;
  }
}

function normalizeProjectId(value) {
  if (value === null || value === undefined) return null;
  const id = String(value).trim();
  return id || null;
}

// users.projects 正常是数组；兼容直接传用户行时的 JSON 字符串。
// 不接受通配符 '*'（避免误配被当成全项目），空值/重复项一并清掉。
function normalizeProjectIds(projects) {
  let list = projects;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = normalizeProjectId(raw);
    if (!id || id === '*' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 当前身份的项目范围。
 * all=true 表示不受项目限制（admin/operator），此时 ids 为空；
 * client 的 ids 是去空、去重后的项目号；未知角色返回空范围。
 */
export function scopeProjects(identity) {
  const role = identity && identity.role !== null && identity.role !== undefined
    ? String(identity.role).trim().toLowerCase()
    : '';
  if (!ROLES.has(role)) return { role, all: false, ids: [], write: false };
  if (ALL_PROJECTS_ROLES.has(role)) return { role, all: true, ids: [], write: true };
  const ids = normalizeProjectIds(identity.projects);
  return { role, all: false, ids, write: false };
}

/** 判定并返回原因，不抛错：{ allowed, reason, code, status, projectId, write }。 */
export function canProject(identity, projectId, { write = false } = {}) {
  const scope = scopeProjects(identity);
  const target = normalizeProjectId(projectId);
  const wantWrite = Boolean(write);
  const base = { projectId: target, write: wantWrite, role: scope.role };
  const deny = (reason, code) => ({ ...base, allowed: false, reason, code, status: 403 });
  const allow = () => ({ ...base, allowed: true, reason: '', code: 'ok', status: 200 });

  if (!scope.role) return deny('未登录或身份无效', 'unauthenticated');
  if (!ROLES.has(scope.role)) return deny('当前角色无权访问项目', 'unknown_role');
  if (wantWrite && !scope.write) return deny('当前账号为只读权限，不能写入项目', 'read_only');
  if (scope.all) return allow();
  // 未指定项目：与 can() 一致，只校验角色/写权限（client 可读项目列表）。
  if (!target) return allow();
  return scope.ids.includes(target)
    ? allow()
    : deny('项目不在当前账号的授权范围内', 'out_of_scope');
}

/** 强制校验：不允许就抛 AccessDeniedError（status=403），允许返回 { ok, projectId, write }。 */
export function assertProject(identity, projectId, { write = false } = {}) {
  const target = normalizeProjectId(projectId);
  const scope = scopeProjects(identity);

  if (!scope.role) {
    throw new AccessDeniedError('未登录或身份无效', { code: 'unauthenticated', projectId: target });
  }
  if (!ROLES.has(scope.role)) {
    throw new AccessDeniedError('当前角色无权访问项目', { code: 'unknown_role', projectId: target });
  }
  if (!target) {
    throw new AccessDeniedError('缺少项目号', { code: 'missing_project', projectId: null });
  }

  const verdict = canProject(identity, target, { write });
  if (!verdict.allowed) {
    throw new AccessDeniedError(verdict.reason, { code: verdict.code, projectId: target });
  }
  return { ok: true, projectId: target, write: Boolean(write), role: scope.role };
}

function readPath(row, key) {
  if (typeof key === 'function') return key(row);
  const parts = String(key || 'project_id').split('.').filter(Boolean);
  let cur = row;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * 列表过滤：admin/operator 原样返回副本；client 只保留 project 字段命中白名单的行。
 * key 默认 'project_id'，支持 'meta.projectId' 点路径、函数取值；行本身是字符串/数字时按项目号处理。
 * 非数组、未登录、未知角色、行缺少项目号一律过滤掉（最小权限）。
 */
export function filterByProject(identity, rows, key = 'project_id') {
  const list = Array.isArray(rows) ? rows : [];
  const scope = scopeProjects(identity);
  if (!ROLES.has(scope.role)) return [];
  if (scope.all) return list.slice();
  if (scope.ids.length === 0) return [];

  const allowed = new Set(scope.ids);
  return list.filter((row) => {
    const raw = row !== null && typeof row === 'object' ? readPath(row, key) : row;
    const id = normalizeProjectId(raw);
    return id !== null && allowed.has(id);
  });
}
