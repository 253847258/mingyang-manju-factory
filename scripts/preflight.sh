#!/usr/bin/env bash
# 开服前自检（只探测，不启停服务、不改任何数据/代码）
#
# 检查项（按顺序）：
#   1. 端口监听          lsof（服务未起时只告警，不算失败）
#   2. /api/health       curl 探测 + JSON 字段校验
#   3. 数据库            SQLite 只读打开 + quick_check + 文件/目录可写性（不写入）
#   4. 磁盘余量          data 所在分区（低于阈值或使用率过高告警）
#   5. 内存              macOS vm_stat（free + inactive + speculative + purgeable）
#   6. 备份目录          data/backups（backup-restore.sh）/ _archive（闸门快照）
#   7. ffmpeg/ffprobe    优先仓库 bin/ffmpeg/，回退 PATH，并实际执行 -version
#   8. config 占位密钥    config/config.json + config/local.env（只报路径，不打印值）
#
# 用法：
#   ./scripts/preflight.sh              # 常规自检；有 FAIL 退出 1，仅 WARN 退出 0
#   ./scripts/preflight.sh --strict     # WARN 也视为失败（CI/上线闸门可用）
#   ./scripts/preflight.sh --help
#
# 可用环境变量覆盖：
#   PORT / HOST / BASE_URL、CONFIG、FACTORY_DB、BACKUP_DIR、
#   DISK_WARN_GB(20) / DISK_FAIL_GB(5) / DISK_WARN_PCT(90)、
#   MEM_WARN_MB(2048) / MEM_FAIL_MB(512)
#
# 退出码：0 = 无 FAIL；1 = 有 FAIL（或 --strict 下有 WARN）；2 = 参数错误
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
cd "$ROOT" || exit 1

CONFIG="${CONFIG:-$ROOT/config/config.json}"
ENV_FILE="${ENV_FILE:-$ROOT/config/local.env}"
DB_FILE="${FACTORY_DB:-$ROOT/data/factory.db}"
DATA_DIR="$(dirname "$DB_FILE")"
BACKUP_DIR="${BACKUP_DIR:-}"   # 留空 = 自动选 data/backups（优先）或 _archive

PORT="${PORT:-}"
HOST="${HOST:-}"
BASE_URL="${BASE_URL:-}"

DISK_WARN_GB="${DISK_WARN_GB:-20}"
DISK_FAIL_GB="${DISK_FAIL_GB:-5}"
DISK_WARN_PCT="${DISK_WARN_PCT:-90}"
MEM_WARN_MB="${MEM_WARN_MB:-2048}"
MEM_FAIL_MB="${MEM_FAIL_MB:-512}"

STRICT=0
case "${1:-}" in
  -h|--help) awk 'NR > 1 && /^#/ {sub(/^# ?/, ""); print; next} NR > 1 {exit}' "$0"; exit 0 ;;
  --strict) STRICT=1 ;;
  "") ;;
  *) echo "未知参数：$1（可用：--strict / --help）" >&2; exit 2 ;;
esac

PASS=0
WARN=0
FAIL=0
TMP_BODY="$(mktemp "${TMPDIR:-/tmp}/preflight-health.XXXXXX")" || exit 1
trap 'rm -f "$TMP_BODY"' EXIT

pass() { PASS=$((PASS + 1)); printf '[PASS] %s\n' "$*"; }
warn() { WARN=$((WARN + 1)); printf '[WARN] %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '[FAIL] %s\n' "$*"; }
info() { printf '       %s\n' "$*"; }
section() { printf '\n── %s ──\n' "$*"; }

# ── 读取配置里的端口/主机（读不到就回退默认值，交给最后的 config 项报错） ──
if [ -z "$PORT" ] && [ -f "$CONFIG" ] && command -v python3 >/dev/null 2>&1; then
  PORT="$(python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1]))
    print(d.get("server",{}).get("port",""))
except Exception:
    print("")' "$CONFIG" 2>/dev/null)"
fi
[ -n "$PORT" ] || PORT=8788
case "$PORT" in
  ''|*[!0-9]*) PORT=8788 ;;
esac
if [ -z "$HOST" ]; then
  HOST="$(python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1]))
    print(d.get("server",{}).get("host",""))
except Exception:
    print("")' "$CONFIG" 2>/dev/null)"
fi
[ -n "$HOST" ] || HOST="127.0.0.1"
PROBE_HOST="$HOST"
case "$PROBE_HOST" in
  0.0.0.0|::|"[::]") PROBE_HOST="127.0.0.1" ;;
esac
[ -n "$BASE_URL" ] || BASE_URL="http://$PROBE_HOST:$PORT"

printf '开服前自检 · %s\n' "$ROOT"
printf '目标：%s  数据库：%s\n' "$BASE_URL" "$DB_FILE"

# ── 1. 端口监听 ─────────────────────────────────────────────────────────────
section "1/8 端口监听 :$PORT"
PORT_STATE="down"
PORT_DESC=""
if command -v lsof >/dev/null 2>&1; then
  PORT_DESC="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" pid="$2; exit}')"
fi
if [ -n "$PORT_DESC" ]; then
  PORT_STATE="up"
  pass "端口 $PORT 正在监听（${PORT_DESC}）"
elif command -v nc >/dev/null 2>&1 && nc -z -G 2 "$PROBE_HOST" "$PORT" >/dev/null 2>&1; then
  PORT_STATE="up"
  pass "端口 $PORT 可连接（nc 探测）"
else
  warn "端口 $PORT 未监听 —— 开服前属正常；启动后请复跑本脚本确认"
fi

# ── 2. /api/health ─────────────────────────────────────────────────────────
section "2/8 /api/health"
HTTP_CODE="$(curl -s -o "$TMP_BODY" -w '%{http_code}' -m 5 "$BASE_URL/api/health" 2>/dev/null)"
[ -n "$HTTP_CODE" ] || HTTP_CODE=000
if [ "$HTTP_CODE" = "000" ]; then
  if [ "$PORT_STATE" = "up" ]; then
    fail "端口在监听，但 /api/health 无响应（连接失败/超时）"
  else
    warn "服务未启动，跳过 /api/health（开服后请复跑）"
  fi
else
  HEALTH="$(python3 - "$TMP_BODY" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding='utf-8'))
except Exception as e:
    print("ERR|响应不是合法 JSON：%s" % e)
    raise SystemExit(0)
ok = d.get("ok") is True
llm = d.get("llm") or {}
img = d.get("image") or {}
print("OK|%s|%s|%s|%s|%s" % (
    "1" if ok else "0",
    d.get("service", "?"), d.get("version", "?"),
    llm.get("ready"), img.get("ready")))
PY
)"
  IFS='|' read -r H_STATE H_OK H_SVC H_VER H_LLM H_IMG <<< "$HEALTH"
  if [ "${H_STATE:-ERR}" = "OK" ] && [ "${H_OK:-0}" = "1" ]; then
    pass "/api/health HTTP ${HTTP_CODE}（service=$H_SVC $H_VER, llm.ready=$H_LLM, image.ready=${H_IMG}）"
  elif [ "${H_STATE:-ERR}" = "OK" ]; then
    fail "/api/health HTTP $HTTP_CODE 但 ok!=true（${HEALTH}）"
  else
    fail "/api/health HTTP $HTTP_CODE 响应异常：${HEALTH#ERR|}"
  fi
fi

# ── 3. 数据库（只读打开，不写入） ───────────────────────────────────────────
section "3/8 数据库（只读验证）"
if [ ! -f "$DB_FILE" ]; then
  fail "数据库不存在：$DB_FILE"
elif [ ! -s "$DB_FILE" ]; then
  fail "数据库为空文件：$DB_FILE"
else
  DB_RES="$(python3 - "$DB_FILE" <<'PY'
import os, pathlib, sqlite3, sys
p = sys.argv[1]
try:
    uri = pathlib.Path(p).resolve().as_uri() + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=8)
    qc = con.execute("PRAGMA quick_check").fetchone()[0]
    tables = con.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
    con.close()
    wal = os.path.getsize(p + "-wal") if os.path.exists(p + "-wal") else 0
    print("OK|%s|%s|%.1f|%s|%s" % (
        qc, tables, wal / 1048576.0,
        "1" if os.access(p, os.W_OK) else "0",
        "1" if os.access(os.path.dirname(p) or ".", os.W_OK) else "0"))
except Exception as e:
    print("ERR|%s" % e)
PY
)"
  IFS='|' read -r D_STATE D_QC D_TABLES D_WAL_MB D_FILE_W D_DIR_W <<< "$DB_RES"
  if [ "${D_STATE:-ERR}" != "OK" ]; then
    fail "只读打开失败：${DB_RES#ERR|}"
  elif [ "$D_QC" != "ok" ]; then
    fail "quick_check 未通过：$D_QC"
  elif [ "$D_FILE_W" != "1" ] || [ "$D_DIR_W" != "1" ]; then
    fail "数据库可读但不可写（文件可写=$D_FILE_W 目录可写=${D_DIR_W}）：$DB_FILE"
  else
    pass "只读打开正常（quick_check=ok，表 $D_TABLES 个，WAL ${D_WAL_MB}MB，文件与目录可写）"
  fi
fi

# ── 4. 磁盘余量 ─────────────────────────────────────────────────────────────
section "4/8 磁盘余量（${DATA_DIR}）"
if [ ! -d "$DATA_DIR" ]; then
  fail "数据目录不存在：$DATA_DIR"
else
  DF_LINE="$(df -Pk "$DATA_DIR" 2>/dev/null | awk 'NR==2 {print $4" "$5}')"
  AVAIL_KB="$(printf '%s' "$DF_LINE" | awk '{print $1}')"
  CAP_PCT="$(printf '%s' "$DF_LINE" | awk '{gsub(/%/,"",$2); print $2}')"
  if [ -z "$AVAIL_KB" ]; then
    warn "无法读取磁盘信息（df 失败）"
  else
    DISK_STATE="$(awk -v a="$AVAIL_KB" -v p="$CAP_PCT" -v wf="$DISK_FAIL_GB" -v ww="$DISK_WARN_GB" -v wp="$DISK_WARN_PCT" 'BEGIN {
      gb = a / 1048576.0;
      if (gb < wf) print "FAIL";
      else if (gb < ww || p >= wp) print "WARN";
      else print "PASS";
    }')"
    DISK_HUMAN="$(awk -v a="$AVAIL_KB" 'BEGIN {printf "%.1f GiB", a/1048576.0}')"
    if [ "$DISK_STATE" = "FAIL" ]; then
      fail "可用空间仅 ${DISK_HUMAN}（已用 ${CAP_PCT}%，低于 ${DISK_FAIL_GB}GiB 底线）"
    elif [ "$DISK_STATE" = "WARN" ]; then
      DISK_WHY=""
      awk -v a="$AVAIL_KB" -v w="$DISK_WARN_GB" 'BEGIN {exit !(a/1048576.0 < w)}' && DISK_WHY="低于建议 ${DISK_WARN_GB}GiB"
      [ "$CAP_PCT" -ge "$DISK_WARN_PCT" ] 2>/dev/null && DISK_WHY="${DISK_WHY:+${DISK_WHY}，}使用率 ≥${DISK_WARN_PCT}%"
      warn "可用空间 ${DISK_HUMAN}（已用 ${CAP_PCT}%）—— ${DISK_WHY:-接近阈值}"
    else
      pass "可用空间 ${DISK_HUMAN}（已用 ${CAP_PCT}%）"
    fi
  fi
fi

# ── 5. 内存 ─────────────────────────────────────────────────────────────────
section "5/8 内存"
if ! command -v vm_stat >/dev/null 2>&1; then
  warn "非 macOS 或缺少 vm_stat，无法读取内存"
else
  MEM_TOTAL_MB="$(sysctl -n hw.memsize 2>/dev/null | awk '{printf "%.0f", $1/1048576}')"
  PAGE_SIZE="$(vm_stat 2>/dev/null | sed -n 's/.*page size of \([0-9][0-9]*\) bytes.*/\1/p')"
  AVAIL_PAGES="$(vm_stat 2>/dev/null | awk '
    /Pages free/        {gsub(/\./,"",$3); f=$3}
    /Pages inactive/    {gsub(/\./,"",$3); i=$3}
    /Pages speculative/ {gsub(/\./,"",$3); s=$3}
    /Pages purgeable/   {gsub(/\./,"",$3); p=$3}
    END {print f + i + s + p}')"
  if [ -z "$PAGE_SIZE" ] || [ -z "$AVAIL_PAGES" ] || [ "${AVAIL_PAGES:-0}" = "0" ]; then
    warn "无法解析 vm_stat 内存信息"
  else
    AVAIL_MB="$(awk -v pg="$AVAIL_PAGES" -v sz="$PAGE_SIZE" 'BEGIN {printf "%.0f", pg*sz/1048576}')"
    MEM_STATE="$(awk -v a="$AVAIL_MB" -v wf="$MEM_FAIL_MB" -v ww="$MEM_WARN_MB" 'BEGIN {
      if (a < wf) print "FAIL"; else if (a < ww) print "WARN"; else print "PASS";
    }')"
    if [ "$MEM_STATE" = "FAIL" ]; then
      fail "可用内存仅 ${AVAIL_MB}MB（总 ${MEM_TOTAL_MB}MB，低于 ${MEM_FAIL_MB}MB）"
    elif [ "$MEM_STATE" = "WARN" ]; then
      warn "可用内存 ${AVAIL_MB}MB（总 ${MEM_TOTAL_MB}MB，低于建议 ${MEM_WARN_MB}MB）"
    else
      pass "可用内存约 ${AVAIL_MB}MB / 总 ${MEM_TOTAL_MB}MB（含可回收缓存）"
    fi
  fi
fi

# ── 6. 备份目录 ─────────────────────────────────────────────────────────────
# data/backups 是 scripts/backup-restore.sh 的专用备份目录（首次备份会自动创建）；
# _archive 是 src/routes/gates.js#backupDb 的历史快照目录。两者都认，优先专用目录。
BACKUP_PRIMARY="${BACKUP_DIR:-$DATA_DIR/backups}"
BACKUP_LEGACY="$ROOT/_archive"
section "6/8 备份目录（${BACKUP_PRIMARY}）"
if [ ! -d "$BACKUP_PRIMARY" ] && [ -n "${BACKUP_DIR:-}" ]; then
  fail "指定的备份目录不存在：$BACKUP_PRIMARY"
elif [ -d "$BACKUP_PRIMARY" ] && [ ! -w "$BACKUP_PRIMARY" ]; then
  fail "备份目录不可写：$BACKUP_PRIMARY"
elif [ -d "$BACKUP_PRIMARY" ]; then
  BACKUP_COUNT="$(ls -1 "$BACKUP_PRIMARY"/factory-*.db "$BACKUP_PRIMARY"/pre-restore-*.db 2>/dev/null | wc -l | tr -d ' ')"
  LATEST_BACKUP="$(ls -1t "$BACKUP_PRIMARY"/factory-*.db "$BACKUP_PRIMARY"/pre-restore-*.db 2>/dev/null | head -1)"
  if [ "${BACKUP_COUNT:-0}" -gt 0 ]; then
    pass "目录存在且可写（备份 $BACKUP_COUNT 份，最新 $(basename "$LATEST_BACKUP")）"
  else
    warn "目录存在且可写，但还没有备份文件（首次执行 backup-restore.sh backup 后产生）"
  fi
elif [ -d "$BACKUP_LEGACY" ] && [ -w "$BACKUP_LEGACY" ]; then
  LEGACY_COUNT="$(ls -1d "$BACKUP_LEGACY"/backup-* 2>/dev/null | wc -l | tr -d ' ')"
  warn "专用目录 $BACKUP_PRIMARY 尚未创建（首次备份会自动创建）；_archive 有历史快照 $LEGACY_COUNT 个"
elif [ -d "$BACKUP_LEGACY" ]; then
  fail "备份目录不可写：$BACKUP_LEGACY"
else
  fail "备份目录不存在：${BACKUP_PRIMARY}（_archive 也没有）"
fi

# ── 7. ffmpeg / ffprobe ─────────────────────────────────────────────────────
section "7/8 ffmpeg / ffprobe"
check_media_bin() {
  local name="$1" cand=""
  if [ -x "$ROOT/bin/ffmpeg/$name" ]; then
    cand="$ROOT/bin/ffmpeg/$name"
  elif command -v "$name" >/dev/null 2>&1; then
    cand="$(command -v "$name")"
  fi
  if [ -z "$cand" ]; then
    fail "$name 未找到（$ROOT/bin/ffmpeg 与 PATH 均无）"
    return
  fi
  if ! "$cand" -version >/dev/null 2>&1; then
    fail "$name 存在但无法执行：$cand"
    return
  fi
  pass "$name 可用：$("$cand" -version 2>/dev/null | head -1)"
  info "路径：$cand"
}
check_media_bin ffmpeg
check_media_bin ffprobe

# ── 8. config 占位密钥 ──────────────────────────────────────────────────────
section "8/8 config 占位密钥"
if [ ! -f "$CONFIG" ]; then
  fail "配置文件不存在：$CONFIG"
elif ! command -v python3 >/dev/null 2>&1; then
  fail "缺少 python3，无法解析配置"
else
  CFG_RES="$(python3 - "$CONFIG" "$ENV_FILE" <<'PY'
import json, re, sys

cfg_path, env_path = sys.argv[1], sys.argv[2]
KEY_RE = re.compile(r'(api[-_]?key|secret(?:[-_]?key)?|access[-_]?key|token|password|passwd)$', re.I)
EXACT = {
    "placeholder", "changeme", "change-me", "change_me", "replaceme",
    "replace-me", "replace_me", "your-api-key", "your_api_key", "your-key",
    "apikey", "api-key", "todo", "tbd", "dummy", "fake", "none", "null",
    "xxx", "xxxx", "sk-xxx", "sk-test", "sk-demo",
}

def is_placeholder(v):
    s = v.strip()
    if not s:
        return False
    low = s.lower()
    if low in EXACT:
        return True
    if low.startswith(("your-", "your_", "yourkey", "replace-", "replace_", "change-", "change_")):
        return True
    if re.fullmatch(r"<[^>]*>", s) or re.fullmatch(r"\{\{.*\}\}", s):
        return True
    if re.search(r"(x{4,}|\*{4,})", low):
        return True
    if re.fullmatch(r"sk-(x+|test|demo|fake|dummy|your.*|placeholder)", low):
        return True
    return False

def walk(node, prefix=""):
    if isinstance(node, dict):
        for k, v in node.items():
            path = "%s.%s" % (prefix, k) if prefix else k
            if isinstance(v, str) and KEY_RE.search(k.strip()):
                yield path, v
            if isinstance(v, (dict, list)):
                yield from walk(v, path)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from walk(v, "%s[%d]" % (prefix, i))

placeholders, short, empty, filled = [], [], 0, 0
try:
    data = json.load(open(cfg_path, encoding="utf-8"))
except Exception as e:
    print("FAIL|配置文件不是合法 JSON：%s" % e)
    raise SystemExit(0)

for path, value in walk(data):
    if not value.strip():
        empty += 1
    elif is_placeholder(value):
        placeholders.append("config.json:" + path)
    elif len(value.strip()) < 16:
        short.append("config.json:" + path)

env_placeholders, env_short = [], []
try:
    with open(env_path, encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            if not KEY_RE.search(k):
                continue
            v = v.strip().strip('"').strip("'")
            if not v:
                empty += 1
            elif is_placeholder(v):
                env_placeholders.append("local.env:" + k)
            elif len(v) < 16:
                env_short.append("local.env:" + k)
            else:
                filled += 1
except FileNotFoundError:
    pass
except Exception as e:
    print("WARN|读取 local.env 失败：%s" % e)
    raise SystemExit(0)

placeholders += env_placeholders
short += env_short
if placeholders:
    print("FAIL|发现占位密钥 %d 个：%s" % (len(placeholders), ", ".join(placeholders)))
elif short:
    print("WARN|发现可疑短密钥 %d 个：%s" % (len(short), ", ".join(short)))
elif empty > 0 and filled == 0:
    print("WARN|有 %d 个密钥字段为空，且 config/local.env 未提供任何密钥" % empty)
else:
    print("PASS|未发现占位密钥（空密钥字段 %d 个，local.env 已填 %d 个）" % (empty, filled))
PY
)"
  CFG_STATE="${CFG_RES%%|*}"
  CFG_DETAIL="${CFG_RES#*|}"
  case "$CFG_STATE" in
    PASS) pass "$CFG_DETAIL" ;;
    WARN) warn "$CFG_DETAIL" ;;
    *)    fail "$CFG_DETAIL" ;;
  esac
fi

# ── 汇总 ────────────────────────────────────────────────────────────────────
printf '\n── 汇总 ──\n'
printf 'PASS %d / WARN %d / FAIL %d\n' "$PASS" "$WARN" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf '结论：存在 %d 项失败，不建议开服。\n' "$FAIL"
  exit 1
fi
if [ "$STRICT" = "1" ] && [ "$WARN" -gt 0 ]; then
  printf '结论：--strict 模式下 %d 项告警视为失败。\n' "$WARN"
  exit 1
fi
if [ "$WARN" -gt 0 ]; then
  printf '结论：可以开服，但有 %d 项告警，请人工确认。\n' "$WARN"
else
  printf '结论：全部通过，可以开服。\n'
fi
exit 0
