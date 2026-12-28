# magpie-soniox-speech

[English](README.md) | 简体中文

一个 **Magpie** provider 插件，把 **Soniox** 作为语音模型接入——语音转文字和文字转语音——并提供 agent 工具、用量卡片和实时模型发现。

Soniox 没有 OpenAI 形状的音频 API：它的语音转文字是 `api.soniox.com` 上的异步 JSON 流程（上传文件 → 创建转录 → 轮询 → 读取转录结果），文字转语音则是 `tts-rt.soniox.com` 上自己的 JSON 调用。本插件在 loader 的 `fetch` 里完成两种格式之间的转换，所以任何 agent 只要请求 `/v1/audio/speech`、`/v1/audio/transcriptions` 或 `/v1/audio/translations`，拿到的就是 Soniox 的回答。

## 安装

```bash
magpie plugin add ./magpie-soniox-speech   # 文件夹原地加载
magpie plugin login soniox                 # 提示输入 Soniox API key
```

也可以在应用的 Plugins 页面添加该文件夹，再在 provider 行里登录（"Get a key ↗" 会打开 console.soniox.com）。key 是 console.soniox.com → API Keys 里的 Soniox API key。

## 模型

稳定行（始终存在）：

| Magpie 模型 id     | 类型          | Soniox 侧                           |
| ------------------- | ------------- | ----------------------------------- |
| `soniox-tts`        | 语音（TTS）   | `POST tts-rt.soniox.com/tts`        |
| `soniox-transcribe` | 转录          | `api.soniox.com` 上的异步 REST 流程 |

`soniox-tts` 指向配置的 `ttsModel`（默认 `tts-rt-v2`），`soniox-transcribe` 指向 `sttModel`（默认 `stt-async-v6`）。Magpie 查询账号的模型时（登录、刷新、选项变化），插件读取 `GET /v1/tts-models` 和 `GET /v1/models`，为 Soniox 报告的每个其他现役模型各加一行。别名（alias）和实时 STT 模型不列出（本插件的转录走的是异步 REST 流程）；已弃用的旧世代也不列出：Soniox 会把例如 `stt-async-v5` 以未 alias 的状态保留在模型列表里，与 `stt-async-v6` 并存直到退役（2027-02-01），因此每个模型家族只列最新的 `-vN`。

| Magpie 模型 id                | 类型          | Soniox id          |
| ------------------------------ | ------------- | ------------------ |
| `soniox-<tts id>`              | 语音（TTS）   | `ttsModel` 之外的某个 TTS 模型（例如 `tts-rt-v3` → `soniox-tts-rt-v3`） |
| `soniox-transcribe-<tail>`     | 转录          | `sttModel` 之外的某个异步 STT 模型（例如 `stt-async-v7` → `soniox-transcribe-v7`） |

每行带一个简短的 tag（`200 voices`、`63 languages`）。列表按 key 缓存 `catalogTtlMs`（默认 5 分钟）。key 被拒会把登录标记为过期；其他失败保留上一份列表。请求里的 `model` 也可以直接写 Soniox id（`tts-rt-v2`、`stt-async-v6`，或请求明确指定的旧 id 如 `stt-async-v5`）；OpenAI 的名字（`tts-1`、`gpt-4o-mini-tts`、`whisper-1`、`gpt-4o-transcribe`）和未知名字会回落到配置的模型。

## 文字转语音（`/v1/audio/speech`）

- `input` 最多 5000 字符（Soniox 的限制；一次请求最多生成 2 分钟音频）。更长的文本会收到带说明的 400。
- `voice`：Soniox 的 voice id（如 `Maya`、`Daniel`）原样透传，目录已知时会按模型的 voice 列表匹配大小写；OpenAI 的 voice 名（`alloy`、`nova` 等）或省略 voice 时使用 `defaultVoice`。
- `language`：ISO 语言代码；缺省时用 `defaultLanguage`。
- `response_format`：`mp3`（默认）、`wav`、`pcm`（`pcm_s16le`）、`opus`、`aac`、`flac`，以及 Soniox 自己的名字（`pcm_f32le`、`pcm_mulaw`、`pcm_alaw`）。选项里设置了 `sample_rate` 或 `bitrate` 时，会被挪到该格式接受的最接近值（例如 mp3 为 16–48 kHz、32–320 kbps；wav/flac/pcm 不带 bitrate；mulaw/alaw 只支持 8 kHz）。两者都没设置时，发送各格式自己的默认值（opus 为 64 kbps，mp3 和 aac 为 128 kbps）。
- `speed`：被钳制在模型的 `speed_min`/`speed_max`（0.7–1.3）内。不支持调速的模型（`supports_speed_adjustment: false`）不会被要求调速：请求会收到说明原因的 400。
- `stream_format: "sse"` 会被拒绝（Soniox 一次性返回整段音频）；省略它或用 `"audio"`。

## 语音转文字（`/v1/audio/transcriptions`、`/v1/audio/translations`）

multipart 表单会转换成 Soniox 的顶层创建字段：

| 表单字段                          | Soniox 字段                                     |
| --------------------------------- | ----------------------------------------------- |
| `file`                            | 上传到 `POST /v1/files` → `file_id`             |
| `model`                           | `model`（按上面的规则解析）                     |
| `language`、`languages[]`、`language_hints[]` | `language_hints`（最多 100 个）      |
| `prompt`                          | `context`                                       |
| —                                 | `enable_speaker_diarization`（开关）            |
| —                                 | `enable_language_identification`（开关，默认开） |
| `/v1/audio/translations` + `target_language`（默认 `en`） | `translation: {type: "one_way", target_language}` |

插件轮询 `GET /v1/transcriptions/{id}`（瞬时 5xx/429/网络错误会重试）直到任务结束，读取转录结果，然后删除转录和上传的文件（除非打开了 `keep_files`——保留的项目会占用项目配额：10 GB / 1000 个文件 / 2000 个转录，30 天后自动删除）。任务以 `error` 或 `failed` 结束时，按其 `error_type` 返回最接近的 HTTP 状态和 `error_message`。一直不结束的任务会在 `pollTimeoutMs` 后以 504 超时。

`response_format`：

- `json` → `{"text"}`
- `text` → 纯文本
- `srt`、`vtt` → 由 Soniox token 构建的字幕条：说话人变化、超过 1 秒的停顿、84+ 字符或 7 秒的条目时另起一条。打开 diarization 时行首加 `Speaker <id>: `。
- `verbose_json` → `{task, language, duration, text, segments?, words?}`。`timestamp_granularities[]`（`word`、`segment`）决定包含 `segments` 还是 `words`（缺省时两者都有）。`segments` 是字幕条；`words` 是由子词 token 合并出的词级时间轴，diarization 给出说话人时带 `speaker`。翻译路由下 `task` 是 `translate`，`text` 是译文（由 `translation_status: "translation"` 的 token 构建），`language` 是检测到的源语言。`language` 取 token 里检测到的语言，否则取第一个 hint。

## 错误与登录

Soniox 的拒绝会转换成 OpenAI 形状的 `{"error": {message, type, code}}` 响应体。401（key 错误或过期）带 `x-magpie-sign-in: expired`，Magpie 会提示重新登录；402 额度拒绝（`organization_balance_exhausted`、`…monthly_budget_exhausted`）、403 权限拒绝和 429 限流保留登录状态（`kept`）。消息里会补充该怎么做：充值、检查 key 权限、把文本拆短、稍后重试。`Retry-After` 原样透传，`error.code` 是 Soniox 的 `error_type`。网络失败返回 502，超时 504。聊天路由会被拒绝：本 provider 不提供任何聊天模型。

## 开关与选项

`auth.options` 里声明的开关会出现在 Magpie 的 provider 编辑器（以及 `magpie plugin options`）中，每次请求实时读取。下面插件自己的选项也可以设置同样的东西（camelCase 或开关的 key）；任一边打开即开启该功能。

| 开关 key                  | 默认 | 作用 |
| ------------------------- | ---- | ---- |
| `diarization`             | 关   | `enable_speaker_diarization`：在 srt/vtt/verbose_json 和 transcribe 工具里输出 `Speaker <id>` 标签 |
| `language_identification` | 开   | `enable_language_identification`：token 携带语言；verbose_json 报告语言 |
| `keep_files`              | 关   | 保留 Soniox 上已上传的文件和转录，不删除 |
| `reduce_silence`          | 关   | TTS `reduce_silence: true`；模型不支持 `supports_silence_reduction` 时拒绝 |

其他选项放在 `plugins.json`（或插件的 options 对象）里：

```json
{
  "sttModel": "stt-async-v6", "ttsModel": "tts-rt-v2",
  "defaultVoice": "Maya", "defaultLanguage": "zh",
  "sampleRate": 24000, "bitrate": 128000,
  "languageHintsStrict": false,
  "diarization": false, "languageIdentification": true,
  "keepFiles": false, "reduceSilence": false,
  "pollIntervalMs": 2000, "pollTimeoutMs": 600000,
  "requestTimeoutMs": 30000, "uploadTimeoutMs": 120000, "ttsTimeoutMs": 180000,
  "catalogTtlMs": 300000, "usageTimeoutMs": 15000,
  "outputDir": "soniox-output"
}
```

## 用量卡片（Magpie）

`auth.usage` 读取当前 UTC 月份的 `GET /v1/usage/summary`（按项目统计，每个项目 key 都可读），在仅展示的"本月"窗口里显示花费和请求数（Soniox 是按量付费，没有用来给账号排序的额度）。当 key 还可以读取 `GET /v1/organization/balance` 时显示预付余额；余额耗尽会附一条说明。卡片支持操作时，"Billing & credits" 按钮会打开 console.soniox.com 的账单页面。key 被拒会把登录标记为过期；读取用量时遇到 403/500 只在卡片上显示，不做任何标记。

## Agent 工具（Magpie）

为每个 agent 注册三个工具（也通过 Magpie 的插件工具 MCP 服务提供）：

- **`transcribe`** — `file`（home 目录内的本地音频/视频文件——aac、aiff、amr、asf、flac、mp3、ogg、wav、webm、m4a、mp4，最大 1 GB；相对路径从 home 目录解析；`file` 里写 http(s) URL 会当作 URL 处理）或 `url`（公开音频 URL）、`model`、`language`、`languages[]`、`translate_to`、`diarize`、`context`、`response_format`（默认 `text`，可选 `json`、`srt`、`vtt`、`verbose_json`）、`account`。返回转录文本。
- **`speak`** — `text`（≤5000 字符）、`voice`、`language`、`format`（默认 `mp3`，可选 `wav`、`opus`、`aac`、`flac`、`pcm`）、`speed`（0.7–1.3）、`model`、`output_dir`（相对 home 目录，且必须留在其中）、`account`。保存音频文件（默认 home 目录下的 `soniox-output/`）并返回路径；2 MB 以内的音频还会作为 MCP audio part 内联返回。
- **`voices`** — `model`、`search`、`limit`（默认 40，最大 300）、`account`。列出模型的共享 voice 和项目里克隆的 voice（两个列表都会翻页），包含性别、口音、年龄、用途、风格和描述。

工具传入的本地路径必须留在 home 目录内：指向别处的绝对路径、`..` 逃逸、UNC/设备名、指向外部的符号链接都会在发请求前被拒绝。`plugins.json` 里的 `outputDir` 是你自己的设置，按原样解析。

工具优先从 `SONIOX_API_KEY` 读取 key，否则读取 `plugin-auth.json` 里已登录的 magpie 账号（`account` 可以选择命名账号，如 `soniox#ab12cd`）。调用会记入 Magpie 的用量账本（`tts` / `stt`）。

## 开发

```bash
node --test        # 54 个测试，全部 mock fetch——不联网、不需要真实 key
```

MIT
