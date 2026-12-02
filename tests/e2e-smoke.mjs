#!/usr/bin/env node
// 端到端冒烟测试（只读）：对运行中的服务逐个 GET 关键接口，逐项判定 PASS / FAIL。
//
// 用法：
//   node tests/e2e-smoke.mjs
//   BASE=http://127.0.0.1:8788 node tests/e2e-smoke.mjs
//   BASE=http://127.0.0.1:9000 node tests/e2e-smoke.mjs   # 指向别的实例
//
// 约定：
//   - 只发 GET，不写库、不启停服务，可在 CI 或开服前直接跑。
//   - 每个请求超时 5s（可用 SMOKE_TIMEOUT_MS 覆盖）。
//   - 任一 FAIL => 退出码 1；全部 PASS / SKIP => 退出码 0。
//   - 订单详情与订单集进度依赖已有订单：库里没有订单时记为 SKIP，不算失败。

const BASE = (process.env.BASE || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS) > 0 ? Number(process.env.SMOKE_TIMEOUT_MS) : 5000;

const results = [];
// 运行期上下文：前一个接口的返回值供后面的接口拼路径。
const ctx = { orderId: null };

function need(cond, message) {
  if (!cond) throw new Error(message);
}

function snippet(text, max = 160) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// 8 项检查。path 可以是函数（依赖 ctx 动态拼接）；validate 返回一句详情，抛错即 FAIL。
const checks = [
  {
    name: '健康检查',
    path: () => '/api/health',
    validate: (body) => {
      need(typeof body.service === 'string' && body.service, '缺 service 字段');
      return `service=${body.service}`;
    },
  },
  {
    name: '后端健康',
    path: () => '/api/health/backends',
    validate: (body) => {
      const backends = ['image', 'video', 'tts'].filter((k) => body[k] && typeof body[k] === 'object');
      need(backends.length > 0, '缺 image/video/tts 后端信息');
      return `backends=${backends.join(',')}`;
    },
  },
  {
    name: '渲染失败归因',
    path: () => '/api/render-ops/digest',
    validate: (body) => {
      need(typeof body.total === 'number', '缺 total 数字字段');
      return `total=${body.total}`;
    },
  },
  {
    name: '孤儿渲染盘点',
    path: () => '/api/maintenance/orphans',
    validate: (body) => {
      need(typeof body.total === 'number', '缺 total 数字字段');
      return `total=${body.total}`;
    },
  },
  {
    name: '剧本列表',
    path: () => '/api/scripts',
    validate: (body) => {
      need(Array.isArray(body.scripts), 'scripts 不是数组');
      return `scripts=${body.scripts.length}`;
    },
  },
  {
    name: '生产订单列表',
    path: () => '/api/production/orders',
    validate: (body) => {
      need(Array.isArray(body.orders), 'orders 不是数组');
      const first = body.orders[0];
      ctx.orderId = first && typeof first.id === 'string' ? first.id : null;
      return `orders=${body.orders.length}${ctx.orderId ? ` first=${ctx.orderId}` : ''}`;
    },
  },
  {
    name: '生产订单详情',
    path: () => (ctx.orderId ? `/api/production/orders/${encodeURIComponent(ctx.orderId)}` : null),
    validate: (body) => {
      need(body.order && body.order.id === ctx.orderId, 'order.id 与请求不一致');
      return `id=${body.order.id}`;
    },
  },
  {
    name: '订单集进度',
    path: () => (ctx.orderId ? `/api/orders/${encodeURIComponent(ctx.orderId)}/episodes` : null),
    validate: (body) => {
      need(Array.isArray(body.episodes), 'episodes 不是数组');
      need(body.orderId === ctx.orderId, 'orderId 与请求不一致');
      return `episodes=${body.episodes.length}`;
    },
  },
];

async function getJson(path) {
  const started = performance.now();
  const res = await fetch(`${BASE}${path}`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - started);
  let body = null;
  let parseError = null;
  try {
    body = JSON.parse(text);
  } catch (e) {
    parseError = e;
  }
  return { status: res.status, text, body, parseError, ms };
}

function describeError(err) {
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return `超时（>${TIMEOUT_MS}ms）`;
  }
  const cause = err && err.cause;
  const code = cause && (cause.code || (Array.isArray(cause.errors) && cause.errors[0] && cause.errors[0].code));
  if (code) return `连接失败（${code}）`;
  if (cause && cause.message) return `连接失败（${snippet(cause.message, 80)}）`;
  return `请求异常：${(err && err.message) || err}`;
}

function report(status, index, name, path, detail) {
  results.push({ status, name, path, detail });
  const tag = status.padEnd(4, ' ');
  const prefix = `${tag} [${index + 1}/${checks.length}] ${name}`;
  console.log(`${prefix.padEnd(34, ' ')} ${path.padEnd(42, ' ')} ${detail}`);
}

async function runOne(check, index) {
  const path = check.path(ctx);
  if (!path) {
    report('SKIP', index, check.name, '（无订单可测）', '跳过：需要先有生产订单');
    return;
  }

  let res;
  try {
    res = await getJson(path);
  } catch (err) {
    report('FAIL', index, check.name, `GET ${path}`, describeError(err));
    return;
  }

  const timing = `${res.status} ${res.ms}ms`;
  try {
    need(res.status === 200, `HTTP ${res.status} body=${snippet(res.text)}`);
    need(!res.parseError, `响应不是 JSON：${snippet(res.text)}`);
    need(res.body && typeof res.body === 'object' && !Array.isArray(res.body), '响应不是 JSON 对象');
    // 本项目接口统一带 ok 信封；没有 ok 字段时以 HTTP 200 为准。
    if (Object.prototype.hasOwnProperty.call(res.body, 'ok')) {
      need(res.body.ok === true, `ok=${JSON.stringify(res.body.ok)}${res.body.error ? ` error=${snippet(res.body.error)}` : ''}`);
    }
    const extra = check.validate ? check.validate(res.body) : '';
    report('PASS', index, check.name, `GET ${path}`, `${timing}${extra ? `  ${extra}` : ''}`);
  } catch (err) {
    report('FAIL', index, check.name, `GET ${path}`, `${timing}  ${err.message}`);
  }
}

async function main() {
  console.log('端到端冒烟测试（只读）');
  console.log(`BASE   ${BASE}`);
  console.log(`超时   ${TIMEOUT_MS}ms/请求，共 ${checks.length} 项`);
  console.log('-'.repeat(110));

  const started = performance.now();
  for (let i = 0; i < checks.length; i += 1) {
    await runOne(checks[i], i);
  }
  const elapsed = ((performance.now() - started) / 1000).toFixed(2);

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const skip = results.filter((r) => r.status === 'SKIP').length;

  console.log('-'.repeat(110));
  console.log(`合计 ${checks.length} 项：PASS ${pass} / FAIL ${fail} / SKIP ${skip}，耗时 ${elapsed}s`);
  if (fail > 0) {
    console.log('失败项：');
    for (const r of results.filter((x) => x.status === 'FAIL')) {
      console.log(`  - ${r.name} ${r.path} -> ${r.detail}`);
    }
    const allNetwork = results.filter((r) => r.status === 'FAIL').every((r) => /超时|连接失败|请求异常/.test(r.detail));
    if (allNetwork) {
      console.log(`提示：${BASE} 连不上。确认服务已启动（npm start，默认 8788），或用 BASE=http://host:port 指定实例。`);
    }
  }
  console.log(`SMOKE_RESULT pass=${pass} fail=${fail} skip=${skip} total=${checks.length}`);
  process.exitCode = fail > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(`冒烟测试自身异常：${(err && err.stack) || err}`);
  process.exitCode = 1;
});
