# 本机 TTS 配音（零 Key 兜底）

> 场景：没有火山/豆包 TTS Key 时，让成片先「有人声」，用于内部审片与演示。
> 音色是 macOS 系统音色，不等于最终商用配音；有 Key 后把 `tts.backend` 换回云端即可。

## 组成

| 部件 | 位置 | 说明 |
|---|---|---|
| TTS 桥 | `tools/say-tts-bridge.mjs` | HTTP 8796：`POST /tts {text,voice,speed}` → `audio/mpeg` |
| 常驻服务 | `~/Library/LaunchAgents/com.aifactory.tts.plist` | KeepAlive，日志在 `~/.hermes/deploy/factory-public/logs/tts.log` |
| 配置 | `config/config.json` → `tts.backend = "generic-http"`，`tts.generic.url = "http://127.0.0.1:8796/tts"` | 备份：`config/config.json.bak.tts-*` |

## 两条硬规则（都踩过）

1. **`say` 必须用本地化全名**：`Tingting (中文（中国大陆）)` 正常，只写 `Tingting`/`Flo`/`Eddy` 会生成 **0.01 秒空音频**（rc=0，不报错）。
2. **`tts.backend` 必须是 `generic-http`**：混淆层只认这个值；写 `generic` 会被当成「未启用配音后端」。

## 音色是怎么选的（重要）

演出层（`src/dub.js`，混淆不可改）取的是演员表的 **`actors.voice` 描述字段**，而不是 `voice_id`：

- `actors.voice` 是给「文生图/角色描述」用的中文描述（`describe.js` 也在用），**不能改写成 id**；
- 桥按描述里的性别词映射到本机音色池：`男/叔/爷/少年/低沉/磁性…` → 男声池，`女/妈/姐/少女…` → 女声池；
- 用描述文本的 sha1 在池内定点，保证「同一角色音色稳定」；
- `actors.voice` 为空 → 默认女声，且 log 出现 `voice=""`。

所以：**角色要出声，`actors.voice` 必须有值**（一句话描述即可）。

## 已做的数据补齐（SC-0001 / S01E001）

```sql
-- 沈砚原本 voice 为空，配音走默认女声
UPDATE actors SET voice='低沉稳重的青年男声，克制、带压迫感' WHERE id='C-0047' AND coalesce(voice,'')='';
-- 配角建卡（draft，无定妆图）
INSERT OR IGNORE INTO actors (id,name,gender,voice,voice_id,role_type,status,created_at,updated_at) VALUES
 ('C-0201','赵秀兰','女','中年女声，疲惫、压抑，带一点哽咽','zh_female_wanwanxiaohe_moon_bigtts','配角','draft',datetime('now'),datetime('now')),
 ('C-0202','秦昭','男','低沉克制的男声，语速慢，带书卷气','zh_male_beijingxiaoye_moon_bigtts','配角','draft',datetime('now'),datetime('now'));
```

## 验收（2026-12-03）

```
合成 15 / 15 条台词，缺音色警告 0
沈砚 → Reed（男）｜赵秀兰 → Tingting（女）｜秦昭 → Grandpa（男）
成片 S01E001_final_mx6bwcxz3425.mp4：h264 120.08s + aac 119.99s
响度 mean -24.8 dB / max -2.1 dB（非静音）
```

## 已知问题

1. ~~说话人推断不按 `shots.speaker`~~ → **已定位规则**：dub 取 **`refs.characters` 的第一个角色** 作为说话人（不看 `shots.speaker`）。修法：把真正的说话人放到 `refs.characters[0]`，例如赵秀兰的镜头：

```sql
UPDATE shots SET refs = json_set(refs, '$.characters',
  json_insert(json_extract(refs,'$.characters'), '$[#]', 'C-0201'))
WHERE id IN ('SH-0007','SH-0008','SH-0010','SH-0011');
```

   TTS 缓存**按「台词文本 + 音色」分键**：改 `refs` 后只会重录受影响的那几句（实测 15 句里重录 1 句），不用整集清缓存。
2. **TTS 缓存不按音色分键**：改 `actors.voice` 后必须清缓存，否则旧音频复用。清缓存方式（可回滚）：

```bash
cd "/Users/a7/Desktop/ai/小说电影工厂"
mv data/audio/SC-0001_S01E001 data/audio/SC-0001_S01E001.bak-$(date +%H%M%S)
mv data/audio/cache         data/audio/cache.bak-$(date +%H%M%S)
```

3. **3 条台词超镜头时长**（镜 10/11/29）：已按 1.25x 加速仍截断，正解是调镜头时长或压缩台词。
4. 本机音色仅适合内部审片；商用请换云端 TTS（`tts.backend` 切回对应后端即可，代码不用动）。
