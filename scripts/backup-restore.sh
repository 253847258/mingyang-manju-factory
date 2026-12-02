#!/usr/bin/env bash
# 数据库备份 / 恢复 / 校验（SQLite 在线备份 + sha256 + 保留策略）
#
# 为什么不用 cp：
#   库是 WAL 模式，服务在跑时直接 cp 可能拿到「主库 + 半个 WAL」的撕裂副本。
#   本脚本统一走 sqlite3 `.backup`（SQLite 在线备份 API），保证单文件一致快照。
#
# 为什么恢复要先停服务：
#   1) 运行中的进程还握着旧 inode，替换路径后它会继续写已经「被换掉」的库，改动全部丢失；
#   2) 旧库残留的 -wal/-shm 会被新库重放，等于把旧事务混进恢复后的数据里。
#   本脚本**绝不 kill 任何进程**（沿用仓库 safe-restart.sh 的规矩），只检测端口并提示人工停。
#
# 用法：
#   ./scripts/backup-restore.sh backup   [--label 说明]    # 在线备份 + sha256 + 按保留策略清理
#   ./scripts/backup-restore.sh list                       # 列出备份（含恢复前快照）
#   ./scripts/backup-restore.sh verify   [<文件>|--all]    # 校验 sha256 + integrity_check
#   ./scripts/backup-restore.sh restore  [<文件>|latest] --yes [--force] [--allow-no-sha]
#
#   restore 默认是 dry-run：只打印计划；加 --yes 才真正动手。
#   服务仍在监听时 restore 会拒绝执行（--force 可越过，风险自负）。
#   每次 restore 都会先把**当前库**另存为 data/backups/pre-restore-<时间戳>.db，
#   并把当前主库/-wal/-shm 改名留档到 pre-restore-<时间戳>.orig/，失败会自动放回。
#
# 可覆盖的环境变量：
#   FACTORY_DATA_DIR / FACTORY_DB   数据目录 / 库文件（与 src/db.core.js 同口径）
#   DB / BACKUP_DIR / PREFIX        直接指定库、备份目录、文件名前缀
#   KEEP                            常规备份保留份数（默认 14，0 = 不清理）
#   PORT                            服务端口（默认 8788，用于恢复前检测）
#
# 退出码：0 = 成功；1 = 校验/执行失败；2 = 用法错误
set -euo pipefail

SCRIPT_DIR=$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -P "$SCRIPT_DIR/.." && pwd -P)

DATA_DIR=${FACTORY_DATA_DIR:-$ROOT/data}
DB=${DB:-${FACTORY_DB:-$DATA_DIR/factory.db}}
BACKUP_DIR=${BACKUP_DIR:-$DATA_DIR/backups}
PREFIX=${PREFIX:-factory}
KEEP=${KEEP:-14}
PORT=${PORT:-8788}
OS=$(uname -s)

case "$DATA_DIR" in /*) ;; *) DATA_DIR="$ROOT/$DATA_DIR" ;; esac
case "$DB" in /*) ;; *) DB="$ROOT/$DB" ;; esac
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR="$ROOT/$BACKUP_DIR" ;; esac
DB_DIR=$(dirname "$DB")

TMP_FILE=""
LOCK_HELD=0
ORIG_DIR=""

# ---------- 输出 ----------
info() { printf '  %s\n' "$*"; }
ok()   { printf '✓ %s\n' "$*"; }
warn() { printf '⚠ %s\n' "$*" >&2; }
die()  { printf '✗ %s\n' "$1" >&2; exit "${2:-1}"; }

usage() {
  sed -n '13,30p' "$0" | sed 's/^# \{0,1\}//'
}

# ---------- 基础工具 ----------
now_ts() { date +%Y%m%d-%H%M%S; }

human_size() {
  awk -v b="$1" 'BEGIN{split("B KB MB GB TB",u," ");i=1;while(b>=1024&&i<5){b/=1024;i++}printf (i==1?"%d %s":"%.1f %s"),b,u[i]}'
}

stat_size() {
  if [ "$OS" = "Darwin" ]; then stat -f%z "$1"; else stat -c%s "$1"; fi
}

stat_mtime() {
  if [ "$OS" = "Darwin" ]; then
    stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' "$1"
  else
    stat -c '%y' "$1" | cut -c1-19
  fi
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    return 1
  fi
}

abs_path() {
  local p=$1 d
  d=$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P) || return 1
  printf '%s/%s\n' "$d" "$(basename "$p")"
}

resolve_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *)  printf '%s/%s\n' "$ROOT" "$1" ;;
  esac
}

free_kb() {
  df -Pk "$1" 2>/dev/null | awk 'NR==2 {print $4}'
}

# ---------- 锁：防并发备份/恢复互相踩 ----------
acquire_lock() {
  local lock="$BACKUP_DIR/.lock" pid
  mkdir -p "$BACKUP_DIR"
  if mkdir "$lock" 2>/dev/null; then
    printf '%s\n' "$$" > "$lock/pid"
    LOCK_HELD=1
    return 0
  fi
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    die "已有备份/恢复任务在跑（PID ${pid}，锁 ${lock}）；确认无进程后可删除该目录重试"
  fi
  warn "发现残留锁（PID ${pid:-未知} 已不存在），接手继续"
  rm -rf "$lock"
  mkdir "$lock" || die "无法创建锁目录：$lock"
  printf '%s\n' "$$" > "$lock/pid"
  LOCK_HELD=1
}

release_lock() {
  [ "$LOCK_HELD" -eq 1 ] || return 0
  rm -rf "$BACKUP_DIR/.lock"
  LOCK_HELD=0
}

cleanup_tmp() {
  [ -n "$TMP_FILE" ] && rm -f "$TMP_FILE"
  TMP_FILE=""
}

# ---------- sqlite ----------
require_sqlite() {
  command -v sqlite3 >/dev/null 2>&1 || die "找不到 sqlite3（macOS 自带；Linux 装 sqlite3 包）"
}

sqlite_backup() {
  local src=$1 dst=$2
  case "$dst" in *"'"*) warn "路径含单引号，sqlite3 .backup 无法安全引用：$dst"; return 1 ;; esac
  rm -f "$dst"
  if ! sqlite3 "$src" "PRAGMA busy_timeout=5000;" ".backup '$dst'" >/dev/null; then
    rm -f "$dst"
    return 1
  fi
  [ -s "$dst" ] || { rm -f "$dst"; return 1; }
  return 0
}

# 备份文件是单文件快照，没有配套 -wal/-shm，按 immutable 只读打开最稳。
# （直接用 -readonly 打开 WAL 头的库时，sqlite 可能因无法建 -shm 而报
#   "unable to open database file"；immutable=1 明确告知「这个文件不会变」。）
uri_of() {
  local p=$1
  p=${p//\%/%25}
  p=${p//\?/%3F}
  p=${p//\#/%23}
  printf 'file:%s?immutable=1' "$p"
}

# sqlite_ro <文件> <SQL> [immutable]   immutable=1 用于备份快照；0 用于在用库（要看见 WAL）
sqlite_ro() {
  local f=$1 sql=$2 imm=${3:-1}
  if [ "$imm" -eq 1 ]; then
    sqlite3 -readonly "$(uri_of "$f")" "$sql"
  else
    sqlite3 "$f" ".timeout 5000" "PRAGMA query_only=1;" "$sql"
  fi
}

integrity_ok() {
  local f=$1 imm=${2:-1} out
  [ -f "$f" ] && [ -s "$f" ] || return 1
  [ "$(head -c 15 "$f" 2>/dev/null)" = "SQLite format 3" ] || return 1
  out=$(sqlite_ro "$f" "PRAGMA integrity_check;" "$imm" 2>/dev/null) || return 1
  [ "$out" = "ok" ]
}

table_count() {
  sqlite_ro "$1" "SELECT count(*) FROM sqlite_master WHERE type='table';" "${2:-1}" 2>/dev/null || printf '0\n'
}

write_sha() {
  local f=$1 hash
  hash=$(sha256_of "$f") || die "计算 sha256 失败（缺 shasum/sha256sum）"
  printf '%s  %s\n' "$hash" "$(basename "$f")" > "$f.sha256"
  printf '%s\n' "$hash"
}

# verify_backup <file> [quiet] [allow_no_sha]
verify_backup() {
  local f=$1 quiet=${2:-0} allow_no_sha=${3:-0}
  local base exp act state tables

  base=$(basename "$f")
  if [ ! -f "$f" ]; then
    [ "$quiet" -eq 1 ] || warn "✗ ${base}：文件不存在"
    return 1
  fi
  if [ ! -s "$f" ]; then
    [ "$quiet" -eq 1 ] || warn "✗ ${base}：空文件"
    return 1
  fi

  if [ -f "$f.sha256" ]; then
    exp=$(awk 'NF {print $1; exit}' "$f.sha256")
    act=$(sha256_of "$f" || true)
    if [ -z "$exp" ] || [ "$exp" != "$act" ]; then
      [ "$quiet" -eq 1 ] || warn "✗ ${base}：sha256 不符（期望 ${exp:-空}，实际 ${act:-空}）"
      return 1
    fi
    state="sha256 ok"
  elif [ "$allow_no_sha" -eq 1 ]; then
    [ "$quiet" -eq 1 ] || warn "⚠ ${base}：缺少 .sha256，仅做完整性校验"
    state="无 sha256"
  else
    [ "$quiet" -eq 1 ] || warn "✗ ${base}：缺少校验文件 $base.sha256"
    return 1
  fi

  if ! integrity_ok "$f"; then
    [ "$quiet" -eq 1 ] || warn "✗ ${base}：sqlite integrity_check 未通过"
    return 1
  fi

  tables=$(table_count "$f")
  if [ "${tables:-0}" -le 0 ]; then
    [ "$quiet" -eq 1 ] || warn "✗ ${base}：库里没有任何表，疑似空壳"
    return 1
  fi

  [ "$quiet" -eq 1 ] || ok "$base  $state  表 $tables  大小 $(human_size "$(stat_size "$f")")"
  return 0
}

# ---------- 服务检测（只提示，不 kill）----------
service_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | sort -u || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true
  fi
}

print_stop_steps() {
  local pids=$1
  cat <<EOF
  恢复前必须先停服务（本脚本不会 kill 进程）：
    1) 查看监听 PID：
         lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t
    2) 优雅停止（先在服务终端 Ctrl-C；不行再按 PID）：
         kill <PID>        # 不要用 -9，避免队列写一半
    3) 确认端口空闲（应无输出）：
         lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t
    4) 重新执行：
         ./scripts/backup-restore.sh restore <备份文件> --yes
EOF
  if [ -n "$pids" ]; then
    printf '  当前占用端口 %s 的 PID：%s\n' "$PORT" "$(printf '%s' "$pids" | tr '\n' ' ')"
  fi
}

# ---------- 保留策略 ----------
prune_backups() {
  local keep=$1 n=0 f
  [ "$keep" -gt 0 ] 2>/dev/null || { info "保留策略：KEEP=${keep}，跳过清理"; return 0; }
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    if [ "$n" -gt "$keep" ]; then
      if rm -f "$f" "$f.sha256" 2>/dev/null; then
        info "已清理旧备份：$(basename "$f")"
      else
        warn "清理失败（权限？）：$f"
      fi
    fi
  done < <(ls -1t "$BACKUP_DIR"/"$PREFIX"-*.db 2>/dev/null || true)
  if [ "$n" -gt "$keep" ]; then
    ok "保留最新 $keep 份，清理 $((n - keep)) 份"
  else
    info "现有 $n 份常规备份（保留上限 ${keep}），无需清理"
  fi
}

pre_snapshot_count() {
  local n=0 f
  for f in "$BACKUP_DIR"/pre-restore-*.db; do
    [ -e "$f" ] || continue
    n=$((n + 1))
  done
  printf '%s\n' "$n"
}

latest_backup() {
  local newest="" f
  for f in "$BACKUP_DIR"/"$PREFIX"-*.db; do
    [ -e "$f" ] || continue
    if [ -z "$newest" ] || [ "$f" -nt "$newest" ]; then newest=$f; fi
  done
  printf '%s' "$newest"
}

# ---------- backup ----------
cmd_backup() {
  local label=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --label)
        [ $# -ge 2 ] || die "--label 需要参数" 2
        label=$2; shift 2 ;;
      -h|--help) usage; return 0 ;;
      *) die "backup 未知参数：$1" 2 ;;
    esac
  done

  if [ -n "$label" ]; then
    case "$label" in
      */*|*\\*|*"'"*|*'"'*|*'$'*|*[[:space:]]*)
        die "label 不能含路径分隔符、空白、引号或 \$：$label" 2 ;;
    esac
    [ "${#label}" -le 60 ] || die "label 最长 60 字节（中文约 20 字）" 2
  fi

  require_sqlite
  [ -f "$DB" ] || die "库不存在：$DB"
  [ -s "$DB" ] || die "库是空文件：$DB"

  mkdir -p "$BACKUP_DIR"

  local db_kb need_kb avail_kb
  db_kb=$(( $(stat_size "$DB") / 1024 ))
  need_kb=$(( db_kb + 10240 ))
  avail_kb=$(free_kb "$BACKUP_DIR")
  if [ -n "$avail_kb" ] && [ "$avail_kb" -lt "$need_kb" ]; then
    die "磁盘空间不足：需要约 $((need_kb / 1024)) MB，可用 $((avail_kb / 1024)) MB（${BACKUP_DIR}）"
  fi

  acquire_lock
  trap 'release_lock; cleanup_tmp' EXIT

  info "源库：${DB}（$(human_size "$(stat_size "$DB")")）"
  if ! integrity_ok "$DB" 0; then
    die "当前库 integrity_check 未通过，拒绝把损坏状态固化成备份；先排查服务与磁盘"
  fi

  local ts base final n hash
  ts=$(now_ts)
  base="$BACKUP_DIR/$PREFIX-$ts${label:+-$label}"
  final="$base.db"
  n=1
  while [ -e "$final" ]; do
    n=$((n + 1))
    final="$base-$n.db"
  done

  TMP_FILE="$BACKUP_DIR/.$(basename "$final").part.$$"
  info "正在在线备份（sqlite3 .backup）…"
  sqlite_backup "$DB" "$TMP_FILE" || die "sqlite3 .backup 失败（库被锁或磁盘异常）"

  if ! integrity_ok "$TMP_FILE"; then
    die "备份副本 integrity_check 未通过，已丢弃临时文件"
  fi
  mv "$TMP_FILE" "$final" || die "备份落盘失败：$final"
  TMP_FILE=""
  hash=$(write_sha "$final") || die "sha256 计算失败"

  ok "备份完成：$final"
  info "大小：$(human_size "$(stat_size "$final")")  表：$(table_count "$final")"
  info "sha256：$hash"
  info "校验文件：$final.sha256"

  prune_backups "$KEEP"

  local pre_n
  pre_n=$(pre_snapshot_count)
  if [ "$pre_n" -gt 5 ]; then
    warn "恢复前快照已累积 $pre_n 份（不会被自动清理，避免误删救命文件）"
    info "确认无用后可手动清理：ls -1t $BACKUP_DIR/pre-restore-*.db | tail -n +6"
  fi

  info "演练校验：./scripts/backup-restore.sh verify \"$final\""
}

# ---------- list ----------
cmd_list() {
  [ $# -eq 0 ] || die "list 不接受参数" 2
  if [ ! -d "$BACKUP_DIR" ]; then
    printf '备份目录不存在：%s（还没备份过？）\n' "$BACKUP_DIR"
    return 0
  fi
  local f found=0
  printf '备份目录：%s\n\n' "$BACKUP_DIR"

  printf '常规备份（%s-*.db）\n' "$PREFIX"
  printf '  %s\n' "文件名 · 大小 · 时间 · sha256 校验文件"
  for f in "$BACKUP_DIR"/"$PREFIX"-*.db; do
    [ -e "$f" ] || continue
    found=1
    local mark="缺失"
    if [ -f "$f.sha256" ]; then mark="有"; fi
    printf '  %s  %s  %s  %s\n' \
      "$(basename "$f")" "$(human_size "$(stat_size "$f")")" "$(stat_mtime "$f")" "$mark"
  done
  [ "$found" -eq 1 ] || printf '  （暂无）\n'

  found=0
  printf '\n恢复前快照（pre-restore-*，不参与自动清理）\n'
  printf '  %s\n' "文件名 · 大小 · 时间 · sha256 校验文件"
  for f in "$BACKUP_DIR"/pre-restore-*.db; do
    [ -e "$f" ] || continue
    found=1
    local mark="缺失"
    if [ -f "$f.sha256" ]; then mark="有"; fi
    printf '  %s  %s  %s  %s\n' \
      "$(basename "$f")" "$(human_size "$(stat_size "$f")")" "$(stat_mtime "$f")" "$mark"
  done
  [ "$found" -eq 1 ] || printf '  （暂无）\n'

  printf '\n提示：list 只看文件与校验文件是否存在；真校验用 verify --all。\n'
}

# ---------- verify ----------
cmd_verify() {
  local all=0 target="" fails=0 total=0 f
  while [ $# -gt 0 ]; do
    case "$1" in
      --all) all=1; shift ;;
      -h|--help) usage; return 0 ;;
      -*) die "verify 未知参数：$1" 2 ;;
      *)
        [ -z "$target" ] || die "verify 只能给一个文件（全部校验用 --all）" 2
        target=$1; shift ;;
    esac
  done

  require_sqlite

  if [ "$all" -eq 1 ]; then
    [ -d "$BACKUP_DIR" ] || die "备份目录不存在：$BACKUP_DIR"
    for f in "$BACKUP_DIR"/"$PREFIX"-*.db "$BACKUP_DIR"/pre-restore-*.db; do
      [ -e "$f" ] || continue
      total=$((total + 1))
      verify_backup "$f" 0 0 || fails=$((fails + 1))
    done
    [ "$total" -gt 0 ] || die "没有可校验的备份"
    printf '\n共校验 %s 个文件：通过 %s，失败 %s\n' "$total" "$((total - fails))" "$fails"
    [ "$fails" -eq 0 ] || exit 1
    return 0
  fi

  if [ -z "$target" ]; then
    target=$(latest_backup)
    [ -n "$target" ] || die "没有常规备份可校验；用 list 看看，或 verify <文件>"
    info "未指定文件，默认校验最新一份：$(basename "$target")"
  else
    target=$(abs_path "$(resolve_path "$target")") || die "路径无法解析：$target"
  fi

  verify_backup "$target" 0 0 || exit 1
  printf '大小：%s  时间：%s\n' "$(human_size "$(stat_size "$target")")" "$(stat_mtime "$target")"
}

# ---------- restore ----------
recover_orig() {
  [ -n "$ORIG_DIR" ] && [ -d "$ORIG_DIR" ] || return 0
  local f moved=0
  for f in "$ORIG_DIR"/*; do
    [ -e "$f" ] || continue
    mv "$f" "$DB_DIR/$(basename "$f")" 2>/dev/null || true
    moved=$((moved + 1))
  done
  rmdir "$ORIG_DIR" 2>/dev/null || true
  ORIG_DIR=""
  if [ "$moved" -gt 0 ]; then
    warn "已把恢复前的库文件放回原位"
  fi
}

cmd_restore() {
  local target="" yes=0 force=0 allow_no_sha=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes) yes=1; shift ;;
      --force) force=1; shift ;;
      --allow-no-sha) allow_no_sha=1; shift ;;
      -h|--help) usage; return 0 ;;
      -*) die "restore 未知参数：$1" 2 ;;
      *)
        [ -z "$target" ] || die "restore 只能给一个备份文件" 2
        target=$1; shift ;;
    esac
  done

  require_sqlite
  [ -n "$target" ] || die "restore 需要指定备份文件或 latest" 2

  local src
  if [ "$target" = "latest" ]; then
    src=$(latest_backup)
    [ -n "$src" ] || die "没有可用的常规备份；先跑 backup"
  else
    src=$(resolve_path "$target")
    [ -f "$src" ] || die "备份文件不存在：$src"
  fi
  src=$(abs_path "$src") || die "备份路径无法解析：$src"

  if [ "$src" = "$DB" ]; then
    die "不能用当前库自身做恢复源"
  fi

  printf '恢复源：%s\n' "$src"
  printf '目标库：%s\n' "$DB"
  info "先校验备份（sha256 + integrity_check）…"
  if ! verify_backup "$src" 0 "$allow_no_sha"; then
    die "备份校验失败，已中止；未改动任何文件"
  fi

  local pids
  pids=$(service_pids)
  if [ -n "$pids" ] && [ "$force" -eq 0 ]; then
    warn "端口 $PORT 仍有服务在监听，拒绝恢复（运行中的进程会继续写旧库，恢复等于白做）"
    print_stop_steps "$pids"
    printf '\n  确认已停服务后重跑；确要带服务热恢复（不推荐）加 --force。\n'
    exit 1
  fi
  if [ -n "$pids" ] && [ "$force" -eq 1 ]; then
    warn "--force：服务仍在跑（PID $(printf '%s' "$pids" | tr '\n' ' ')），恢复后请立刻停服重启，否则新写入会丢"
  fi

  local ts pre orig db_bytes=0 need_kb avail_kb
  ts=$(now_ts)
  pre="$BACKUP_DIR/pre-restore-$ts.db"
  orig="$BACKUP_DIR/pre-restore-$ts.orig"

  if [ -f "$DB" ]; then db_bytes=$(stat_size "$DB"); fi
  need_kb=$(( (db_bytes + $(stat_size "$src")) / 1024 + 20480 ))
  avail_kb=$(free_kb "$DB_DIR")
  if [ -n "$avail_kb" ] && [ "$avail_kb" -lt "$need_kb" ]; then
    die "磁盘空间不足：恢复+留档约需 $((need_kb / 1024)) MB，可用 $((avail_kb / 1024)) MB（$DB_DIR）"
  fi

  if [ "$yes" -eq 0 ]; then
    cat <<EOF

将要执行（当前是 dry-run，未改动任何文件）：
  1. 校验备份         已完成
  2. 另存当前库       $pre   （sqlite3 .backup，含 WAL 中已提交事务）
  3. 改名留档三件套   $orig/{$(basename "$DB"),$(basename "$DB")-wal,$(basename "$DB")-shm}
  4. 用备份覆盖       $DB
  5. 恢复后校验       integrity_check + 表数量

确认无误后加 --yes 执行：
  ./scripts/backup-restore.sh restore "$src" --yes
EOF
    return 0
  fi

  mkdir -p "$BACKUP_DIR"
  acquire_lock
  trap 'release_lock; cleanup_tmp; recover_orig' EXIT

  if [ -f "$DB" ]; then
    info "① 另存当前库 → $(basename "$pre")"
    sqlite_backup "$DB" "$pre" || die "当前库另存失败，已中止（未改动任何文件）"
    if ! integrity_ok "$pre"; then
      rm -f "$pre" "$pre.sha256"
      die "当前库另存的副本校验失败，已中止（未改动任何文件）"
    fi
    write_sha "$pre" >/dev/null || die "当前库另存后写入 sha256 失败"
  else
    warn "当前库不存在（${DB}），跳过另存，直接铺备份"
    pre=""
  fi

  info "② 归档当前库文件（改名留档，不删除）"
  if ! mkdir -p "$orig"; then
    die "无法创建留档目录：$orig"
  fi
  ORIG_DIR="$orig"
  local f
  for f in "$DB" "$DB-wal" "$DB-shm"; do
    [ -e "$f" ] || continue
    mv "$f" "$orig/$(basename "$f")" || die "归档失败：${f}（原文件仍在原位或已部分移动，见 ${orig}）"
  done

  info "③ 铺入备份"
  TMP_FILE="$DB_DIR/.$(basename "$DB").restore-$ts.tmp"
  if ! cp -p "$src" "$TMP_FILE"; then
    cleanup_tmp
    die "复制备份失败，正在放回原库…"
  fi
  if ! cmp -s "$src" "$TMP_FILE"; then
    cleanup_tmp
    die "复制后字节比对不一致（磁盘问题？），正在放回原库…"
  fi
  if ! integrity_ok "$TMP_FILE"; then
    cleanup_tmp
    die "待铺入的库 integrity_check 未通过，正在放回原库…"
  fi
  if ! mv "$TMP_FILE" "$DB"; then
    cleanup_tmp
    die "替换失败，正在放回原库…"
  fi
  TMP_FILE=""
  sync

  info "④ 恢复后校验"
  if ! integrity_ok "$DB" 0; then
    die "恢复后 integrity_check 未通过，正在自动放回原库…（留档：$orig）"
  fi
  local tables
  tables=$(table_count "$DB" 0)
  [ "$tables" -gt 0 ] || die "恢复后库里没有任何表，异常，正在自动放回原库…（留档：$orig）"
  if [ -d "$orig" ] && [ -z "$(ls -A "$orig" 2>/dev/null)" ]; then
    rmdir "$orig" 2>/dev/null || true
  fi
  ORIG_DIR=""   # 校验通过：留档保持原样，不再自动回滚

  ok "恢复完成：${DB}（${tables} 张表，$(human_size "$(stat_size "$DB")")，sha256 $(sha256_of "$DB")）"
  printf '\n后续：\n'
  printf '  1) 启动服务：./start.sh（或你惯用的启动方式）\n'
  printf '  2) 看启动日志/健康检查，确认队列与排产状态符合预期\n'
  printf '\n回滚（如启动后发现不对）：\n'
  if [ -n "$pre" ]; then
    printf '  A. 用恢复前快照：./scripts/backup-restore.sh restore "%s" --yes\n' "$pre"
    printf '  B. 用原始文件：  mv "%s" "%s"（-wal/-shm 同理）\n' "$orig/$(basename "$DB")" "$DB"
  else
    printf '  恢复前无库文件，无快照可回滚；如需清空请人工处理。\n'
  fi
}

# ---------- 入口 ----------
main() {
  [ $# -ge 1 ] || { usage; printf '\n退出码：0 成功 / 1 失败 / 2 用法错误\n'; exit 2; }
  local cmd=$1
  shift
  case "$cmd" in
    backup)  cmd_backup "$@" ;;
    list)    cmd_list "$@" ;;
    verify)  cmd_verify "$@" ;;
    restore) cmd_restore "$@" ;;
    -h|--help|help) usage ;;
    *) usage; die "未知子命令：$cmd" 2 ;;
  esac
}

main "$@"
