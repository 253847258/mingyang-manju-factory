// 运行指标采集器（Prometheus 文本格式，零依赖手写）
//
// 本项目不装 prom-client（零三方运行时依赖），这里按 Prometheus text exposition
// format 0.0.4 直接拼文本：进程内存/uptime/CPU、DB 表行数、磁盘余量。
// 请求数由 routes/metrics.js 的 installHttpMetrics(app) 包装路由后记进来，
// 采集器本身与 HTTP 层解耦，可直接被脚本调用。
//
// 口径约定：
//  - 缓存 TTL 用单调钟 performance.now()（本机墙钟会回拨，见 tests/test-clock-skew.js）；
//  - 缺表不报错：逻辑表名映射到本库实际表名，查不到就跳过样本并计 missing；
//  - 采集失败降级成 *_collect_ok 0，绝不让整个 /api/metrics 500。
import fs from 'node:fs';
import { DATA_DIR, all } from './db.js';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
export const METRICS_PATH = '/api/metrics';

// 业务口径的逻辑表名 → 本库实际表名。
// episodes/renders/films/orders 在本库都带前缀（历史命名），不能照逻辑名直接查。
const TABLES = [
  { table: 'scripts', sqlTable: 'scripts' },
  { table: 'episodes', sqlTable: 'script_episodes' },
  { table: 'shots', sqlTable: 'shots' },
  { table: 'renders', sqlTable: 'shot_renders' },
  { table: 'films', sqlTable: 'episode_films' },
  { table: 'orders', sqlTable: 'production_orders' },
];

const MAX_SERIES = 500;          // 路由标签基数上限：超出的折叠到 (other)
const ROWS_TTL_MS = 5000;        // 行数缓存：抓取频繁时不必每次 COUNT(*)

// ---------------------------------------------------------------- 标签与文本工具

const escapeLabel = (value) => String(value)
  .replace(/\\/g, '\\\\')
  .replace(/"/g, '\\"')
  .replace(/\r?\n/g, '\\n');

function labelStr(pairs) {
  const parts = Object.entries(pairs)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const round = (v) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- HTTP 请求计数

const requestCounts = new Map();   // "METHOD\0route" -> number
const errorCounts = new Map();     // "METHOD\0route" -> number

function seriesKey(method, route) {
  return `${String(method || 'GET').toUpperCase()}\u0000${route || '(unknown)'}`;
}

function bump(map, method, route) {
  const key = seriesKey(method, route);
  if (!map.has(key) && map.size >= MAX_SERIES) {
    const other = seriesKey(method, '(other)');
    map.set(other, (map.get(other) || 0) + 1);
    return;
  }
  map.set(key, (map.get(key) || 0) + 1);
}

/** 记录一次请求；route 传路由 pattern（不含真实 id，避免基数爆炸）。 */
export function recordRequest(method, route, { error = false } = {}) {
  bump(requestCounts, method, route);
  if (error) bump(errorCounts, method, route);
}

export function resetHttpMetrics() {
  requestCounts.clear();
  errorCounts.clear();
}

/**
 * 给 app 装请求计数：包装已注册路由的 handler + 包装 app.get/post/... 让后注册的也计数。
 * 只做旁路统计，不改变返回值/异常语义；返回是否安装成功。
 */
export function installHttpMetrics(app) {
  if (!app || typeof app !== 'object') return false;
  if (app.__metricsInstalled) return true;

  const wrapHandler = (handler, method, route) => {
    if (typeof handler !== 'function') return handler;
    if (handler.__metricsWrapped) return handler;
    const wrapped = function wrappedHandler(ctx) {
      let result;
      try {
        result = handler.call(this, ctx);
      } catch (error) {
        recordRequest(method, route, { error: true });
        throw error;
      }
      if (result && typeof result.then === 'function') {
        return result.then(
          (value) => { recordRequest(method, route); return value; },
          (error) => { recordRequest(method, route, { error: true }); throw error; },
        );
      }
      recordRequest(method, route);
      return result;
    };
    Object.defineProperty(wrapped, '__metricsWrapped', { value: true });
    return wrapped;
  };

  // 1) 已经注册进 app.routes 的路由（就地换 handler，dispatch 读的是同一个对象）
  if (Array.isArray(app.routes)) {
    for (const route of app.routes) {
      if (!route || typeof route !== 'object') continue;
      route.handler = wrapHandler(route.handler, route.method, route.pattern);
    }
  }

  // 2) 之后再注册的路由（server.js 里本模块之后还有 register*Routes）
  for (const verb of ['get', 'post', 'put', 'patch', 'delete']) {
    const original = app[verb];
    if (typeof original !== 'function') continue;
    app[verb] = function instrumentedRegister(path, handler) {
      return original.call(this, path, wrapHandler(handler, verb, path));
    };
  }

  Object.defineProperty(app, '__metricsInstalled', { value: true });
  return true;
}

// ---------------------------------------------------------------- DB 行数

let rowsCache = null;   // { at, samples, missing, ok, error }

function collectDbRows() {
  const now = performance.now();
  if (rowsCache && now - rowsCache.at < ROWS_TTL_MS) return rowsCache;

  const next = { at: now, samples: [], missing: [], ok: true, error: null };
  try {
    const existing = new Set(all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
    for (const { table, sqlTable } of TABLES) {
      if (!existing.has(sqlTable)) { next.missing.push(table); continue; }
      const row = all(`SELECT COUNT(*) AS c FROM "${sqlTable.replace(/"/g, '""')}"`)[0];
      next.samples.push({ table, sqlTable, rows: num(row && row.c) });
    }
  } catch (error) {
    next.ok = false;
    next.error = error.message || String(error);
  }
  rowsCache = next;
  return next;
}

// ---------------------------------------------------------------- 磁盘

function collectDisk() {
  try {
    const st = fs.statfsSync(DATA_DIR);
    const bsize = num(st.bsize);
    return {
      ok: true,
      path: DATA_DIR,
      total: num(st.blocks) * bsize,
      free: num(st.bfree) * bsize,
      available: num(st.bavail) * bsize,
    };
  } catch (error) {
    return { ok: false, path: DATA_DIR, error: error.message || String(error) };
  }
}

// ---------------------------------------------------------------- 文本渲染

export function renderMetrics() {
  const out = [];
  const help = (name, type, text) => out.push(`# HELP ${name} ${text}`, `# TYPE ${name} ${type}`);
  const sample = (name, pairs, value) => out.push(`${name}${labelStr(pairs)} ${value}`);

  // 存活与构建信息
  help('factory_up', 'gauge', '1 = 本进程（铭扬漫剧自动化工厂 HTTP 服务）存活。');
  sample('factory_up', {}, 1);

  help('factory_build_info', 'gauge', '进程与运行时版本信息，恒为 1。');
  sample('factory_build_info', {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
  }, 1);

  // 进程级：内存 / uptime / CPU
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  help('process_start_time_seconds', 'gauge', '进程启动时间（Unix 秒）。');
  sample('process_start_time_seconds', {}, round(performance.timeOrigin / 1000));

  help('process_uptime_seconds', 'gauge', '进程运行时长（秒）。');
  sample('process_uptime_seconds', {}, round(process.uptime()));

  help('process_resident_memory_bytes', 'gauge', '进程常驻内存 RSS（字节）。');
  sample('process_resident_memory_bytes', {}, num(mem.rss));

  help('nodejs_heap_size_total_bytes', 'gauge', 'V8 堆已申请总量（字节）。');
  sample('nodejs_heap_size_total_bytes', {}, num(mem.heapTotal));

  help('nodejs_heap_size_used_bytes', 'gauge', 'V8 堆已使用量（字节）。');
  sample('nodejs_heap_size_used_bytes', {}, num(mem.heapUsed));

  help('nodejs_external_memory_bytes', 'gauge', '绑定到 JS 对象的 C++ 对象内存（字节）。');
  sample('nodejs_external_memory_bytes', {}, num(mem.external));

  help('nodejs_array_buffers_bytes', 'gauge', 'ArrayBuffer / TypedArray 占用（字节）。');
  sample('nodejs_array_buffers_bytes', {}, num(mem.arrayBuffers));

  help('process_cpu_user_seconds_total', 'counter', '进程累计用户态 CPU 时间（秒）。');
  sample('process_cpu_user_seconds_total', {}, round(num(cpu.user) / 1e6));

  help('process_cpu_system_seconds_total', 'counter', '进程累计内核态 CPU 时间（秒）。');
  sample('process_cpu_system_seconds_total', {}, round(num(cpu.system) / 1e6));

  help('nodejs_version_info', 'gauge', 'Node.js 运行时版本，恒为 1。');
  sample('nodejs_version_info', { version: process.version }, 1);

  // DB 行数（逻辑表 scripts/episodes/shots/renders/films/orders）
  help('factory_db_rows', 'gauge', '业务表行数（逻辑表名 → 实际 SQL 表名）。');
  const rows = collectDbRows();
  for (const item of rows.samples) {
    sample('factory_db_rows', { table: item.table, sql_table: item.sqlTable }, item.rows);
  }

  help('factory_db_missing_tables', 'gauge', '当前库里缺失的业务表数量（未 migrate 时会 >0）。');
  sample('factory_db_missing_tables', {}, rows.missing.length);

  help('factory_db_collect_ok', 'gauge', '1 = 本次行数采集成功，0 = 采集失败。');
  sample('factory_db_collect_ok', {}, rows.ok ? 1 : 0);

  // 磁盘余量（DATA_DIR 所在卷）
  help('nodejs_disk_total_bytes', 'gauge', '数据目录所在卷总容量（字节）。');
  help('nodejs_disk_free_bytes', 'gauge', '数据目录所在卷空闲容量（字节）。');
  help('nodejs_disk_available_bytes', 'gauge', '数据目录所在卷对当前用户可用容量（字节）。');
  const disk = collectDisk();
  if (disk.ok) {
    sample('nodejs_disk_total_bytes', { path: disk.path }, disk.total);
    sample('nodejs_disk_free_bytes', { path: disk.path }, disk.free);
    sample('nodejs_disk_available_bytes', { path: disk.path }, disk.available);
  }
  help('factory_disk_collect_ok', 'gauge', '1 = 磁盘采集成功，0 = 采集失败。');
  sample('factory_disk_collect_ok', {}, disk.ok ? 1 : 0);

  // HTTP 请求数（由 installHttpMetrics 旁路统计；未安装时只有本端点自身）
  help('factory_http_requests_total', 'counter', '已处理的 HTTP 请求数（按方法 + 路由模板）。');
  const keys = [...requestCounts.keys()].sort();
  for (const key of keys) {
    const [method, route] = key.split('\u0000');
    sample('factory_http_requests_total', { method, route }, requestCounts.get(key));
  }

  help('factory_http_request_errors_total', 'counter', '处理失败（handler 抛错/拒绝）的 HTTP 请求数。');
  for (const key of [...errorCounts.keys()].sort()) {
    const [method, route] = key.split('\u0000');
    sample('factory_http_request_errors_total', { method, route }, errorCounts.get(key));
  }

  return `${out.join('\n')}\n`;
}
