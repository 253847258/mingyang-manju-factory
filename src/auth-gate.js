// 请求级鉴权闸门（明文层）：只有显式开启 FACTORY_AUTH_REQUIRED=1 才生效。
//
// 放行清单：/api/auth/status、/api/auth/login、/api/health、静态资源（非 /api）
// 规则：无有效令牌 → 401；client 角色只允许 GET/HEAD；operator/admin 正常。
// 未开启时完全放行（保持现有用法不变）。
import { authEnabled, identityOf, can } from './auth.js';

const ALLOW = [/^\/api\/auth\/(login|status)$/, /^\/api\/health$/, /^\/__gate\/health$/];

export function authRequired() {
  return String(process.env.FACTORY_AUTH_REQUIRED || '').trim() === '1';
}

/** 返回 null 表示放行；否则返回 {status, body}。 */
export function guardRequest(urlPath, method, headers, query = {}) {
  if (!authRequired() || !authEnabled()) return null;
  if (!urlPath.startsWith('/api/')) return null;
  if (ALLOW.some((re) => re.test(urlPath))) return null;

  const identity = identityOf({ headers, query, req: { headers } });
  if (!identity) return { status: 401, body: { ok: false, error: '未登录或令牌无效（请先登录）' } };
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(String(method || 'GET').toUpperCase());
  if (!can(identity, { write })) {
    return { status: 403, body: { ok: false, error: write ? '当前账号为只读权限，不能执行写操作' : '无权访问该资源' } };
  }
  return null;
}

export function authGateInfo() {
  return { required: authRequired(), enabled: authEnabled(), allow: ALLOW.map(String) };
}
