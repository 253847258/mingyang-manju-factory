#!/usr/bin/env node
/**
 * db-index-audit.mjs — 数据库索引体检（只读）
 *
 * 用途：
 *   1. 列出库里的全部表和全部索引（含 SQLite 自动索引）；
 *   2. 检查高频查询条件列是否被某个索引的前导列覆盖；
 *   3. 对缺失的索引打印 CREATE INDEX 建议，供人工评审后执行。
 *
 * 安全边界：
 *   - 使用 node:sqlite 的 DatabaseSync({ readOnly: true }) 打开；
 *   - 再设置 PRAGMA query_only = ON 双保险；
 *   - 只执行 SELECT / 只读 PRAGMA / EXPLAIN QUERY PLAN；
 *   - 建议 SQL 只打印，脚本内没有任何执行 CREATE/INSERT/UPDATE/DELETE 的路径；
 *   - 不启停服务、不改其他文件。
 *
 * 用法：
 *   node scripts/db-index-audit.mjs
 *   node scripts/db-index-audit.mjs --db data/factory.db
 *   node scripts/db-index-audit.mjs --help
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DEFAULT_DB = path.join(ROOT, 'data', 'factory.db');

/**
 * 高频条件列清单：来自 src/ 下真实 SQL 的 WHERE 条件。
 * 这里检查的是“该列能否作为索引前导列”，而不是简单地看它是否出现在某个索引里。
 */
const HOT_COLUMNS = [
  { table: 'shots', column: 'episode_id', why: '按集读分镜（最高频读路径）' },
  { table: 'shots', column: 'script_id', why: '按剧本读全部分镜 / 一致性扫描' },
  { table: 'shot_renders', column: 'shot_id', why: '按镜头取渲染结果' },
  { table: 'shot_renders', column: 'kind', why: 'keyframe / video 类型过滤' },
  { table: 'shot_renders', column: 'status', why: "status='done' 完成态过滤" },
  { table: 'script_episodes', column: 'script_id', why: '按剧本列集' },
  { table: 'script_episodes', column: 'code', why: '(script_id, code) 点查单集' },
  { table: 'cost_ledger', column: 'project_id', why: '按项目汇总花费' },
  { table: 'cost_ledger', column: 'episode_id', why: '按集汇总花费' },
  { table: 'episode_films', column: 'script_id', why: '按剧本取成片' },
  { table: 'episode_films', column: 'code', why: '(script_id, code) 点查成片' },
  { table: 'episode_films', column: 'episode_id', why: '按集取成片 / 计数' },
];

/**
 * 高频查询路径：columns 是等值过滤列，orderBy 是紧随其后的排序列。
 * probe 用于 EXPLAIN QUERY PLAN，仅作计划参考；表很小的时候 SQLite 可能仍选全表扫。
 */
const HOT_PATHS = [
  {
    key: 'shots.by_episode',
    table: 'shots',
    columns: ['episode_id'],
    orderBy: ['idx'],
    indexName: null,
    query: 'WHERE episode_id = ? ORDER BY idx',
    probe: "SELECT id FROM shots WHERE episode_id = '__probe__' ORDER BY idx",
    why: '按集读分镜，并按镜号排序',
  },
  {
    key: 'shots.by_script',
    table: 'shots',
    columns: ['script_id'],
    orderBy: ['episode_id', 'idx'],
    indexName: 'idx_shots_script',
    query: 'WHERE script_id = ? ORDER BY episode_id, idx',
    probe: "SELECT id FROM shots WHERE script_id = '__probe__' ORDER BY episode_id, idx",
    why: '按剧本读全部分镜（一致性检查 / 制片桥接），并按集号、镜号排序',
  },
  {
    key: 'shot_renders.by_shot',
    table: 'shot_renders',
    columns: ['shot_id', 'kind', 'status'],
    orderBy: [],
    indexName: 'idx_shot_renders_shot_status',
    query: "WHERE shot_id = ? AND kind = 'keyframe' AND status = 'done' ORDER BY rowid DESC LIMIT 1",
    probe:
      "SELECT id FROM shot_renders WHERE shot_id = '__probe__' AND kind = 'keyframe' AND status = 'done' ORDER BY rowid DESC LIMIT 1",
    why: '按镜头取最新可用关键帧/视频',
  },
  {
    key: 'shot_renders.by_episode',
    table: 'shot_renders',
    columns: ['episode_id', 'kind', 'status'],
    orderBy: [],
    indexName: 'idx_shot_renders_episode_status',
    query: "WHERE episode_id = ? AND kind = 'keyframe' AND status = 'done'",
    probe:
      "SELECT COUNT(DISTINCT shot_id) FROM shot_renders WHERE episode_id = '__probe__' AND kind = 'keyframe' AND status = 'done'",
    why: '按集统计已完成的关键帧/视频',
  },
  {
    key: 'script_episodes.by_script',
    table: 'script_episodes',
    columns: ['script_id'],
    orderBy: ['season', 'episode'],
    indexName: null,
    query: 'WHERE script_id = ? ORDER BY season, episode',
    probe: "SELECT id FROM script_episodes WHERE script_id = '__probe__' ORDER BY season, episode",
    why: '按剧本列集',
  },
  {
    key: 'script_episodes.by_code',
    table: 'script_episodes',
    columns: ['script_id', 'code'],
    orderBy: [],
    indexName: 'idx_episodes_script_code',
    query: 'WHERE script_id = ? AND code = ?',
    probe: "SELECT id FROM script_episodes WHERE script_id = '__probe__' AND code = '__probe__'",
    why: '(script_id, code) 点查单集（gate / 开单 / 审稿高频）',
  },
  {
    key: 'cost_ledger.by_project',
    table: 'cost_ledger',
    columns: ['project_id'],
    orderBy: [],
    indexName: null,
    query: 'WHERE project_id = ?',
    probe: "SELECT COALESCE(SUM(amount), 0) FROM cost_ledger WHERE project_id = '__probe__'",
    why: '按项目汇总花费',
  },
  {
    key: 'cost_ledger.by_episode',
    table: 'cost_ledger',
    columns: ['episode_id'],
    orderBy: [],
    indexName: 'idx_cost_ledger_episode',
    query: 'WHERE episode_id = ?',
    probe: "SELECT COALESCE(SUM(amount), 0) FROM cost_ledger WHERE episode_id = '__probe__'",
    why: '按集汇总花费（order-quote 直接按 episode_id 查询）',
  },
  {
    key: 'episode_films.by_script_code',
    table: 'episode_films',
    columns: ['script_id', 'code'],
    orderBy: [],
    indexName: null,
    query: 'WHERE script_id = ? AND code = ? ORDER BY rowid DESC LIMIT 1',
    probe:
      "SELECT id FROM episode_films WHERE script_id = '__probe__' AND code = '__probe__' ORDER BY rowid DESC LIMIT 1",
    why: '按剧本 + 集号取成片',
  },
  {
    key: 'episode_films.by_episode',
    table: 'episode_films',
    columns: ['episode_id'],
    orderBy: [],
    indexName: 'idx_episode_films_episode',
    query: 'WHERE episode_id = ? ORDER BY rowid DESC LIMIT 1',
    probe:
      "SELECT id FROM episode_films WHERE episode_id = '__probe__' ORDER BY rowid DESC LIMIT 1",
    why: '按集取最新成片 / 计数（去重、开单控制台）',
  },
];

const LOW_VALUE_COLUMN_NAME = /(^|_)(status|state|kind|type|flag)$/i;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printHelp() {
  console.log(`数据库索引体检（只读）

用法:
  node scripts/db-index-audit.mjs [--db <数据库路径>]

选项:
  --db <path>   指定 SQLite 数据库，默认 data/factory.db
  -h, --help    显示本帮助

说明:
  1. 以 readOnly 模式打开，并设置 PRAGMA query_only = ON；
  2. 只读表/索引结构、统计行数与选择性、执行 EXPLAIN QUERY PLAN；
  3. 只打印建议的 CREATE INDEX，不执行任何写操作。`);
}

function parseArgs(argv) {
  const out = { db: process.env.FACTORY_DB || DEFAULT_DB, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--db') {
      const value = argv[i + 1];
      if (!value) throw new Error('--db 缺少路径');
      out.db = value;
      i += 1;
    } else if (arg.startsWith('--db=')) {
      const value = arg.slice('--db='.length);
      if (!value) throw new Error('--db 缺少路径');
      out.db = value;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 格式化工具（中英文混排按显示宽度对齐）
// ---------------------------------------------------------------------------

function displayWidth(value) {
  const text = String(value ?? '');
  let width = 0;
  for (const char of text) {
    const cp = char.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      cp >= 0x1f300;
    width += wide ? 2 : 1;
  }
  return width;
}

function padRight(value, width) {
  return String(value ?? '') + ' '.repeat(Math.max(0, width - displayWidth(value)));
}

function padLeft(value, width) {
  return ' '.repeat(Math.max(0, width - displayWidth(value))) + String(value ?? '');
}

function renderTable(headers, rows, align = []) {
  const widths = headers.map((header, index) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index]))),
  );
  const renderRow = (cells) =>
    cells
      .map((cell, index) => (align[index] === 'right' ? padLeft(cell, widths[index]) : padRight(cell, widths[index])))
      .join('  ')
      .trimEnd();
  return [
    renderRow(headers),
    renderRow(widths.map((width) => '-'.repeat(width))),
    ...rows.map(renderRow),
  ].join('\n');
}

function sqlIdent(name) {
  const text = String(name);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

function percent(value) {
  return `${Math.round(value * 100)}%`;
}

// ---------------------------------------------------------------------------
// 只读连接与结构读取
// ---------------------------------------------------------------------------

function openReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`数据库不存在: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA query_only = ON');
  const queryOnlyRow = db.prepare('PRAGMA query_only').get();
  const queryOnly = Number(queryOnlyRow?.query_only ?? 0);
  if (queryOnly !== 1) {
    throw new Error('PRAGMA query_only 未能置为 1，拒绝继续（防止误写）');
  }
  return db;
}

function readSchema(db) {
  const tables = db
    .prepare(
      `SELECT name, sql
         FROM sqlite_master
        WHERE type = 'table' AND name NOT GLOB 'sqlite_*'
        ORDER BY name COLLATE NOCASE`,
    )
    .all();

  for (const table of tables) {
    try {
      table.rows = db.prepare(`SELECT COUNT(*) AS n FROM ${sqlIdent(table.name)}`).get().n;
    } catch (error) {
      table.rows = null;
      table.rowError = error.message;
    }
  }

  const indexRows = db
    .prepare(
      `SELECT name, tbl_name AS table_name, sql
         FROM sqlite_master
        WHERE type = 'index'
        ORDER BY tbl_name COLLATE NOCASE, name COLLATE NOCASE`,
    )
    .all();

  const indexes = [];
  for (const row of indexRows) {
    const meta = db
      .prepare('SELECT * FROM pragma_index_list(?)')
      .all(row.table_name)
      .find((candidate) => candidate.name === row.name);
    if (!meta) continue;

    let columns = [];
    try {
      columns = db
        .prepare('SELECT seqno, cid, name FROM pragma_index_info(?) ORDER BY seqno')
        .all(row.name)
        .map((column) => column.name ?? '<expr>');
    } catch {
      columns = [];
    }

    indexes.push({
      name: row.name,
      table: row.table_name,
      sql: row.sql,
      unique: Number(meta.unique) === 1,
      origin: meta.origin,
      partial: Number(meta.partial) === 1,
      columns,
    });
  }

  return { tables, indexes };
}

// ---------------------------------------------------------------------------
// 列统计与路径分析
// ---------------------------------------------------------------------------

function createStatsReader(db, tables) {
  const rowCounts = new Map(tables.map((table) => [table.name, table.rows]));
  const columnCache = new Map();
  const statsCache = new Map();

  function tableColumns(table) {
    if (!columnCache.has(table)) {
      try {
        columnCache.set(
          table,
          db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((row) => row.name),
        );
      } catch {
        columnCache.set(table, []);
      }
    }
    return columnCache.get(table);
  }

  function columnStats(table, column) {
    const key = `${table}\u0000${column}`;
    if (statsCache.has(key)) return statsCache.get(key);

    if (!rowCounts.has(table)) {
      const missing = { exists: false, reason: `表 ${table} 不存在` };
      statsCache.set(key, missing);
      return missing;
    }
    if (!tableColumns(table).includes(column)) {
      const missing = { exists: false, reason: `列 ${table}.${column} 不存在` };
      statsCache.set(key, missing);
      return missing;
    }

    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS distinct_n,
                  COALESCE(MAX(c), 0) AS max_bucket,
                  COALESCE(SUM(c), 0) AS non_null
             FROM (
               SELECT COUNT(*) AS c
                 FROM ${sqlIdent(table)}
                WHERE ${sqlIdent(column)} IS NOT NULL
                GROUP BY ${sqlIdent(column)}
             )`,
        )
        .get();
      const total = rowCounts.get(table) ?? 0;
      const nonNull = row.non_null ?? 0;
      const stats = {
        exists: true,
        total,
        distinct: row.distinct_n ?? 0,
        maxBucket: row.max_bucket ?? 0,
        nonNull,
        maxShare: nonNull > 0 ? (row.max_bucket ?? 0) / nonNull : 0,
      };
      statsCache.set(key, stats);
      return stats;
    } catch (error) {
      const failed = { exists: false, reason: error.message };
      statsCache.set(key, failed);
      return failed;
    }
  }

  return { columnStats, rowCounts };
}

function sameSet(left, right) {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

function analyzePath(pathSpec, indexes, statsReader) {
  for (const column of pathSpec.columns) {
    const stats = statsReader.columnStats(pathSpec.table, column);
    if (!stats.exists) {
      return { state: 'unknown', reason: stats.reason };
    }
  }

  const candidates = indexes.filter(
    (index) => index.table === pathSpec.table && !index.partial && index.columns.length > 0,
  );

  let full = null;
  let fullWithoutOrder = null;
  let partial = null;

  for (const index of candidates) {
    const indexColumns = index.columns;
    const required = pathSpec.columns;

    if (indexColumns.length >= required.length && sameSet(indexColumns.slice(0, required.length), required)) {
      let orderOk = true;
      if (pathSpec.orderBy.length > 0) {
        const tail = indexColumns.slice(required.length);
        orderOk = pathSpec.orderBy.every((column, position) => tail[position] === column);
      }
      if (orderOk && !full) {
        full = { index, orderOk: true };
      } else if (!orderOk && !fullWithoutOrder) {
        fullWithoutOrder = { index, orderOk: false };
      }
      continue;
    }

    for (let k = Math.min(indexColumns.length, required.length - 1); k >= 1; k -= 1) {
      if (sameSet(indexColumns.slice(0, k), required.slice(0, k))) {
        if (!partial || k > partial.k) {
          partial = {
            index,
            k,
            covered: indexColumns.slice(0, k),
            missing: required.slice(k),
          };
        }
        break;
      }
    }
  }

  if (full) return { state: 'covered', ...full };
  if (fullWithoutOrder) return { state: 'covered_no_order', ...fullWithoutOrder };
  if (partial) return { state: 'partial', ...partial };
  return { state: 'missing' };
}

function isLowValueColumn(table, column, statsReader) {
  if (!LOW_VALUE_COLUMN_NAME.test(column)) return false;
  const stats = statsReader.columnStats(table, column);
  return stats.exists && stats.distinct <= 8;
}

function suggestionColumns(pathSpec) {
  const columns = [...pathSpec.columns];
  for (const column of pathSpec.orderBy) {
    if (!columns.includes(column)) columns.push(column);
  }
  return columns;
}

function describeAnalysis(analysis) {
  if (analysis.state === 'covered') {
    return `命中 ${analysis.index.name}(${analysis.index.columns.join(', ')})`;
  }
  if (analysis.state === 'covered_no_order') {
    return `过滤命中 ${analysis.index.name}，但 ORDER BY 仍需临时排序`;
  }
  if (analysis.state === 'partial') {
    return `前缀命中 ${analysis.index.name} 前 ${analysis.k} 列 (${analysis.covered.join(', ')})，未覆盖 ${analysis.missing.join(', ')}`;
  }
  if (analysis.state === 'missing') {
    return '无索引以该过滤列打头';
  }
  return analysis.reason || '未知';
}

function describeLowValue(table, columns, statsReader) {
  return columns
    .map((column) => {
      const stats = statsReader.columnStats(table, column);
      return `${column} 仅 ${stats.distinct} 个取值（最大占比 ${percent(stats.maxShare)}）`;
    })
    .join('；');
}

function decideSuggestion(pathSpec, analysis, statsReader) {
  if (!pathSpec.indexName) return { action: 'none' };
  if (analysis.state === 'unknown') return { action: 'skip', reason: analysis.reason };
  if (analysis.state === 'covered') return { action: 'none' };

  if (analysis.state === 'covered_no_order') {
    return {
      action: 'suggest',
      columns: suggestionColumns(pathSpec),
      reason: `现有 ${analysis.index.name} 覆盖过滤列，但不满足 ORDER BY ${pathSpec.orderBy.join(', ')}`,
    };
  }

  if (analysis.state === 'partial') {
    const lowValue = analysis.missing.filter((column) =>
      isLowValueColumn(pathSpec.table, column, statsReader),
    );
    if (lowValue.length === analysis.missing.length) {
      return {
        action: 'skip',
        reason: `未覆盖列 ${describeLowValue(pathSpec.table, analysis.missing, statsReader)}，前缀索引已足够收窄，不单独建`,
      };
    }
    return {
      action: 'suggest',
      columns: suggestionColumns(pathSpec),
      reason: `现有 ${analysis.index.name} 只覆盖前 ${analysis.k} 列 (${analysis.covered.join(', ')})，${analysis.missing.join(', ')} 需回表过滤`,
    };
  }

  if (analysis.state === 'missing') {
    const allLowValue = pathSpec.columns.every((column) =>
      isLowValueColumn(pathSpec.table, column, statsReader),
    );
    if (allLowValue) {
      return {
        action: 'skip',
        reason: `过滤列 ${describeLowValue(pathSpec.table, pathSpec.columns, statsReader)}，单独索引收益低`,
      };
    }
    return {
      action: 'suggest',
      columns: suggestionColumns(pathSpec),
      reason: '没有索引以该过滤列打头',
    };
  }

  return { action: 'none' };
}

function explainPlan(db, probe) {
  try {
    return db
      .prepare(`EXPLAIN QUERY PLAN ${probe}`)
      .all()
      .map((row) => row.detail)
      .join(' | ');
  } catch (error) {
    return `EXPLAIN 失败: ${error.message}`;
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误: ${error.message}`);
    console.error('用 --help 查看用法。');
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    printHelp();
    return;
  }

  const dbPath = path.resolve(process.cwd(), args.db);
  let db;
  try {
    db = openReadOnly(dbPath);
  } catch (error) {
    console.error(`无法只读打开数据库: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  try {
    const originalStat = fs.statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? 'unknown';
    const { tables, indexes } = readSchema(db);
    const { columnStats } = createStatsReader(db, tables);

    const indexNames = new Set(indexes.map((index) => index.name.toLowerCase()));
    const explicitCount = indexes.filter((index) => index.origin === 'c').length;
    const autoCount = indexes.length - explicitCount;
    const tableMap = new Map(tables.map((table) => [table.name, table]));

    const audits = HOT_PATHS.map((pathSpec) => {
      const analysis = analyzePath(pathSpec, indexes, { columnStats });
      const decision = decideSuggestion(pathSpec, analysis, { columnStats });
      const plan = explainPlan(db, pathSpec.probe);
      return { pathSpec, analysis, decision, plan };
    });

    const suggestions = [];
    const usedNames = new Set(indexNames);
    for (const audit of audits) {
      if (audit.decision.action !== 'suggest') continue;
      let name = audit.pathSpec.indexName;
      let suffix = 1;
      while (usedNames.has(name.toLowerCase())) {
        suffix += 1;
        name = `${audit.pathSpec.indexName}_${suffix}`;
      }
      usedNames.add(name.toLowerCase());
      suggestions.push({
        ...audit,
        indexName: name,
        sql: `CREATE INDEX IF NOT EXISTS ${sqlIdent(name)} ON ${sqlIdent(
          audit.pathSpec.table,
        )}(${audit.decision.columns.map(sqlIdent).join(', ')});`,
      });
    }

    const lines = [];
    lines.push('数据库索引体检（只读）');
    lines.push('='.repeat(78));
    lines.push(`数据库    : ${dbPath}`);
    lines.push(`连接      : readOnly=true, query_only=1, journal_mode=${journalMode}`);
    lines.push(`SQLite    : ${sqliteVersion}（node:sqlite）`);
    lines.push(
      `主库大小  : ${(originalStat.size / 1024 / 1024).toFixed(2)} MB${
        walSize > 0 ? `，WAL ${(walSize / 1024 / 1024).toFixed(2)} MB` : ''
      }`,
    );
    lines.push(`生成时间  : ${new Date().toISOString()}`);
    lines.push('');
    lines.push('说明：本脚本只读运行，只打印建议 SQL，不执行任何 CREATE/INSERT/UPDATE/DELETE。');
    lines.push('');

    // 一、表清单 -------------------------------------------------------------
    lines.push(`一、表清单（${tables.length} 张）`);
    const tableRows = tables.map((table) => {
      const tableIndexes = indexes.filter((index) => index.table === table.name);
      const explicit = tableIndexes.filter((index) => index.origin === 'c').length;
      const auto = tableIndexes.length - explicit;
      return [
        table.name,
        table.rows === null ? '?' : String(table.rows),
        String(explicit),
        String(auto),
      ];
    });
    lines.push(
      renderTable(['表名', '行数', '显式索引', '自动索引'], tableRows, [
        'left',
        'right',
        'right',
        'right',
      ]),
    );
    for (const table of tables) {
      if (table.rows === null) {
        lines.push(`注: ${table.name} 行数读取失败：${table.rowError}`);
      }
    }

    // 二、索引清单 -----------------------------------------------------------
    lines.push('');
    lines.push(
      `二、索引清单（共 ${indexes.length} 个：显式 ${explicitCount} / 自动 ${autoCount}）`,
    );
    const indexNameWidth = Math.max(
      12,
      ...indexes.map((index) => displayWidth(index.name)),
    );
    const indexColumnWidth = Math.max(
      16,
      ...indexes.map((index) =>
        displayWidth(index.columns.length > 0 ? `(${index.columns.join(', ')})` : '(未知列)'),
      ),
    );
    for (const table of tables) {
      const tableIndexes = indexes.filter((index) => index.table === table.name);
      lines.push(`  ${table.name}`);
      if (tableIndexes.length === 0) {
        lines.push('    (无索引)');
        continue;
      }
      for (const index of tableIndexes) {
        const originTag =
          index.origin === 'c'
            ? index.unique
              ? '显式·UNIQUE'
              : '显式·普通'
            : index.origin === 'pk'
              ? '自动·PK'
              : '自动·UNIQUE';
        const columnText = index.columns.length > 0 ? `(${index.columns.join(', ')})` : '(未知列)';
        lines.push(
          `    ${padRight(index.name, indexNameWidth)} ${padRight(
            columnText,
            indexColumnWidth,
          )} ${originTag}${index.partial ? '·partial' : ''}`,
        );
      }
    }
    const orphanIndexes = indexes.filter((index) => !tableMap.has(index.table));
    if (orphanIndexes.length > 0) {
      lines.push('  (其余索引所属表不在表清单中)');
      for (const index of orphanIndexes) {
        lines.push(`    ${index.name} 表=${index.table}`);
      }
    }

    // 三、高频条件列 ---------------------------------------------------------
    lines.push('');
    lines.push('三、高频条件列覆盖（以索引前导列为准）');
    const columnRows = HOT_COLUMNS.map(({ table, column }) => {
      const hits = indexes.filter(
        (index) => index.table === table && index.columns.includes(column),
      );
      const leading = hits.filter((index) => index.columns[0] === column);
      const nonLeading = hits.filter((index) => index.columns[0] !== column);
      const positions = [
        ...leading.map((index) => `${index.name} #1`),
        ...nonLeading.map((index) => {
          const position = index.columns.indexOf(column) + 1;
          const prefix = index.columns.slice(0, position - 1).join('+');
          return `${index.name} #${position}${prefix ? ` (前置 ${prefix})` : ''}`;
        }),
      ].join('; ');

      let verdict;
      if (leading.length > 0) {
        verdict = '可单独定位';
      } else if (nonLeading.length > 0) {
        verdict = '仅组合可用';
      } else {
        const stats = columnStats(table, column);
        if (stats.exists && isLowValueColumn(table, column, { columnStats })) {
          verdict = `无索引（${stats.distinct} 个取值，最大占比 ${percent(
            stats.maxShare,
          )}，低选择性）`;
        } else {
          verdict = '无索引（建议补）';
        }
      }
      return [`${table}.${column}`, positions || '-', verdict];
    });
    lines.push(renderTable(['表.列', '索引位置', '结论'], columnRows));

    // 四、高频查询路径 -------------------------------------------------------
    lines.push('');
    lines.push('四、高频查询路径与执行计划（EXPLAIN QUERY PLAN，只读）');
    lines.push('    注: 执行计划只是当前数据量下的代价估算；小表可能仍选全表扫，索引结论以“前导列是否匹配”为准。');
    for (const audit of audits) {
      const { pathSpec, analysis, decision, plan } = audit;
      const marker =
        analysis.state === 'covered'
          ? '[OK]     '
          : analysis.state === 'covered_no_order'
            ? '[SORT]   '
            : analysis.state === 'partial'
              ? '[PARTIAL]'
              : analysis.state === 'missing'
                ? decision.action === 'skip'
                  ? '[SKIP]   '
                  : '[MISS]   '
                : '[SKIP]   ';
      lines.push('');
      lines.push(`  ${marker} ${pathSpec.key}  (${pathSpec.table}: ${pathSpec.columns.join(', ')})`);
      lines.push(`             查询: ${pathSpec.query}`);
      lines.push(`             现状: ${describeAnalysis(analysis)}`);
      if (decision.action === 'suggest') {
        lines.push(`             结论: 建议建索引 (${decision.columns.join(', ')})`);
      } else if (decision.action === 'skip') {
        lines.push(`             结论: 不建索引 —— ${decision.reason}`);
      } else if (analysis.state === 'covered') {
        lines.push('             结论: 已有索引覆盖，无需新增');
      }
      lines.push(`             计划: ${plan}`);
      if (analysis.state === 'covered' && plan.includes('TEMP B-TREE')) {
        lines.push('             备注: 过滤已命中索引；ORDER BY 仍需临时排序（点查命中行数少时成本可忽略）');
      }
    }

    // 五、建议 SQL -----------------------------------------------------------
    lines.push('');
    lines.push('');
    lines.push(`五、建议的 CREATE INDEX（${suggestions.length} 条，仅打印，不执行）`);
    if (suggestions.length === 0) {
      lines.push('  （无）');
    }
    for (const [index, suggestion] of suggestions.entries()) {
      const table = tableMap.get(suggestion.pathSpec.table);
      lines.push('');
      lines.push(`  -- ${index + 1}) ${suggestion.pathSpec.key}：${suggestion.pathSpec.why}`);
      lines.push(`  --    现状: ${suggestion.decision.reason}`);
      lines.push(`  --    计划: ${suggestion.plan}`);
      lines.push(
        `  --    规模: ${table?.rows ?? '?'} 行；建议列: ${suggestion.decision.columns.join(', ')}`,
      );
      lines.push(`  ${suggestion.sql}`);
    }

    // 六、结论 ---------------------------------------------------------------
    const coveredCount = audits.filter((audit) => audit.analysis.state === 'covered').length;
    const partialCount = audits.filter((audit) => audit.analysis.state === 'partial').length;
    const partialSuggested = audits.filter(
      (audit) => audit.analysis.state === 'partial' && audit.decision.action === 'suggest',
    ).length;
    const partialSkipped = audits.filter(
      (audit) => audit.analysis.state === 'partial' && audit.decision.action === 'skip',
    ).length;
    const missingCount = audits.filter(
      (audit) => audit.analysis.state === 'missing' || audit.analysis.state === 'covered_no_order',
    ).length;
    const skippedCount = audits.filter((audit) => audit.decision.action === 'skip').length;

    lines.push('');
    lines.push('');
    lines.push('六、结论');
    lines.push(
      `  表 ${tables.length} 张；索引 ${indexes.length} 个（显式 ${explicitCount} / 自动 ${autoCount}）。`,
    );
    lines.push(
      `  高频路径 ${audits.length} 条：覆盖 ${coveredCount}，部分覆盖 ${partialCount}（其中 ${partialSuggested} 条建议补、${partialSkipped} 条跳过），缺失/需关注 ${missingCount}；建议索引 ${suggestions.length} 条，跳过 ${skippedCount} 条。`,
    );
    if (suggestions.length > 0) {
      lines.push('  建议索引:');
      for (const suggestion of suggestions) {
        lines.push(
          `    - ${suggestion.indexName} ON ${suggestion.pathSpec.table}(${suggestion.decision.columns.join(
            ', ',
          )})`,
        );
      }
    }
    lines.push('');
    lines.push('  只读证明: readOnly=true + PRAGMA query_only=1；未执行任何写操作，未改库、未启停服务。');
    lines.push('  若评审通过，请先备份数据库，再在维护窗口逐条执行上面的 CREATE INDEX。');

    console.log(lines.join('\n'));
  } finally {
    db.close();
  }
}

main();
