// 批量审核 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { batchReviewEpisodes, reviewOverviewAll, reviewReportMarkdown } from '../review-tools.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerReviewToolsRoutes(app) {
  app.get('/api/scripts/:id/review-overview', route('读取审核总览失败', async (ctx) => {
    ctx.json(reviewOverviewAll(ctx.params.id));
  }));

  // 审核报告导出：纯文本 Markdown（与 novel-adapt 导出同一写法，绕过 ctx.json）
  app.get('/api/scripts/:id/review-report.md', route('生成审核报告失败', async (ctx) => {
    const body = Buffer.from(reviewReportMarkdown(ctx.params.id), 'utf8');
    ctx.res.writeHead(200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(`review-${ctx.params.id}.md`)}`,
      'content-length': body.length,
    });
    ctx.res.end(body);
  }));

  app.post('/api/scripts/:id/review-episodes', route('批量审核失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(batchReviewEpisodes(ctx.params.id, {
      codes: Array.isArray(body.codes) ? body.codes : [],
      status: body.status || 'approved',
      reviewer: body.reviewer || '',
      note: body.note || '',
      onlyDraft: body.onlyDraft !== false,
      withShots: body.withShots === true,
    }));
  }));
}
