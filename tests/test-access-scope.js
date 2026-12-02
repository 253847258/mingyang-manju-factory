// 项目级访问范围自测：角色范围 / 读写标记 / 403 收口 / 列表过滤 / 与 auth.can 对齐
//
// 只使用 FACTORY_DB 临时库，绝不触碰 data/factory.db，也不启停任何服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = path.join(os.tmpdir(), `test-access-scope-${RANDOM}.db`);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OFFICIAL_DB = path.join(REPO_ROOT, 'data', 'factory.db');

if (path.resolve(DB) === path.resolve(OFFICIAL_DB)) {
  console.error('拒绝在正式库上运行测试');
  process.exit(2);
}
process.env.FACTORY_DB = DB;
process.env.FACTORY_AUTH_SECRET = `test-access-secret-${RANDOM}`;
process.env.FACTORY_AUTH_REQUIRED = '0';

for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
}

const core = await import('../src/db.js');
const { createUser, login, identityOf, can } = await import('../src/auth.js');
const {
  scopeProjects, canProject, assertProject, filterByProject, AccessDeniedError,
} = await import('../src/access-scope.js');

core.migrate();

let pass = 0;
let fail = 0;
const ok = (name, condition, extra = '') => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};
const errorOf = (fn) => { try { fn(); return null; } catch (error) { return error; } };
const ctxWith = (token) => ({ headers: { authorization: `Bearer ${token}` } });

console.log(`=== 项目访问范围自测 · DB=${DB} ===`);

// ---------- 准备真实身份（走 createUser → login → identityOf） ----------
createUser({ name: '林胜', password: 'admin123', role: 'admin' });
createUser({ name: '客户A', password: 'client123', role: 'client', projects: ['SC-0001', 'SC-0002'] });
createUser({ name: '运营B', password: 'oper123', role: 'operator', projects: [] });
createUser({ name: '客户空', password: 'client123', role: 'client', projects: [] });

const adminId = identityOf(ctxWith(login({ name: '林胜', password: 'admin123' }).token));
const clientId = identityOf(ctxWith(login({ name: '客户A', password: 'client123' }).token));
const operatorId = identityOf(ctxWith(login({ name: '运营B', password: 'oper123' }).token));
const emptyClientId = identityOf(ctxWith(login({ name: '客户空', password: 'client123' }).token));

ok('令牌可解析出真实身份',
  adminId?.role === 'admin' && clientId?.role === 'client' && operatorId?.role === 'operator' && emptyClientId?.role === 'client',
  JSON.stringify({ adminId, clientId, operatorId, emptyClientId }));

// ---------- scopeProjects：角色 → 项目范围 ----------
const adminScope = scopeProjects(adminId);
ok('管理员：全项目 + 可写',
  adminScope.role === 'admin' && adminScope.all === true && adminScope.write === true && adminScope.ids.length === 0,
  JSON.stringify(adminScope));

const operatorScope = scopeProjects(operatorId);
ok('运营：全项目 + 可写',
  operatorScope.role === 'operator' && operatorScope.all === true && operatorScope.write === true,
  JSON.stringify(operatorScope));

const clientScope = scopeProjects(clientId);
ok('客户：非全项目 + 只读',
  clientScope.role === 'client' && clientScope.all === false && clientScope.write === false,
  JSON.stringify(clientScope));
const dirtyScope = scopeProjects({ role: 'client', projects: ['SC-0001', ' SC-0002 ', 'SC-0001', '', null] });
ok('客户项目白名单去空/去重/去空白',
  JSON.stringify(dirtyScope.ids) === JSON.stringify(['SC-0001', 'SC-0002']),
  JSON.stringify(dirtyScope.ids));

const jsonScope = scopeProjects({ role: 'client', projects: '[" SC-9 ", "SC-9", "", null]' });
ok('projects 为 JSON 字符串时也能解析',
  JSON.stringify(jsonScope.ids) === JSON.stringify(['SC-9']), JSON.stringify(jsonScope));

const nullScope = scopeProjects(null);
ok('空身份：空范围且不可写',
  nullScope.role === '' && nullScope.all === false && nullScope.write === false && nullScope.ids.length === 0,
  JSON.stringify(nullScope));

const guestScope = scopeProjects({ role: 'guest', projects: ['SC-0001'] });
ok('未知角色：最小权限（不继承白名单）',
  guestScope.all === false && guestScope.write === false && guestScope.ids.length === 0,
  JSON.stringify(guestScope));

const anonScope = scopeProjects({ anonymous: true, role: 'admin', projects: [], name: '未启用账号' });
ok('空库匿名管理员保持全通（与 identityOf 兼容）',
  anonScope.all === true && anonScope.write === true, JSON.stringify(anonScope));

const upperScope = scopeProjects({ role: 'ADMIN', projects: [] });
ok('角色大小写归一', upperScope.role === 'admin' && upperScope.all === true, JSON.stringify(upperScope));

const mutated = scopeProjects(clientId);
mutated.ids.push('HACK-0001');
ok('scopeProjects 每次返回独立数组',
  !scopeProjects(clientId).ids.includes('HACK-0001'));

const wildcardScope = scopeProjects({ role: 'client', projects: ['*', 'SC-0001'] });
ok('客户白名单不接受 * 通配符',
  JSON.stringify(wildcardScope.ids) === JSON.stringify(['SC-0001']), JSON.stringify(wildcardScope.ids));

// ---------- canProject：allowed + 拒绝原因 ----------
const ownRead = canProject(clientId, 'SC-0001');
ok('客户读自己项目：允许',
  ownRead.allowed === true && ownRead.reason === '' && ownRead.code === 'ok' && ownRead.status === 200,
  JSON.stringify(ownRead));

const otherRead = canProject(clientId, 'SC-9999');
ok('客户读别人项目：拒绝且 status=403',
  otherRead.allowed === false && otherRead.code === 'out_of_scope' && otherRead.status === 403 && otherRead.reason.length > 0,
  JSON.stringify(otherRead));

const ownWrite = canProject(clientId, 'SC-0001', { write: true });
ok('客户写自己项目：拒绝 read_only',
  ownWrite.allowed === false && ownWrite.code === 'read_only' && ownWrite.status === 403,
  JSON.stringify(ownWrite));

const opWrite = canProject(operatorId, 'SC-9999', { write: true });
ok('运营写任意项目：允许', opWrite.allowed === true && opWrite.write === true, JSON.stringify(opWrite));

const adminWrite = canProject(adminId, 'SC-9999', { write: true });
ok('管理员写任意项目：允许', adminWrite.allowed === true, JSON.stringify(adminWrite));

const noIdentity = canProject(null, 'SC-0001');
ok('空身份：拒绝 unauthenticated',
  noIdentity.allowed === false && noIdentity.code === 'unauthenticated' && noIdentity.status === 403,
  JSON.stringify(noIdentity));

const guestVerdict = canProject({ role: 'guest', projects: ['SC-0001'] }, 'SC-0001');
ok('未知角色：拒绝 unknown_role',
  guestVerdict.allowed === false && guestVerdict.code === 'unknown_role' && guestVerdict.status === 403,
  JSON.stringify(guestVerdict));

const clientList = canProject(clientId, null);
ok('客户未指定项目：可读（与 can() 一致）', clientList.allowed === true, JSON.stringify(clientList));
ok('客户未指定项目也不可写',
  canProject(clientId, '', { write: true }).code === 'read_only');
ok('管理员未指定项目：允许', canProject(adminId, null).allowed === true);

const numericClient = { role: 'client', projects: [1001] };
ok('数字项目号按字符串比较',
  canProject(numericClient, 1001).allowed === true && canProject(numericClient, '1001').allowed === true);

// ---------- assertProject：不合法抛 403 ----------
const adminAssert = assertProject(adminId, ' SC-0001 ', { write: true });
ok('管理员断言通过并归一项目号',
  adminAssert.ok === true && adminAssert.projectId === 'SC-0001' && adminAssert.write === true,
  JSON.stringify(adminAssert));

const clientAssert = assertProject(clientId, 'SC-0002');
ok('客户断言自己项目通过', clientAssert.ok === true && clientAssert.projectId === 'SC-0002');

const denied = errorOf(() => assertProject(clientId, 'SC-9999'));
ok('客户断言别人项目抛错 status=403', denied?.status === 403 && denied?.statusCode === 403, String(denied));
ok('抛错类型为 AccessDeniedError / Error',
  denied instanceof AccessDeniedError && denied instanceof Error);
ok('抛错带 code/projectId/expose',
  denied?.code === 'out_of_scope' && denied?.projectId === 'SC-9999' && denied?.expose === true,
  JSON.stringify({ code: denied?.code, projectId: denied?.projectId, expose: denied?.expose }));
ok('拒绝原因可读（含「项目」）', /项目/.test(denied?.message || ''), denied?.message);

const readonlyErr = errorOf(() => assertProject(clientId, 'SC-0001', { write: true }));
ok('客户写断言抛 read_only 403',
  readonlyErr?.status === 403 && readonlyErr?.code === 'read_only', String(readonlyErr));

ok('运营写断言通过', assertProject(operatorId, 'SC-9999', { write: true }).ok === true);

const anonErr = errorOf(() => assertProject(null, 'SC-0001'));
ok('空身份断言抛 unauthenticated 403',
  anonErr?.status === 403 && anonErr?.code === 'unauthenticated', String(anonErr));

const missingErr = errorOf(() => assertProject(clientId, ''));
ok('缺少项目号抛 missing_project 403',
  missingErr?.status === 403 && missingErr?.code === 'missing_project', String(missingErr));

const blankErr = errorOf(() => assertProject(clientId, '   '));
ok('空白项目号同样拒绝', blankErr?.status === 403 && blankErr?.code === 'missing_project', String(blankErr));

ok('数字项目号断言通过', assertProject(numericClient, 1001).ok === true);

// ---------- filterByProject：列表过滤 ----------
const rows = [
  { id: 'A', project_id: 'SC-0001', projectId: 'SC-0001', meta: { project: 'SC-0001' } },
  { id: 'B', project_id: 'SC-0002', projectId: 'SC-0002', meta: { project: 'SC-0002' } },
  { id: 'C', project_id: 'SC-9999', projectId: 'SC-9999', meta: { project: 'SC-9999' } },
  { id: 'D', title: '无项目字段' },
  { id: 'E', project_id: null },
];
const snapshot = JSON.stringify(rows);

const adminRows = filterByProject(adminId, rows);
ok('管理员看到全部行', adminRows.length === rows.length, `len=${adminRows.length}`);
ok('管理员返回副本而非原数组', adminRows !== rows && adminRows.length === rows.length);

ok('运营看到全部行', filterByProject(operatorId, rows).length === rows.length);

const clientRows = filterByProject(clientId, rows);
ok('客户只看到自己白名单内的行',
  clientRows.length === 2 && clientRows.map((r) => r.id).join(',') === 'A,B',
  JSON.stringify(clientRows.map((r) => r.id)));
ok('客户过滤掉缺失/空项目号的行',
  !clientRows.some((r) => r.id === 'D' || r.id === 'E'));

ok('空身份过滤后为空', filterByProject(null, rows).length === 0);
ok('非数组输入返回空数组', filterByProject(clientId, null).length === 0 && filterByProject(adminId, 'oops').length === 0);

ok('自定义 key=projectId 生效',
  filterByProject(clientId, rows, 'projectId').map((r) => r.id).join(',') === 'A,B');
ok('点路径 key=meta.project 生效',
  filterByProject(clientId, rows, 'meta.project').map((r) => r.id).join(',') === 'A,B');
ok('函数 key 生效',
  filterByProject(clientId, rows, (row) => row.project_id).map((r) => r.id).join(',') === 'A,B');

const primitiveRows = ['SC-0001', 'SC-0002', 'SC-9999', 1001];
const numericFilter = filterByProject({ role: 'client', projects: [1001, 'SC-0002'] }, primitiveRows);
ok('原始字符串行也按项目号过滤',
  numericFilter.length === 2 && numericFilter[0] === 'SC-0002' && numericFilter[1] === 1001,
  JSON.stringify(numericFilter));

ok('客户白名单为空时看不到任何行', filterByProject(emptyClientId, rows).length === 0);
ok('未知角色看不到任何行', filterByProject({ role: 'guest', projects: ['SC-0001'] }, rows).length === 0);

const numericRowResult = filterByProject({ role: 'client', projects: ['1001'] }, [{ project_id: 1001 }, { project_id: '1001' }]);
ok('行内数字项目号能与字符串白名单匹配', numericRowResult.length === 2);

ok('过滤不修改原数组', JSON.stringify(rows) === snapshot && rows.length === 5);

// ---------- 与 auth.can() 口径一致（矩阵校验） ----------
const identities = [adminId, operatorId, clientId, emptyClientId, null, { role: 'client', projects: [] }];
const projects = [null, 'SC-0001', 'SC-0002', 'SC-9999'];
let matrixCount = 0;
const mismatches = [];
for (const identity of identities) {
  for (const project of projects) {
    for (const write of [false, true]) {
      matrixCount++;
      const expected = can(identity, { write, project });
      const actual = canProject(identity, project, { write }).allowed;
      if (expected !== actual) {
        mismatches.push(`${identity?.role || 'null'}/${project}/${write}: auth=${expected} scope=${actual}`);
      }
    }
  }
}
ok(`与 auth.can 口径一致（${matrixCount} 组组合）`, mismatches.length === 0, mismatches.join(' | '));

let assertCount = 0;
const assertMismatches = [];
for (const identity of [adminId, operatorId, clientId, null]) {
  for (const project of ['SC-0001', 'SC-0002', 'SC-9999']) {
    for (const write of [false, true]) {
      assertCount++;
      const shouldAllow = can(identity, { write, project });
      const err = errorOf(() => assertProject(identity, project, { write }));
      if (Boolean(err) === shouldAllow) {
        assertMismatches.push(`${identity?.role || 'null'}/${project}/${write}: want ${shouldAllow} got ${err ? err.code : 'ok'}`);
      }
      if (err && err.status !== 403) assertMismatches.push(`非 403: ${err.status}`);
    }
  }
}
ok(`assertProject 与 can 一致且拒绝恒为 403（${assertCount} 组组合）`,
  assertMismatches.length === 0, assertMismatches.join(' | '));

let denyCount = 0;
const denyStatusBad = [];
for (const identity of [clientId, null, { role: 'guest' }]) {
  for (const project of ['SC-0001', 'SC-9999']) {
    const verdict = canProject(identity, project);
    if (!verdict.allowed) {
      denyCount++;
      if (verdict.status !== 403) denyStatusBad.push(JSON.stringify(verdict));
    }
  }
}
ok(`所有拒绝判定的 status 均为 403（${denyCount} 组）`, denyStatusBad.length === 0, denyStatusBad.join(' | '));

// ---------- 落盘卫生：只用临时库 ----------
ok('测试库文件建在临时目录', fs.existsSync(DB) && DB.startsWith(os.tmpdir()));
ok('测试库不是正式库 data/factory.db', path.resolve(DB) !== path.resolve(OFFICIAL_DB));

// ---------- 清理 ----------
try { core.db?.close?.(); } catch { /* ignore */ }
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败（共 ${pass + fail} 条断言） ===`);
process.exit(fail ? 1 : 0);
