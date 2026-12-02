// 运行指标 HTTP 面（明文层）：GET /api/metrics → Prometheus 文本。
// 采集逻辑全在 src/metrics.js；这里只负责装请求计数 + 按 text/plain 输出。
import { badRequest } from '../http.js';
import {
  installHttpMetrics,
  renderMetrics,
  METRICS_CONTENT_TYPE,
  METRICS_PATH,
} from '../metrics.js';

export function registerMetricsRoutes(app) {
  // 旁路请求计数：包装已有路由 + 之后注册的路由。失败只降级，不影响指标端点本身。
  try {
    installHttpMetrics(app);
  } catch (error) {
    console.warn('[metrics] 请求计数未启用：', error.message || error);
  }

  app.get(METRICS_PATH, async (ctx) => {
    let text;
    try {
      text = renderMetrics();
    } catch (error) {
      throw badRequest(`生成指标失败：${error.message || error}`);
    }
    const body = Buffer.from(text, 'utf8');
    ctx.res.writeHead(200, {
      'content-type': METRICS_CONTENT_TYPE,
      'content-length': body.length,
      'cache-control': 'no-store',
    });
    ctx.res.end(body);
  });
}
