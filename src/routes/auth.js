// 账号 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { login, identityOf, can, createUser, listUsers, disableUser, setPassword, authEnabled } from '../auth.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

function requireAdmin(ctx) {
  const id = identityOf(ctx);
  if (!id) throw badRequest('未登录或令牌无效');
  if (id.role !== 'admin') throw badRequest('需要管理员权限');
  return id;
}

export function registerAuthRoutes(app) {
  app.get('/api/auth/status', route('读取账号状态失败', async (ctx) => {
    const id = identityOf(ctx);
    ctx.json({ ok: true, enabled: authEnabled(), user: id && !id.anonymous ? { id: id.id, name: id.name, role: id.role, projects: id.projects } : null });
  }));

  app.post('/api/auth/login', route('登录失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(login({ name: body.name, password: body.password, ttlDays: Number(body.ttlDays) || 7 }));
  }));

  // 首个账号：库里没有任何账号时允许自举，之后必须管理员
  app.post('/api/auth/users', route('创建账号失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    if (authEnabled()) {
      requireAdmin(ctx);
      if (body.role === 'admin') { /* 管理员可建管理员 */ }
    } else if (body.role && body.role !== 'admin') {
      throw badRequest('首个账号必须是 admin');
    }
    ctx.json(createUser({ name: body.name, password: body.password, role: body.role || 'admin', projects: body.projects || [] }));
  }));

  app.get('/api/auth/users', route('读取账号列表失败', async (ctx) => {
    requireAdmin(ctx);
    ctx.json({ ok: true, users: listUsers() });
  }));

  app.post('/api/auth/users/:id/disable', route('停用账号失败', async (ctx) => {
    requireAdmin(ctx);
    ctx.json(disableUser({ id: ctx.params.id }));
  }));

  app.post('/api/auth/password', route('修改密码失败', async (ctx) => {
    const id = identityOf(ctx);
    if (!id) throw badRequest('未登录或令牌无效');
    const body = (await ctx.body()) || {};
    const target = body.id || id.id;
    if (target !== id.id && id.role !== 'admin') throw badRequest('只能改自己的密码');
    ctx.json(setPassword({ id: target, password: body.password }));
  }));

  app.post('/api/auth/check', route('权限判定失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    const id = identityOf(ctx);
    ctx.json({ ok: true, allowed: can(id, { write: body.write === true, project: body.project || null }), role: id?.role || null });
  }));
}
