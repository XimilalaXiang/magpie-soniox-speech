// node --test — runs against mock fetches only; nothing here touches the
// network or a real Soniox account.

import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { SonioxSpeechPlugin, _internal as I } from "./index.mjs"

const here = dirname(fileURLToPath(import.meta.url))

const SPEECH = "https://api.soniox.com/v1/audio/speech"
const TRANSCRIBE = "https://api.soniox.com/v1/audio/transcriptions"
const TRANSLATE = "https://api.soniox.com/v1/audio/translations"

// ---- mock plumbing -----------------------------------------------------------

function respond({ status = 200, body, headers = {} } = {}) {
  if (status === 204 || status === 304 || body === undefined) return new Response(null, { status, headers })
  if (typeof body === "string") return new Response(body, { status, headers })
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

// recorder wraps a handler (call => Response | {status, body, headers}) as a
// fetchImpl and keeps every call it saw.
function recorder(handler) {
  const calls = []
  const send = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: String(init.method ?? "GET").toUpperCase(),
      headers: new Headers(init.headers),
      body: init.body,
      signal: init.signal,
    }
    calls.push(call)
    const out = await handler(call)
    return out instanceof Response ? out : respond(out)
  }
  return { send, calls }
}

// wired builds the plugin over a mock fetch: _internal.createPlugin takes the
// fetchImpl the public SonioxSpeechPlugin leaves at globalThis.fetch.
async function wired(handler, { options = {}, input = {} } = {}) {
  const { send, calls } = recorder(handler)
  const p = await I.createPlugin({ fetchImpl: send, input, options: { pollIntervalMs: 10, ...options } })
  const auth = async () => ({ type: "api", key: "test-key" })
  const loader = await p.auth.loader(auth)
  return { p, calls, auth, loader, fetch: loader.fetch }
}

function audioForm(url, { file = new Blob([new Uint8Array([1, 2, 3, 4])]), name = "clip.wav", ...fields } = {}) {
  const form = new FormData()
  if (file !== null) form.append("file", file, name)
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) for (const x of v) form.append(k, x)
    else if (v !== undefined) form.append(k, String(v))
  }
  return new Request(url, { method: "POST", body: form })
}

function speakRequest(body) {
  return new Request(SPEECH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

const pathOf = (call) => new URL(call.url).pathname
const findCall = (calls, method, pathname) => calls.find((c) => c.method === method && pathOf(c) === pathname)
const jsonBody = (call) => JSON.parse(call.body)
const AUDIO = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x05])

const ttsAudio = (call) => new Response(AUDIO, { status: 200, headers: { "content-type": "audio/mpeg" } })

function withEnv(name, value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, name)
  const old = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return Promise.resolve().then(fn).finally(() => {
    if (had) process.env[name] = old
    else delete process.env[name]
  })
}

// ---- fixtures ----------------------------------------------------------------

const TTS_MODELS = {
  models: [
    {
      id: "tts-rt-v2", name: "TTS RT v2", aliased_model_id: null,
      voices: [{ id: "Daniel", description: "male" }, { id: "Nina" }],
      languages: ["en", "zh"], supports_timestamps: true, supports_voice_cloning: true,
      supports_speed_adjustment: true, speed_min: 0.7, speed_max: 1.3, supports_silence_reduction: true,
    },
    { id: "tts-rt-v1", name: "TTS RT v1", aliased_model_id: "tts-rt-v2", voices: [], languages: [] },
  ],
}

const STT_MODELS = {
  models: [
    { id: "stt-async-v6", name: "Speech-to-Text Async v6", aliased_model_id: null, transcription_mode: "async", languages: ["en", "zh", "ja"] },
    { id: "stt-rt-v6", name: "Speech-to-Text Real-time v6", aliased_model_id: null, transcription_mode: "real_time", languages: [] },
    { id: "stt-async-v5", name: "Speech-to-Text Async v5", aliased_model_id: null, transcription_mode: "async", languages: ["en"] },
    { id: "stt-async-v3", name: "Speech-to-Text Async v3", aliased_model_id: "stt-async-v6", transcription_mode: "async", languages: [] },
  ],
}

const TRANSCRIPT = {
  id: "tr-1",
  text: "Hello world. Next line.",
  tokens: [
    { text: "Hello", start_ms: 0, end_ms: 400, confidence: 0.9, language: "en" },
    { text: " world.", start_ms: 400, end_ms: 900, confidence: 0.9, language: "en" },
    { text: " Next", start_ms: 2500, end_ms: 3000, confidence: 0.9, language: "en" },
    { text: " line.", start_ms: 3000, end_ms: 3500, confidence: 0.9, language: "en" },
  ],
}

const SPEAKER_TRANSCRIPT = {
  id: "tr-1",
  text: "Hi there. Yes.",
  tokens: [
    { text: "Hi", start_ms: 0, end_ms: 500, speaker: "1" },
    { text: " there.", start_ms: 500, end_ms: 900, speaker: "1" },
    { text: " Yes.", start_ms: 1000, end_ms: 1500, speaker: "2" },
  ],
}

const TRANSLATED_TRANSCRIPT = {
  id: "tr-1",
  text: "你好世界",
  tokens: [
    { text: "你好", start_ms: 0, end_ms: 400, language: "zh", translation_status: "none" },
    { text: "Hello", start_ms: 0, end_ms: 400, language: "en", translation_status: "translation" },
    { text: "世界", start_ms: 400, end_ms: 900, language: "zh", translation_status: "none" },
    { text: " world.", start_ms: 400, end_ms: 900, language: "en", translation_status: "translation" },
  ],
}

// sttMock answers Soniox's async transcription flow: upload, create, poll
// through `states` (a string is a status, an object a full transcription
// object, "http503" a transient server error), transcript, delete.
function sttMock({ transcript = TRANSCRIPT, audioMs = 3500, states = ["queued", "processing", "completed"], createRefuse } = {}) {
  const polls = [...states]
  return (call) => {
    const path = pathOf(call)
    if (call.method === "POST" && path === "/v1/files") return { status: 201, body: { id: "file-1", filename: "clip.wav" } }
    if (call.method === "POST" && path === "/v1/transcriptions") {
      if (createRefuse) return createRefuse
      return { status: 201, body: { id: "tr-1", status: "queued" } }
    }
    if (call.method === "GET" && path === "/v1/transcriptions/tr-1") {
      const st = polls.length > 1 ? polls.shift() : polls[0]
      if (st === "http503") return { status: 503, body: { status_code: 503, error_type: "service_unavailable", message: "busy" } }
      if (typeof st === "object") return { status: 200, body: { id: "tr-1", ...st } }
      return { status: 200, body: { id: "tr-1", status: st, audio_duration_ms: audioMs } }
    }
    if (call.method === "GET" && path === "/v1/transcriptions/tr-1/transcript") return { status: 200, body: transcript }
    if (call.method === "DELETE") return { status: 204 }
    return { status: 404, body: { status_code: 404, error_type: "not_found", message: `unexpected ${call.method} ${path}` } }
  }
}

const catalogMock = (call) => {
  if (call.url.endsWith("/v1/tts-models")) return { status: 200, body: TTS_MODELS }
  if (call.url.endsWith("/v1/models")) return { status: 200, body: STT_MODELS }
  if (call.url === "https://tts-rt.soniox.com/tts") return ttsAudio(call)
  return { status: 404, body: { message: `unexpected ${call.method} ${call.url}` } }
}

// ---- package shape (a magpie-only plugin) ------------------------------------

test("package: a magpie plugin with main index.mjs, no OpenCode entries", async () => {
  const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"))
  assert.equal(pkg.name, "magpie-soniox-speech")
  assert.equal(pkg.main, "./index.mjs")
  assert.equal(pkg.exports, undefined, "no OpenCode 2.x exports entry")
  for (const f of ["index.mjs", "README.md", "README.zh-CN.md"]) assert.ok(pkg.files.includes(f), `files has ${f}`)
  assert.equal(pkg.magpie.icon, "https://soniox.com/favicon.ico")
  assert.equal(pkg.scripts.test, "node --test")
  assert.ok(!pkg.keywords.some((k) => /opencode/i.test(k)))
  for (const f of ["opencode.mjs", "opencode2.mjs"]) assert.equal(existsSync(join(here, f)), false, `${f} is gone`)

  // magpie calls every exported function as a plugin and leaves other
  // exports alone: the module exports the plugin function plus the test
  // handle.
  const mod = await import("./index.mjs")
  assert.deepEqual(Object.keys(mod).sort(), ["SonioxSpeechPlugin", "_internal"])
  assert.equal(typeof mod.SonioxSpeechPlugin, "function")
  assert.equal(typeof mod._internal, "object")
  const hooks = await mod.SonioxSpeechPlugin({}, {})
  for (const k of ["config", "auth", "provider", "tool"]) assert.ok(hooks[k], k)
  assert.equal(typeof hooks.auth, "object")
})

// ---- config hook -------------------------------------------------------------

test("config hook adds the soniox provider with the two stable models and keeps what the user set", async () => {
  const p = await SonioxSpeechPlugin({}, {})
  const cfg = {}
  await p.config(cfg)
  const s = cfg.provider.soniox
  assert.equal(s.name, "Soniox")
  assert.equal(s.npm, "@ai-sdk/openai-compatible")
  assert.equal(s.api, "https://api.soniox.com/v1")
  assert.deepEqual(Object.keys(s.models), ["soniox-tts", "soniox-transcribe"])
  const speak = s.models["soniox-tts"]
  assert.equal(speak.api.id, "tts-rt-v2")
  assert.deepEqual(speak.modalities, { input: ["text"], output: ["audio"] })
  assert.equal(speak.capabilities.output.audio, true)
  assert.equal(speak.capabilities.output.text, false)
  const listen = s.models["soniox-transcribe"]
  assert.equal(listen.api.id, "stt-async-v6")
  assert.deepEqual(listen.modalities, { input: ["audio"], output: [] })
  assert.equal(listen.capabilities.input.audio, true)
  assert.equal(listen.capabilities.output.text, false)

  const mine = { provider: { soniox: { name: "Mine" }, other: { name: "Other" } } }
  const p2 = await SonioxSpeechPlugin({}, { ttsModel: "tts-rt-v1", sttModel: "stt-async-v5" })
  await p2.config(mine)
  assert.equal(mine.provider.soniox.name, "Mine")
  assert.equal(mine.provider.other.name, "Other")

  const cfg2 = {}
  await p2.config(cfg2)
  assert.equal(cfg2.provider.soniox.models["soniox-tts"].api.id, "tts-rt-v1")
  assert.equal(cfg2.provider.soniox.models["soniox-transcribe"].api.id, "stt-async-v5")
})

// ---- auth hook ---------------------------------------------------------------

test("auth hook: key method, key link, four switches, billing action, loader shape", async () => {
  const p = await SonioxSpeechPlugin({}, {})
  const a = p.auth
  assert.equal(a.provider, "soniox")
  assert.equal(a.keysUrl, "https://console.soniox.com")
  assert.equal(a.methods.length, 1)
  assert.equal(a.methods[0].type, "api")
  assert.ok(a.methods[0].label.length <= 60 && a.methods[0].label.length > 0)
  assert.ok(a.methods[0].labels.zh)
  assert.ok(a.methods[0].placeholder)
  assert.deepEqual(a.options.map((o) => [o.key, o.default]), [
    ["diarization", false],
    ["language_identification", true],
    ["keep_files", false],
    ["reduce_silence", false],
  ])
  for (const o of a.options) {
    assert.match(o.key, /^[A-Za-z0-9_-]{1,40}$/)
    assert.ok(o.label.length > 0 && o.label.length <= 60, o.key)
    assert.ok(o.description.length > 0 && o.description.length <= 300, `${o.key} description ${o.description.length}`)
    assert.ok(o.labels.zh && o.descriptions.zh, o.key)
  }

  assert.deepEqual(await a.loader(async () => undefined), {})
  assert.deepEqual(await a.loader(async () => ({ type: "api", key: "" })), {})
  const loader = await a.loader(async () => ({ type: "api", key: "k-9" }))
  assert.equal(loader.baseURL, "https://api.soniox.com/v1")
  assert.equal(loader.apiKey, "k-9")
  assert.equal(typeof loader.fetch, "function")

  assert.deepEqual(await a.action(async () => ({ type: "api", key: "k" }), "soniox", { id: "billing" }), { url: "https://console.soniox.com/org/billing/overview" })
  await assert.rejects(a.action(async () => ({}), "soniox", { id: "nope" }), /no action "nope"/)
})

// ---- text to speech ----------------------------------------------------------

test("ttsPayload: defaults fill voice, language and format; speed is clamped", () => {
  const opts = I.resolveOpts({})
  const out = I.ttsPayload({ model: "tts-1", input: "Hello", voice: "alloy", response_format: "mp3", speed: 1.25 }, opts, {}, null)
  assert.equal(out.mime, "audio/mpeg")
  assert.equal(out.format, "mp3")
  assert.deepEqual(out.payload, {
    model: "tts-rt-v2", language: "zh", voice: "Maya", audio_format: "mp3", text: "Hello",
    sample_rate: 24000, bitrate: 128000, speed: 1.25,
  })
  const clamped = I.ttsPayload({ input: "x", speed: 5 }, opts, {}, null).payload
  assert.equal(clamped.speed, 1.3)
  assert.equal(I.ttsPayload({ input: "x", speed: 0.1 }, opts, {}, null).payload.speed, 0.7)
  assert.equal("speed" in I.ttsPayload({ input: "x", speed: 0 }, opts, {}, null).payload, false)
  assert.equal(I.ttsPayload({ input: "x", language: "en" }, opts, {}, null).payload.language, "en")
})

test("ttsPayload: formats map to Soniox formats and snap rate and bitrate", () => {
  const opts = I.resolveOpts({ sampleRate: 30000, bitrate: 50000 })
  const wav = I.ttsPayload({ input: "x", response_format: "wav" }, opts, {}, null)
  assert.equal(wav.payload.audio_format, "wav")
  assert.equal(wav.mime, "audio/wav")
  assert.equal(wav.payload.sample_rate, 24000, "wav takes no 30000: 24000 is the nearest of its rates")
  assert.equal("bitrate" in wav.payload, false)
  const pcm = I.ttsPayload({ input: "x", response_format: "pcm" }, opts, {}, null)
  assert.equal(pcm.payload.audio_format, "pcm_s16le")
  assert.equal(pcm.mime, "audio/pcm")
  assert.equal("bitrate" in pcm.payload, false)
  assert.equal(I.ttsPayload({ input: "x", response_format: "pcm_mulaw" }, opts, {}, null).payload.sample_rate, 8000)
  assert.equal(I.ttsPayload({ input: "x", response_format: "pcm_f32le" }, opts, {}, null).payload.audio_format, "pcm_f32le")
  assert.equal(I.ttsPayload({ input: "x", response_format: "pcm_alaw" }, opts, {}, null).payload.audio_format, "pcm_alaw")
  const mp3 = I.ttsPayload({ input: "x", response_format: "mp3" }, opts, {}, null)
  assert.equal(mp3.payload.bitrate, 64000)
  assert.equal(mp3.payload.sample_rate, 32000)
  const opus = I.ttsPayload({ input: "x", response_format: "opus" }, I.resolveOpts({}), {}, null)
  assert.equal(opus.payload.audio_format, "opus")
  assert.equal(opus.mime, "audio/opus")
  // opus's own default is 64000 bps; mp3's and aac's is 128000
  assert.equal(opus.payload.bitrate, 64000, "unnamed, a format's own default bitrate goes, not mp3's")
  assert.equal(opus.payload.sample_rate, 24000)
  assert.equal(I.ttsPayload({ input: "x", response_format: "mp3" }, I.resolveOpts({}), {}, null).payload.bitrate, 128000)
  assert.equal(I.ttsPayload({ input: "x", response_format: "aac" }, I.resolveOpts({}), {}, null).payload.bitrate, 128000)
  // a bitrate the options name still moves to the nearest one it takes
  assert.equal(I.ttsPayload({ input: "x", response_format: "opus" }, I.resolveOpts({ bitrate: 50000 }), {}, null).payload.bitrate, 64000)
  assert.equal(I.ttsPayload({ input: "x", response_format: "opus" }, I.resolveOpts({ bitrate: 128000 }), {}, null).payload.bitrate, 128000)
  // and a sample rate the options name likewise
  assert.equal(I.ttsPayload({ input: "x", response_format: "opus" }, I.resolveOpts({ sampleRate: 44100 }), {}, null).payload.sample_rate, 48000)
  const flac = I.ttsPayload({ input: "x", response_format: "flac" }, I.resolveOpts({ sampleRate: 8000 }), {}, null)
  assert.equal(flac.payload.audio_format, "flac")
  assert.equal(flac.payload.sample_rate, 16000)
  const aac = I.ttsPayload({ input: "x", response_format: "aac" }, I.resolveOpts({ bitrate: 999000 }), {}, null)
  assert.equal(aac.payload.audio_format, "aac")
  assert.equal(aac.payload.bitrate, 320000)
})

test("ttsPayload: catalog canonicalizes voice case and narrows speed", () => {
  const opts = I.resolveOpts({})
  const cat = { tts: [{ id: "tts-rt-v2", voices: [{ id: "Daniel" }], speed_min: 0.8, speed_max: 1.2, supports_silence_reduction: true }], stt: [] }
  assert.equal(I.ttsPayload({ input: "x", voice: "daniel" }, opts, {}, cat).payload.voice, "Daniel")
  assert.equal(I.ttsPayload({ input: "x", voice: "Zed" }, opts, {}, cat).payload.voice, "Zed", "voices outside the list pass through")
  assert.equal(I.ttsPayload({ input: "x", voice: "nova" }, opts, {}, cat).payload.voice, "Maya")
  assert.equal(I.ttsPayload({ input: "x", voice: "daniel", model: "tts-rt-v1" }, opts, {}, cat).payload.voice, "daniel", "other models keep the voice as given")
  assert.equal(I.ttsPayload({ input: "x", speed: 2 }, opts, {}, cat).payload.speed, 1.2)
  assert.equal(I.ttsPayload({ input: "x", speed: 0.5 }, opts, {}, cat).payload.speed, 0.8)
})

test("ttsPayload: a model that can't adjust its speed is not asked to", () => {
  const opts = I.resolveOpts({})
  // Soniox lists speed_min and speed_max as null for such a model, and
  // says so in supports_speed_adjustment
  const fixed = { tts: [{ id: "tts-rt-v3", voices: [{ id: "Ann" }], supports_speed_adjustment: false, speed_min: null, speed_max: null, supports_silence_reduction: false }], stt: [] }
  const status = (fn) => {
    try {
      fn()
    } catch (e) {
      return e.status
    }
    return 0
  }
  // before, the nulls read as 0 and a speed of 1 was sent anyway
  assert.equal(status(() => I.ttsPayload({ input: "x", model: "tts-rt-v3", speed: 1.2 }, opts, {}, fixed)), 400)
  assert.match(
    (() => { try { I.ttsPayload({ input: "x", model: "tts-rt-v3", speed: 1.2 }, opts, {}, fixed) } catch (e) { return e.message } })(),
    /does not adjust its speaking speed/,
  )
  assert.equal("speed" in I.ttsPayload({ input: "x", model: "tts-rt-v3" }, opts, {}, fixed).payload, false, "no speed asked for: none sent")
  // another model's row doesn't speak for this one
  assert.equal(I.ttsPayload({ input: "x", model: "tts-rt-v2", speed: 1.1 }, opts, {}, fixed).payload.speed, 1.1)
  // a catalog that doesn't say (an older row) is trusted as before
  const silent = { tts: [{ id: "tts-rt-v3", voices: [], speed_min: 0.7, speed_max: 1.3 }], stt: [] }
  assert.equal(I.ttsPayload({ input: "x", model: "tts-rt-v3", speed: 1.1 }, opts, {}, silent).payload.speed, 1.1)
})

test("ttsPayload: refuses what Soniox can't take", () => {
  const opts = I.resolveOpts({})
  const status = (fn) => {
    try {
      fn()
    } catch (e) {
      return e.status
    }
    return 0
  }
  assert.equal(status(() => I.ttsPayload(null, opts, {}, null)), 400)
  assert.equal(status(() => I.ttsPayload({ input: "" }, opts, {}, null)), 400)
  assert.equal(status(() => I.ttsPayload({ input: "   " }, opts, {}, null)), 400)
  assert.equal(status(() => I.ttsPayload({ input: "x".repeat(5001) }, opts, {}, null)), 400)
  assert.equal(status(() => I.ttsPayload({ input: "x".repeat(5000) }, opts, {}, null)), 0)
  assert.throws(() => I.ttsPayload({ input: "x", stream_format: "sse" }, opts, {}, null), /one piece/)
  assert.throws(() => I.ttsPayload({ input: "x", response_format: "ogg" }, opts, {}, null), /response_format is one of/)
  assert.equal(status(() => I.ttsPayload({ input: "x", response_format: "wav" }, opts, {}, null)), 0)
})

test("ttsPayload: reduce_silence follows the switch and the model's support", () => {
  const opts = I.resolveOpts({})
  assert.equal(I.ttsPayload({ input: "x" }, opts, { reduceSilence: true }, null).payload.reduce_silence, true)
  assert.equal("reduce_silence" in I.ttsPayload({ input: "x" }, opts, {}, null).payload, false)
  const ok = { tts: [{ id: "tts-rt-v2", supports_silence_reduction: true, voices: [] }], stt: [] }
  assert.equal(I.ttsPayload({ input: "x" }, opts, { reduceSilence: true }, ok).payload.reduce_silence, true)
  const no = { tts: [{ id: "tts-rt-v2", supports_silence_reduction: false, voices: [] }], stt: [] }
  assert.throws(() => I.ttsPayload({ input: "x" }, opts, { reduceSilence: true }, no), /does not support reduce_silence/)
  // an older model row without the field is left to Soniox to judge
  const old = { tts: [{ id: "tts-rt-v2", voices: [] }], stt: [] }
  assert.equal(I.ttsPayload({ input: "x" }, opts, { reduceSilence: true }, old).payload.reduce_silence, true)
})

test("speech route: speaks through Soniox's /tts and returns the audio bytes", async () => {
  const { fetch, calls, loader } = await wired(catalogMock)
  assert.equal(loader.apiKey, "test-key")
  const res = await fetch(speakRequest({ model: "soniox-tts", input: "Hi there", voice: "alloy", response_format: "opus", speed: 1.5 }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "audio/opus")
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, "https://tts-rt.soniox.com/tts")
  assert.equal(call.headers.get("authorization"), "Bearer test-key")
  assert.equal(call.headers.get("content-type"), "application/json")
  assert.match(call.headers.get("accept"), /audio\/\*/)
  assert.deepEqual(JSON.parse(call.body), {
    model: "tts-rt-v2", language: "zh", voice: "Maya", audio_format: "opus", text: "Hi there",
    sample_rate: 24000, bitrate: 64000, speed: 1.3,
  })
})

test("speech route: a model that names a Soniox TTS id is honoured, OpenAI's names fall back", async () => {
  for (const [asked, sent] of [["tts-rt-v1", "tts-rt-v1"], ["soniox-tts-rt-v2", "tts-rt-v2"], ["tts-1-hd", "tts-rt-v2"], ["gpt-4o-mini-tts", "tts-rt-v2"]]) {
    const { fetch, calls } = await wired(catalogMock)
    const res = await fetch(speakRequest({ model: asked, input: "x" }))
    assert.equal(res.status, 200, asked)
    assert.equal(JSON.parse(calls[0].body).model, sent, asked)
  }
})

test("speech route: Soniox refusals map to the OpenAI error body and the sign-in header", async () => {
  const cases = [
    {
      name: "401 unauthenticated",
      reply: { status: 401, body: { status_code: 401, error_type: "unauthenticated", error_message: "Invalid API key", request_id: "r1" } },
      status: 401, signIn: "expired", code: "unauthenticated", matches: [/Invalid API key/, /create a key at https:\/\/console\.soniox\.com/],
    },
    {
      name: "402 balance",
      reply: { status: 402, body: { error_code: 402, error_type: "organization_balance_exhausted", error_message: "Balance exhausted" } },
      status: 402, signIn: "kept", code: "organization_balance_exhausted", matches: [/Balance exhausted/, /org\/billing\/overview/],
    },
    {
      name: "429 limit with retry-after",
      reply: { status: 429, headers: { "retry-after": "7" }, body: { error_code: 429, error_type: "limit_exceeded", error_message: "Too many requests" } },
      status: 429, signIn: undefined, code: "limit_exceeded", matches: [/Too many requests/, /retry shortly/], retryAfter: "7",
    },
    {
      name: "403 permission",
      reply: { status: 403, body: { status_code: 403, error_type: "permission_denied", message: "Not allowed" } },
      status: 403, signIn: "kept", code: "permission_denied", matches: [/Not allowed/, /permissions/],
    },
    {
      name: "400 model",
      reply: { status: 400, body: { error_code: 400, error_type: "model_not_available", error_message: "Model not available" } },
      status: 400, signIn: undefined, code: "model_not_available", matches: [/Model not available/],
    },
    {
      name: "200 with JSON instead of audio",
      reply: { status: 200, body: { message: "no audio here" } },
      status: 502, signIn: undefined, code: 502, matches: [/answered without audio/, /no audio here/],
    },
  ]
  for (const c of cases) {
    const { fetch } = await wired(() => c.reply)
    const res = await fetch(speakRequest({ input: "x" }))
    assert.equal(res.status, c.status, c.name)
    assert.equal(res.headers.get("x-magpie-sign-in"), c.signIn ?? null, c.name)
    if (c.retryAfter) assert.equal(res.headers.get("retry-after"), c.retryAfter, c.name)
    const body = await res.json()
    assert.equal(body.error.code, c.code, c.name)
    for (const re of c.matches) assert.match(body.error.message, re, c.name)
  }
})

test("speech route: network failure, timeout and a caller's abort", async () => {
  {
    const { fetch } = await wired(async () => {
      throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") })
    })
    const res = await fetch(speakRequest({ input: "x" }))
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error.message, /Soniox could not be reached: ECONNREFUSED/)
    assert.equal(body.error.code, 502)
  }
  {
    const hang = (call) => new Promise((_, reject) => {
      if (call.signal?.aborted) return reject(call.signal.reason)
      call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true })
    })
    // AbortSignal.timeout's timer is unref'd: hold the test's event loop open
    // while the request waits for it.
    const keep = setInterval(() => {}, 20)
    try {
      const { fetch } = await wired(hang, { options: { ttsTimeoutMs: 30 } })
      const res = await fetch(speakRequest({ input: "x" }))
      assert.equal(res.status, 504)
      assert.match((await res.json()).error.message, /Soniox TTS did not answer within 30ms/)
    } finally {
      clearInterval(keep)
    }
  }
  {
    const hang = (call) => new Promise((_, reject) => {
      if (call.signal?.aborted) return reject(call.signal.reason)
      call.signal?.addEventListener("abort", () => reject(call.signal.reason), { once: true })
    })
    const { fetch } = await wired(hang, { options: { ttsTimeoutMs: 5000 } })
    const ctrl = new AbortController()
    ctrl.abort(new DOMException("caller gave up", "AbortError"))
    await assert.rejects(fetch(new Request(SPEECH, { method: "POST", body: JSON.stringify({ input: "x" }), signal: ctrl.signal })), /caller gave up/)
  }
})

test("speech route: bad requests and other routes are refused before reaching Soniox", async () => {
  const { fetch, calls } = await wired(catalogMock)
  const badJson = await fetch(new Request(SPEECH, { method: "POST", body: "not json" }))
  assert.equal(badJson.status, 400)
  assert.match((await badJson.json()).error.message, /not JSON/)
  const chat = await fetch(new Request("https://api.soniox.com/v1/chat/completions", { method: "POST", body: "{}" }))
  assert.equal(chat.status, 400)
  assert.match((await chat.json()).error.message, /no chat models/)
  const tooLong = await fetch(speakRequest({ input: "x".repeat(5001) }))
  assert.equal(tooLong.status, 400)
  const sse = await fetch(speakRequest({ input: "x", stream_format: "sse" }))
  assert.equal(sse.status, 400)
  assert.equal(calls.length, 0)
})

test("speech route: a catalog magpie filled is used; a cold one costs the request nothing", async () => {
  // reduce_silence has to be checked against the model before the call:
  // cold cache + switch on waits for one catalog read, then the TTS call
  const input = { magpie: { option: (prov, key) => (key === "reduce_silence" ? true : undefined) } }
  const { fetch, calls } = await wired(catalogMock, { input })
  const res = await fetch(speakRequest({ input: "x" }))
  assert.equal(res.status, 200)
  assert.deepEqual(calls.map((c) => c.url).slice(0, 2), ["https://api.soniox.com/v1/tts-models", "https://api.soniox.com/v1/models"])
  const tts = calls.find((c) => c.url === "https://tts-rt.soniox.com/tts")
  assert.equal(JSON.parse(tts.body).reduce_silence, true)
  // cached now: the next call skips the catalog
  await fetch(speakRequest({ input: "y" }))
  assert.equal(calls.filter((c) => c.url.endsWith("/v1/tts-models")).length, 1)

  // switch off, cold cache: one request, the audio's, and nothing else.
  // A bad request then reaches Soniox neither (the test below holds it to
  // that), so the catalog isn't read for its own sake.
  const cold = await wired(catalogMock)
  await cold.fetch(speakRequest({ input: "x" }))
  assert.deepEqual(cold.calls.map((c) => c.url), ["https://tts-rt.soniox.com/tts"])

  // switch off, and magpie has asked for the account's models (sign-in,
  // reload, a switch change, or building an account's request): the
  // cache is there, and the request uses what it knows without reading
  // it again. This is the usual case: host.js asks the models hook before
  // an account's first request. It holds the route to using the cache
  // whatever the switches say: with them all off, a voice's letter case
  // is matched and a speed is clamped to the model's own limits.
  const warm = await wired(catalogMock)
  // host.js asks with the account as an object: { auth: authCopy(k) }
  await warm.p.provider.models({}, { auth: await warm.auth() })
  warm.calls.length = 0
  const out = await warm.fetch(speakRequest({ input: "x", voice: "daniel", speed: 5 }))
  assert.equal(out.status, 200)
  assert.deepEqual(warm.calls.map((c) => c.url), ["https://tts-rt.soniox.com/tts"], "the cache is used, not read again")
  assert.equal(JSON.parse(warm.calls[0].body).voice, "Daniel")
  assert.equal(JSON.parse(warm.calls[0].body).speed, 1.3)
})

// ---- speech to text ----------------------------------------------------------

test("transcribe: upload, create with top-level fields, poll, read, clean up", async () => {
  const { fetch, calls } = await wired(sttMock({}))
  const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", language: "en" }))
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /application\/json/)
  assert.deepEqual(await res.json(), { text: "Hello world. Next line." })
  assert.deepEqual(calls.map((c) => `${c.method} ${pathOf(c)}`), [
    "POST /v1/files",
    "POST /v1/transcriptions",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1/transcript",
    "DELETE /v1/transcriptions/tr-1",
    "DELETE /v1/files/file-1",
  ])
  for (const c of calls) assert.equal(c.headers.get("authorization"), "Bearer test-key")

  const up = calls[0]
  assert.equal(up.url, "https://api.soniox.com/v1/files")
  assert.ok(up.body instanceof FormData)
  assert.equal(up.body.get("file").name, "clip.wav")
  assert.equal(up.headers.get("content-type"), null, "FormData sets its own boundary")

  const create = jsonBody(calls[1])
  assert.deepEqual(create, {
    model: "stt-async-v6",
    file_id: "file-1",
    language_hints: ["en"],
    enable_speaker_diarization: false,
    enable_language_identification: true,
  })
  assert.equal("config" in create, false)
  assert.equal("language_hints_strict" in create, false)
  assert.equal("context" in create, false)
  assert.equal("translation" in create, false)
  assert.match(calls[1].url, /^https:\/\/api\.soniox\.com\/v1\/transcriptions$/)
})

test("transcribe: srt and vtt carry cue timings and the speaker when diarization is on", async () => {
  {
    const { fetch, calls } = await wired(sttMock({ transcript: SPEAKER_TRANSCRIPT, audioMs: 1500 }), { options: { diarization: true } })
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "srt" }))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8")
    assert.equal(await res.text(), [
      "1", "00:00:00,000 --> 00:00:00,900", "Speaker 1: Hi there.", "",
      "2", "00:00:01,000 --> 00:00:01,500", "Speaker 2: Yes.", "", "",
    ].join("\n"))
    assert.equal(jsonBody(findCall(calls, "POST", "/v1/transcriptions")).enable_speaker_diarization, true)
  }
  {
    const { fetch } = await wired(sttMock({ transcript: SPEAKER_TRANSCRIPT, audioMs: 1500 }), { options: { diarization: true } })
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "vtt" }))
    assert.equal(await res.text(), [
      "WEBVTT", "", "00:00:00.000 --> 00:00:00.900", "Speaker 1: Hi there.", "",
      "00:00:01.000 --> 00:00:01.500", "Speaker 2: Yes.", "", "",
    ].join("\n"))
  }
  {
    const { fetch } = await wired(sttMock({ transcript: TRANSCRIPT }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "srt" }))
    const text = await res.text()
    assert.doesNotMatch(text, /Speaker/)
    assert.match(text, /^1\n00:00:00,000 --> 00:00:00,900\nHello world\.\n\n2\n00:00:02,500 --> 00:00:03,500\nNext line\.\n\n$/)
  }
})

test("transcribe: text and verbose_json follow OpenAI's shapes", async () => {
  {
    const { fetch } = await wired(sttMock({}))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "text" }))
    assert.equal(await res.text(), "Hello world. Next line.")
  }
  {
    const { fetch } = await wired(sttMock({ transcript: SPEAKER_TRANSCRIPT, audioMs: 1500 }), { options: { diarization: true } })
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "verbose_json" }))
    assert.deepEqual(await res.json(), {
      task: "transcribe",
      language: "",
      duration: 1.5,
      text: "Hi there. Yes.",
      segments: [
        { id: 0, start: 0, end: 0.9, text: "Hi there.", speaker: "1" },
        { id: 1, start: 1, end: 1.5, text: "Yes.", speaker: "2" },
      ],
      words: [
        { word: "Hi", start: 0, end: 0.5, speaker: "1" },
        { word: " there.", start: 0.5, end: 0.9, speaker: "1" },
        { word: " Yes.", start: 1, end: 1.5, speaker: "2" },
      ],
    })
  }
})

test("transcriptBody: verbose_json granularities pick segments, words or both; language comes from hints", () => {
  const out = { transcription: { audio_duration_ms: 3500, status: "completed" }, transcript: TRANSCRIPT }
  const both = I.transcriptBody(out, { format: "verbose_json", hints: ["en"] })
  assert.deepEqual(both.body, {
    task: "transcribe",
    language: "en",
    duration: 3.5,
    text: "Hello world. Next line.",
    segments: [
      { id: 0, start: 0, end: 0.9, text: "Hello world." },
      { id: 1, start: 2.5, end: 3.5, text: "Next line." },
    ],
    words: [
      { word: "Hello", start: 0, end: 0.4 },
      { word: " world.", start: 0.4, end: 0.9 },
      { word: " Next", start: 2.5, end: 3 },
      { word: " line.", start: 3, end: 3.5 },
    ],
  })
  const wordsOnly = I.transcriptBody(out, { format: "verbose_json", hints: ["en"], granularities: new Set(["word"]) })
  assert.deepEqual(Object.keys(wordsOnly.body), ["task", "language", "duration", "text", "words"])
  const segmentsOnly = I.transcriptBody(out, { format: "verbose_json", hints: ["en"], granularities: new Set(["segment"]) })
  assert.deepEqual(Object.keys(segmentsOnly.body), ["task", "language", "duration", "text", "segments"])
  assert.deepEqual(I.transcriptBody(out, { format: "text" }).body, "Hello world. Next line.")
  assert.deepEqual(I.transcriptBody(out, { format: "json" }).body, { text: "Hello world. Next line." })
})

test("transcribe: language hints from every field, strict hints, prompt context and switches", async () => {
  const { fetch, calls } = await wired(sttMock({}), { options: { languageHintsStrict: true, languageIdentification: false, diarization: true } })
  const res = await fetch(audioForm(TRANSCRIBE, {
    model: "soniox-transcribe-v5",
    language: "fr",
    "languages[]": ["en", "es"],
    "language_hints[]": "de",
    prompt: "Use the term Magpie",
    response_format: "text",
  }))
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "Hello world. Next line.")
  assert.deepEqual(jsonBody(findCall(calls, "POST", "/v1/transcriptions")), {
    model: "stt-async-v5",
    file_id: "file-1",
    language_hints: ["fr", "en", "es", "de"],
    language_hints_strict: true,
    enable_speaker_diarization: true,
    enable_language_identification: false,
    context: "Use the term Magpie",
  })
})

test("translate route: asks Soniox for one-way translation and answers with the translated tokens", async () => {
  const { fetch, calls } = await wired(sttMock({ transcript: TRANSLATED_TRANSCRIPT, audioMs: 900 }))
  const res = await fetch(audioForm(TRANSLATE, { model: "soniox-transcribe", response_format: "verbose_json", target_language: "en" }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), {
    task: "translate",
    language: "zh",
    duration: 0.9,
    text: "Hello world.",
    segments: [{ id: 0, start: 0, end: 0.9, text: "Hello world." }],
    words: [
      { word: "Hello", start: 0, end: 0.4 },
      { word: " world.", start: 0.4, end: 0.9 },
    ],
  })
  assert.deepEqual(jsonBody(findCall(calls, "POST", "/v1/transcriptions")).translation, { type: "one_way", target_language: "en" })
  {
    const { fetch: f2 } = await wired(sttMock({ transcript: TRANSLATED_TRANSCRIPT, audioMs: 900 }))
    const r2 = await f2(audioForm(TRANSLATE, { model: "soniox-transcribe" }))
    assert.deepEqual(await r2.json(), { text: "Hello world." })
  }
  {
    // without a target the translation goes to English
    const w = await wired(sttMock({ transcript: TRANSLATED_TRANSCRIPT, audioMs: 900 }))
    await w.fetch(audioForm(TRANSLATE, { model: "soniox-transcribe" }))
    assert.deepEqual(jsonBody(findCall(w.calls, "POST", "/v1/transcriptions")).translation, { type: "one_way", target_language: "en" })
  }
  {
    // no translated tokens: the transcript text stands
    const out = { transcription: { audio_duration_ms: 900, status: "completed" }, transcript: { text: "你好世界", tokens: [{ text: "你好", start_ms: 0, end_ms: 400, translation_status: "none" }, { text: "世界", start_ms: 400, end_ms: 900, translation_status: "none" }] } }
    assert.deepEqual(I.transcriptBody(out, { format: "json", translate: true }).body, { text: "你好世界" })
  }
  {
    // srt fallback when there are no tokens at all
    const out = { transcription: { audio_duration_ms: 2000, status: "completed" }, transcript: { text: "Just text." } }
    assert.equal(I.transcriptBody(out, { format: "srt" }).body, "1\n00:00:00,000 --> 00:00:02,000\nJust text.\n\n")
  }
})

test("transcribe: a transcription that ends as error or failed carries the job's error_type and message", async () => {
  {
    const { fetch, calls } = await wired(sttMock({ states: [{ status: "processing" }, { status: "error", error_type: "file_download_failed", error_message: "Could not download the audio" }] }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("x-magpie-sign-in"), null)
    const body = await res.json()
    assert.equal(body.error.code, "file_download_failed")
    assert.equal(body.error.message, "Soniox transcription tr-1 ended as error (file_download_failed): Could not download the audio")
    assert.ok(findCall(calls, "DELETE", "/v1/transcriptions/tr-1"))
    assert.ok(findCall(calls, "DELETE", "/v1/files/file-1"))
    assert.equal(findCall(calls, "GET", "/v1/transcriptions/tr-1/transcript"), undefined)
  }
  {
    const { fetch } = await wired(sttMock({ states: [{ status: "failed", error_type: "invalid_audio_file", error_message: "Bad audio" }] }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.code, "invalid_audio_file")
    assert.equal(body.error.message, "Soniox transcription tr-1 ended as failed (invalid_audio_file): Bad audio")
  }
  {
    const { fetch } = await wired(sttMock({ states: [{ status: "error", error_type: "project_monthly_budget_exhausted", error_message: "Budget reached" }] }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 402)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.match((await res.json()).error.message, /Budget reached.*org\/billing\/overview/)
  }
  {
    // a failed job without error_type is still a bad gateway, not a success
    const { fetch } = await wired(sttMock({ states: [{ status: "error" }] }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 502)
    assert.match((await res.json()).error.message, /^Soniox transcription tr-1 ended as error$/)
  }
})

test("transcribe: keep_files leaves the upload and transcription on Soniox (legacy option and magpie switch)", async () => {
  {
    const { fetch, calls } = await wired(sttMock({}), { options: { keep_files: true } })
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 200)
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0)
  }
  {
    const seen = []
    const input = { magpie: { option: (prov, key) => { seen.push([prov, key]); return key === "keep_files" ? true : undefined } } }
    const { fetch, calls } = await wired(sttMock({}), { input })
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 200)
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0)
    assert.ok(seen.some(([prov, key]) => prov === "soniox" && key === "keep_files"))
    assert.ok(seen.some(([prov, key]) => prov === "soniox" && key === "diarization"))
  }
  {
    // either the plugin option or the switch turns it on
    const input = { magpie: { option: (prov, key) => (key === "diarization" ? true : undefined) } }
    const { fetch, calls } = await wired(sttMock({ transcript: SPEAKER_TRANSCRIPT }), { input, options: { diarization: false } })
    await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(jsonBody(findCall(calls, "POST", "/v1/transcriptions")).enable_speaker_diarization, true)
  }
  {
    const input = { magpie: { option: () => false } }
    const { fetch, calls } = await wired(sttMock({}), { input, options: { diarization: true } })
    await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(jsonBody(findCall(calls, "POST", "/v1/transcriptions")).enable_speaker_diarization, true)
  }
})

test("transcribe: failures after the upload still clean the file up", async () => {
  {
    const refuse = { status: 400, body: { status_code: 400, error_type: "invalid_request", message: "Invalid request", validation_errors: [{ error_type: "invalid_request", location: "model", message: "unknown model" }] } }
    const { fetch, calls } = await wired(sttMock({ createRefuse: refuse }))
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.message, "Soniox transcription create failed: Invalid request (model: unknown model)")
    assert.equal(res.headers.get("x-magpie-sign-in"), null)
    assert.ok(findCall(calls, "DELETE", "/v1/files/file-1"))
    assert.equal(findCall(calls, "DELETE", "/v1/transcriptions/tr-1"), undefined)
  }
  {
    const handler = (call) => {
      if (pathOf(call) === "/v1/files") return { status: 401, body: { status_code: 401, error_type: "unauthenticated", message: "Invalid API key" } }
      return { status: 500, body: {} }
    }
    const { fetch, calls } = await wired(handler)
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.match((await res.json()).error.message, /^Soniox file upload failed: Invalid API key — create a key at/)
    assert.equal(calls.length, 1)
  }
  {
    // a missing transcript read: 404 is not retried
    const base = sttMock({})
    const handler = (call) => {
      if (pathOf(call) === "/v1/transcriptions/tr-1/transcript") return { status: 404, body: { status_code: 404, error_type: "transcription_not_found", message: "Not found" } }
      return base(call)
    }
    const { fetch, calls } = await wired(handler)
    const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(res.status, 404)
    assert.match((await res.json()).error.message, /^Soniox transcript read failed: Not found/)
    assert.ok(findCall(calls, "DELETE", "/v1/transcriptions/tr-1"))
  }
})

test("transcribe: bad forms are refused before reaching Soniox", async () => {
  const { fetch, calls } = await wired(sttMock({}))
  const noFile = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", file: null }))
  assert.equal(noFile.status, 400)
  assert.match((await noFile.json()).error.message, /file is the recording, and it is missing/)
  const empty = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", file: new Blob([]) }))
  assert.equal(empty.status, 400)
  assert.match((await empty.json()).error.message, /empty/)
  const fmt = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe", response_format: "xml" }))
  assert.equal(fmt.status, 400)
  assert.match((await fmt.json()).error.message, /response_format is one of json, text, verbose_json, srt, vtt, not xml/)
  const notForm = await fetch(new Request(TRANSCRIBE, { method: "POST", body: "plain", headers: { "content-type": "text/plain" } }))
  assert.equal(notForm.status, 400)
  assert.match((await notForm.json()).error.message, /multipart\/form-data/)
  assert.equal(calls.length, 0)
})

test("transcribe: transient poll errors (503, network) are retried until the job completes", async () => {
  const { fetch, calls } = await wired(sttMock({ states: ["http503", "processing", "http503", "completed"] }))
  const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
  assert.equal(res.status, 200)
  assert.equal(calls.filter((c) => c.method === "GET" && pathOf(c) === "/v1/transcriptions/tr-1").length, 4)
  {
    // persistent 503s end at the deadline with the last Soniox error
    const w = await wired(sttMock({ states: ["http503"] }), { options: { pollTimeoutMs: 60 } })
    const r = await w.fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
    assert.equal(r.status, 503)
    const body = await r.json()
    assert.match(body.error.message, /^Soniox transcription status failed: busy/)
    assert.equal(body.error.code, "service_unavailable")
    assert.ok(findCall(w.calls, "DELETE", "/v1/transcriptions/tr-1"))
    assert.ok(findCall(w.calls, "DELETE", "/v1/files/file-1"))
  }
})

test("transcribe: a job that never finishes times out with 504 and still cleans up", async () => {
  const { fetch, calls } = await wired(sttMock({ states: ["processing"] }), { options: { pollIntervalMs: 10, pollTimeoutMs: 60 } })
  const res = await fetch(audioForm(TRANSCRIBE, { model: "soniox-transcribe" }))
  assert.equal(res.status, 504)
  assert.match((await res.json()).error.message, /did not finish within 60ms/)
  assert.ok(findCall(calls, "DELETE", "/v1/transcriptions/tr-1"))
  assert.ok(findCall(calls, "DELETE", "/v1/files/file-1"))
})

test("runTranscription: a public audio_url skips the upload and deletes only the transcription", async () => {
  const { send, calls } = recorder(sttMock({}))
  const out = await I.runTranscription({
    send,
    key: "k",
    opts: I.resolveOpts({ pollIntervalMs: 10 }),
    job: { audioUrl: "https://example.com/a.mp3", model: "stt-async-v6", hints: [], hintsStrict: false, diarization: false, languageIdentification: true, keepFiles: false },
  })
  assert.equal(out.model, "stt-async-v6")
  assert.equal(out.transcription.status, "completed")
  assert.deepEqual(calls.map((c) => `${c.method} ${pathOf(c)}`), [
    "POST /v1/transcriptions",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1",
    "GET /v1/transcriptions/tr-1/transcript",
    "DELETE /v1/transcriptions/tr-1",
  ])
  assert.deepEqual(jsonBody(calls[0]), {
    model: "stt-async-v6",
    audio_url: "https://example.com/a.mp3",
    enable_speaker_diarization: false,
    enable_language_identification: true,
  })
})

// ---- the account's live models -----------------------------------------------

test("provider.models: lists only current models, keeps the aliases, and caches per key", async () => {
  const { p, calls } = await wired(catalogMock)
  const rows = await p.provider.models({ id: "soniox", models: {} }, { auth: { type: "api", key: "k1" } })
  assert.deepEqual(Object.keys(rows), ["soniox-tts", "soniox-transcribe"])
  assert.equal(calls.length, 2)
  for (const c of calls) assert.equal(c.headers.get("authorization"), "Bearer k1")

  const speak = rows["soniox-tts"]
  assert.equal(speak.id, "soniox-tts")
  assert.equal(speak.providerID, "soniox")
  assert.deepEqual(speak.api, { id: "tts-rt-v2", url: "https://api.soniox.com/v1", npm: "@ai-sdk/openai-compatible" })
  assert.deepEqual(speak.modalities, { input: ["text"], output: ["audio"] })
  assert.equal(speak.capabilities.output.audio, true)
  assert.equal(speak.capabilities.output.text, false)
  assert.equal(speak.capabilities.input.text, true)
  assert.equal(speak.tag, "2 voices")
  assert.deepEqual(speak.limit, { context: 0, output: 0 })
  assert.deepEqual(speak.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } })

  const listen = rows["soniox-transcribe"]
  assert.equal(listen.api.id, "stt-async-v6")
  assert.equal(listen.tag, "3 languages")
  assert.deepEqual(listen.modalities, { input: ["audio"], output: [] })
  assert.equal(listen.capabilities.input.audio, true)
  assert.equal(listen.capabilities.output.text, false)
  assert.equal(listen.capabilities.output.audio, false)

  assert.equal("soniox-transcribe-v5" in rows, false, "a deprecated generation is skipped while v6 is listed")
  assert.equal("soniox-tts-rt-v1" in rows, false, "aliased TTS models are skipped")
  assert.equal("soniox-transcribe-rt-v6" in rows, false, "real-time STT models are skipped")
  assert.equal("soniox-transcribe-v3" in rows, false, "aliased STT models are skipped")
  for (const r of Object.values(rows)) assert.equal(r.capabilities.output.text, false, `${r.id} is not a chat model`)

  // cached: a second call makes no requests
  await p.provider.models({}, { auth: { type: "api", key: "k1" } })
  assert.equal(calls.length, 2)
  // another key reads its own list
  await p.provider.models({}, { auth: { type: "api", key: "k2" } })
  assert.equal(calls.length, 4)
})

test("provider.models: lists only the newest version of each family; other current models get their own row", async () => {
  const handler = (call) => {
    if (call.url.endsWith("/v1/tts-models")) {
      return { status: 200, body: { models: [
        { id: "tts-rt-v3", name: "TTS RT v3", aliased_model_id: null, voices: [{ id: "Maya" }], languages: ["en"] },
        { id: "tts-rt-v2", name: "TTS RT v2", aliased_model_id: null, voices: [{ id: "Maya" }], languages: ["en"] },
      ] } }
    }
    if (call.url.endsWith("/v1/models")) {
      return { status: 200, body: { models: [
        { id: "stt-async-v7", name: "Speech-to-Text Async v7", aliased_model_id: null, transcription_mode: "async", languages: ["en", "zh"] },
        { id: "stt-async-v6", name: "Speech-to-Text Async v6", aliased_model_id: null, transcription_mode: "async", languages: ["en", "zh", "ja", "fr"] },
        { id: "stt-async-v5", name: "Speech-to-Text Async v5", aliased_model_id: null, transcription_mode: "async", languages: ["en"] },
        { id: "stt-async-lite-v1", name: "Speech-to-Text Async Lite v1", aliased_model_id: null, transcription_mode: "async", languages: ["en"] },
        { id: "stt-rt-v7", name: "Speech-to-Text Real-time v7", aliased_model_id: null, transcription_mode: "real_time", languages: [] },
      ] } }
    }
    return { status: 404, body: {} }
  }
  const { p } = await wired(handler)
  const rows = await p.provider.models({}, { auth: { type: "api", key: "k" } })
  assert.deepEqual(Object.keys(rows), [
    "soniox-tts", "soniox-transcribe", "soniox-tts-rt-v3", "soniox-transcribe-v7", "soniox-transcribe-lite-v1",
  ])
  // the stable rows keep the configured model, with its tag from the catalog
  assert.equal(rows["soniox-tts"].api.id, "tts-rt-v2")
  assert.equal(rows["soniox-tts"].tag, "1 voice")
  assert.equal(rows["soniox-transcribe"].api.id, "stt-async-v6")
  assert.equal(rows["soniox-transcribe"].tag, "4 languages")
  // a newer generation is listed as an extra row; the alias it replaced is not
  assert.equal(rows["soniox-tts-rt-v3"].name, "Soniox TTS RT v3")
  assert.equal(rows["soniox-transcribe-v7"].name, "Soniox Speech-to-Text Async v7")
  assert.equal(rows["soniox-transcribe-v7"].tag, "2 languages")
  assert.equal("soniox-transcribe-v6" in rows, false, "the configured older generation is not repeated")
  assert.equal("soniox-transcribe-v5" in rows, false, "deprecated generation hidden")
  assert.equal("soniox-transcribe-rt-v7" in rows, false, "real-time STT models are skipped")
  // a family with no newer version stays listed
  assert.equal(rows["soniox-transcribe-lite-v1"].api.id, "stt-async-lite-v1")
})

test("provider.models: a configured model that Soniox aliased still gets its row; the alias gets the current one", async () => {
  const { p } = await wired(catalogMock, { options: { ttsModel: "tts-rt-v1" } })
  const rows = await p.provider.models({}, { auth: { type: "api", key: "k" } })
  assert.deepEqual(Object.keys(rows), ["soniox-tts", "soniox-transcribe", "soniox-tts-rt-v2"])
  assert.equal(rows["soniox-tts"].api.id, "tts-rt-v1")
  assert.equal(rows["soniox-tts-rt-v2"].api.id, "tts-rt-v2")
  assert.equal(rows["soniox-tts-rt-v2"].name, "Soniox TTS RT v2")
  assert.equal(rows["soniox-tts-rt-v2"].tag, "2 voices")
  assert.deepEqual(rows["soniox-tts-rt-v2"].modalities, { input: ["text"], output: ["audio"] })
})

test("provider.models: keeps the provider's other models and the previous rows when there is no account", async () => {
  const { p, calls } = await wired(catalogMock)
  const rows = await p.provider.models({ models: { custom: { id: "custom" } } }, { auth: { type: "api", key: "k" } })
  assert.deepEqual(rows.custom, { id: "custom" })
  assert.ok(rows["soniox-tts"] && rows["soniox-transcribe"])
  assert.equal(calls.length, 2)

  assert.deepEqual(Object.keys(await p.provider.models(undefined, {})), ["soniox-tts", "soniox-transcribe"])
  const mine = { custom: { id: "custom" } }
  assert.equal(await p.provider.models({ models: mine }, { auth: undefined }), mine)
  assert.equal(calls.length, 2, "no account: no request")
})

test("provider.models: a refused key marks the sign-in expired; other failures keep the old list", async () => {
  {
    const handler = () => ({ status: 401, body: { status_code: 401, error_type: "unauthenticated", message: "Invalid API key" } })
    const { p } = await wired(handler)
    await assert.rejects(p.provider.models({}, { auth: { type: "api", key: "bad" } }), (e) => {
      assert.equal(e.signIn, "expired")
      assert.match(e.message, /^Soniox refused this API key: /)
      assert.match(e.message, /Invalid API key/)
      return true
    })
  }
  {
    const handler = () => ({ status: 500, body: { message: "boom" } })
    const { p } = await wired(handler)
    await assert.rejects(p.provider.models({}, { auth: { type: "api", key: "k" } }), (e) => {
      assert.equal(e.signIn, undefined)
      assert.match(e.message, /^Soniox could not list its models: /)
      return true
    })
  }
  {
    // a failure is not cached: the next call tries again
    let fail = true
    const handler = (call) => (fail ? { status: 500, body: { message: "boom" } } : catalogMock(call))
    const { p, calls } = await wired(handler)
    await assert.rejects(p.provider.models({}, { auth: { type: "api", key: "k" } }))
    fail = false
    const rows = await p.provider.models({}, { auth: { type: "api", key: "k" } })
    assert.ok(rows["soniox-tts"])
    assert.equal(calls.length, 4)
  }
})

// ---- usage card --------------------------------------------------------------

const usageMock = ({ summary, balance } = {}) => (call) => {
  if (call.url.includes("/v1/usage/summary")) {
    return summary ?? { status: 200, body: { total: { total_cost_usd: "2.4922830000", total_num_requests: 241, days: [], cost_usd: [] }, models: [] } }
  }
  if (call.url.includes("/v1/organization/balance")) {
    return balance ?? { status: 403, body: { status_code: 403, error_type: "permission_denied", message: "Not allowed" } }
  }
  return { status: 404, body: {} }
}

test("auth.usage: this month's spend and request count; a 403 balance is left out quietly", async () => {
  const { p, calls } = await wired(usageMock())
  const out = await p.auth.usage(async () => ({ type: "api", key: "k-u" }))
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  assert.deepEqual(out, {
    plan: "Pay as you go",
    windows: [{
      name: "This month",
      display: "$2.49 spent · 241 requests",
      startsAt: start.toISOString(),
      resetsAt: next.toISOString(),
      span: Math.round((next.getTime() - start.getTime()) / 1000),
    }],
  })
  assert.equal(out.balance, undefined)
  assert.equal(out.actions, undefined)
  assert.equal(calls.length, 2)
})

test("auth.usage: the summary request asks for the current UTC month and both reads run with the key", async () => {
  const { p, calls } = await wired(usageMock())
  const out = await p.auth.usage(async () => ({ type: "api", key: "k-u" }))
  assert.equal(out.windows.length, 1)
  const summary = calls.find((c) => c.url.includes("/v1/usage/summary"))
  const u = new URL(summary.url)
  assert.equal(u.searchParams.get("start_time"), new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString())
  const end = new Date(u.searchParams.get("end_time"))
  assert.ok(end.getTime() >= Date.now() - 5000 && end.getTime() <= Date.now() + 5000, "end_time is now")
  assert.equal(summary.headers.get("authorization"), "Bearer k-u")
  const balance = calls.find((c) => c.url.includes("/v1/organization/balance"))
  assert.equal(balance.headers.get("authorization"), "Bearer k-u")
})

test("auth.usage: balance shows when the key may read it, and the exhausted note when it is spent", async () => {
  {
    const { p } = await wired(usageMock({ balance: { status: 200, body: { available_balance_usd: "12.40", free_balance_usd: "0.00", used_balance_usd: "1.00", invoice_billing_enabled: false, balance_exhausted: false } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.balance, "$12.40")
    assert.equal(out.error, undefined)
  }
  {
    const { p } = await wired(usageMock({ balance: { status: 200, body: { available_balance_usd: "0.00", invoice_billing_enabled: false, balance_exhausted: true } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.balance, "$0.00")
    assert.match(out.error, /exhausted/)
  }
  {
    const { p } = await wired(usageMock({ balance: { status: 200, body: { available_balance_usd: "99.00", invoice_billing_enabled: true } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.balance, undefined, "invoice billing has no prepaid balance")
  }
  {
    const { p } = await wired(usageMock({ summary: { status: 200, body: { total: { total_cost_usd: "0", total_num_requests: 0 } } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.windows[0].display, "$0.00 spent")
  }
})

test("auth.usage: refusal, outage and the billing button", async () => {
  {
    const { p } = await wired(usageMock({ summary: { status: 401, body: { status_code: 401, error_type: "unauthenticated", message: "Invalid API key" } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.signIn, "expired")
    assert.match(out.error, /refused this API key: Invalid API key/)
    assert.deepEqual(out.windows, [])
  }
  {
    const { p } = await wired(usageMock({ summary: { status: 500, body: { message: "boom" } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.match(out.error, /Soniox answered HTTP 500 reading usage: boom/)
    assert.deepEqual(out.windows, [])
    assert.equal(out.signIn, undefined)
  }
  {
    const { p } = await wired(usageMock({ summary: { status: 403, body: { status_code: 403, error_type: "permission_denied", message: "Not allowed" } } }))
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.equal(out.signIn, "kept")
    assert.match(out.error, /HTTP 403/)
  }
  {
    const handler = async () => {
      throw new TypeError("fetch failed", { cause: new Error("ENOTFOUND") })
    }
    const { p } = await wired(handler)
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.match(out.error, /Soniox is unreachable: ENOTFOUND/)
    assert.deepEqual(out.windows, [])
  }
  {
    const input = { magpie: { cardActions: true } }
    const { p } = await wired(usageMock(), { input })
    const out = await p.auth.usage(async () => ({ type: "api", key: "k" }))
    assert.deepEqual(out.actions, [{ id: "billing", label: "Billing & credits", labels: { zh: "账单与额度" } }])
  }
  {
    const p = await SonioxSpeechPlugin({}, {})
    assert.deepEqual(await p.auth.usage(async () => undefined), {})
  }
})

// ---- tools for every agent ---------------------------------------------------

test("tools: transcribe, speak and voices have descriptions, JSON Schema args and execute", async () => {
  const p = await SonioxSpeechPlugin({}, {})
  assert.deepEqual(Object.keys(p.tool).sort(), ["speak", "transcribe", "voices"])
  for (const [name, def] of Object.entries(p.tool)) {
    assert.match(name, /^[A-Za-z0-9_-]{1,48}$/)
    assert.ok(typeof def.description === "string" && def.description.length > 30, name)
    assert.equal(typeof def.execute, "function", name)
    assert.equal(def.args.type, "object", name)
    assert.ok(def.args.properties && Object.keys(def.args.properties).length > 0, name)
  }
  assert.deepEqual(p.tool.speak.args.required, ["text"])
  assert.equal(p.tool.transcribe.args.required, undefined)
  assert.deepEqual(p.tool.speak.args.properties.format.enum, ["mp3", "wav", "opus", "aac", "flac", "pcm"])
  assert.equal(p.tool.transcribe.args.properties.file.type, "string")
  assert.equal(p.tool.voices.args.properties.limit.type, "integer")
  assert.ok(p.tool.transcribe.args.properties.response_format.enum.includes("srt"))
})

test("speak tool: saves the audio, returns it inline when small, and reports usage to magpie", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soniox-tts-"))
  try {
    const sent = []
    const input = { magpie: { usage: (prov, call) => sent.push([prov, call]) } }
    const bytes = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3])
    const { p: p2, calls: calls2 } = await wired((call) => (call.url === "https://tts-rt.soniox.com/tts" ? new Response(bytes, { status: 200, headers: { "content-type": "audio/mpeg" } }) : { status: 404, body: {} }), { input })
    const out = await withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", () =>
      p2.tool.speak.execute({ text: "Hello there", voice: "Maya", language: "en", format: "mp3", output_dir: dir }, { directory: dir, abort: new AbortController().signal }),
    ))
    const summary = JSON.parse(out.output)
    assert.equal(summary.format, "mp3")
    assert.equal(summary.mime, "audio/mpeg")
    assert.equal(summary.model, "tts-rt-v2")
    assert.equal(summary.voice, "Maya")
    assert.equal(summary.language, "en")
    assert.equal(summary.bytes, bytes.length)
    assert.equal(dirname(summary.file), dir)
    assert.match(basename(summary.file), /^soniox-tts-\d{8}-\d{6}-[a-z0-9]{4}\.mp3$/)
    assert.deepEqual(new Uint8Array(readFileSync(summary.file)), bytes)
    assert.equal(out.content.length, 1)
    assert.equal(out.content[0].type, "audio")
    assert.equal(out.content[0].mimeType, "audio/mpeg")
    assert.deepEqual(new Uint8Array(Buffer.from(out.content[0].data, "base64")), bytes)

    assert.equal(calls2.length, 1)
    const call = calls2[0]
    assert.equal(call.headers.get("authorization"), "Bearer tool-key")
    assert.deepEqual(JSON.parse(call.body), {
      model: "tts-rt-v2", language: "en", voice: "Maya", audio_format: "mp3", text: "Hello there",
      sample_rate: 24000, bitrate: 128000,
    })
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], "soniox")
    assert.equal(sent[0][1].kind, "tts")
    assert.equal(sent[0][1].model, "soniox-tts")
    assert.equal(sent[0][1].status, 200)
    assert.equal(typeof sent[0][1].ms, "number")

    // the default output_dir resolves from the home folder
    const { p: p3, calls: calls3 } = await wired((call) => (call.url === "https://tts-rt.soniox.com/tts" ? new Response(bytes, { status: 200, headers: { "content-type": "audio/mpeg" } }) : { status: 404, body: {} }))
    const out3 = await withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", () => p3.tool.speak.execute({ text: "Hi" }, {})))
    const file3 = JSON.parse(out3.output).file
    assert.equal(dirname(file3), join(dir, "soniox-output"))
    assert.ok(existsSync(file3))
    // default format mp3, default voice and language
    assert.equal(JSON.parse(calls3[0].body).voice, "Maya")
    assert.equal(JSON.parse(calls3[0].body).language, "zh")
    // pcm saves with a .pcm extension
    const out4 = await withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", () => p3.tool.speak.execute({ text: "Hi", format: "pcm", output_dir: dir }, {})))
    assert.ok(JSON.parse(out4.output).file.endsWith(".pcm"))
    assert.equal(JSON.parse(out4.output).format, "pcm_s16le")
    // big audio is not inlined
    const big = new Uint8Array(2_000_001)
    const { p: p5 } = await wired((call) => (call.url === "https://tts-rt.soniox.com/tts" ? new Response(big, { status: 200, headers: { "content-type": "audio/mpeg" } }) : { status: 404, body: {} }))
    const out5 = await withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", () => p5.tool.speak.execute({ text: "Hi", output_dir: dir }, {})))
    assert.equal(out5.content, undefined)
    assert.equal(JSON.parse(out5.output).bytes, 2_000_001)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("speak tool: a refusal is thrown with Soniox's words and reported as the call's status", async () => {
  const sent = []
  const input = { magpie: { usage: (prov, call) => sent.push([prov, call]) } }
  const { p } = await wired(() => ({ status: 401, body: { error_code: 401, error_type: "unauthenticated", error_message: "Invalid API key" } }), { input })
  await assert.rejects(
    withEnv("SONIOX_API_KEY", "tool-key", () => p.tool.speak.execute({ text: "Hi" }, { directory: tmpdir() })),
    /Invalid API key.*create a key/,
  )
  assert.equal(sent.length, 1)
  assert.equal(sent[0][1].kind, "tts")
  assert.equal(sent[0][1].status, 401)
  assert.match(sent[0][1].error, /Invalid API key/)
})

test("transcribe tool: a local file resolves from the home folder; args reach Soniox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soniox-stt-"))
  try {
    writeFileSync(join(dir, "clip.wav"), Buffer.from([1, 2, 3, 4, 5]))
    writeFileSync(join(dir, "empty.wav"), Buffer.alloc(0))
    const { p, calls } = await wired(sttMock({}))
    const run = (args) => withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", () => p.tool.transcribe.execute(args, { abort: new AbortController().signal })))
    const out = await run({ file: "clip.wav", response_format: "text", diarize: true, translate_to: "en", context: "Names: Magpie" })
    assert.equal(out, "Hello world. Next line.")
    const up = findCall(calls, "POST", "/v1/files")
    assert.equal(up.body.get("file").name, "clip.wav")
    const create = jsonBody(findCall(calls, "POST", "/v1/transcriptions"))
    assert.deepEqual(create, {
      model: "stt-async-v6",
      file_id: "file-1",
      enable_speaker_diarization: true,
      enable_language_identification: true,
      context: "Names: Magpie",
      translation: { type: "one_way", target_language: "en" },
    })
    // an absolute path works too, and json is pretty-printed
    writeFileSync(join(dir, "b.mp3"), Buffer.from([9, 9, 9]))
    const out2 = await run({ file: join(dir, "b.mp3"), response_format: "json" })
    assert.equal(out2.trim(), JSON.stringify({ text: "Hello world. Next line." }, null, 2))

    // errors before any request
    await assert.rejects(run({}), /Give a local file path/)
    await assert.rejects(run({ file: "nope.wav" }), /Could not read the audio file/)
    await assert.rejects(run({ file: "empty.wav" }), /is empty/)
    await assert.rejects(run({ file: "clip.wav", response_format: "xml" }), /response_format is one of/)
    await assert.rejects(run({ file: "clip.wav", url: "https://example.com/a.mp3" }), /not both/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tools: local paths stay inside the home folder and local files are supported audio formats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soniox-tools-"))
  try {
    writeFileSync(join(dir, "notes.txt"), "not audio")
    writeFileSync(join(dir, "clip.wav"), Buffer.from([1, 2, 3]))
    const { p, calls } = await wired(catalogMock)
    const inHome = (fn) => withEnv("HOME", dir, () => withEnv("SONIOX_API_KEY", "tool-key", fn))
    const transcribe = (args) => inHome(() => p.tool.transcribe.execute(args, {}))
    const speak = (args) => inHome(() => p.tool.speak.execute(args, {}))

    // escapes, paths elsewhere, and non-audio files are refused before any request
    await assert.rejects(transcribe({ file: "../clip.wav" }), /outside the home folder/)
    await assert.rejects(transcribe({ file: join(tmpdir(), "outside.wav") }), /outside the home folder/)
    await assert.rejects(transcribe({ file: "notes.txt" }), /not a supported audio file/)
    await assert.rejects(speak({ text: "Hi", output_dir: "../escape" }), /outside the home folder/)
    await assert.rejects(speak({ text: "Hi", output_dir: tmpdir() }), /outside the home folder/)
    assert.equal(calls.length, 0)
    assert.equal(existsSync(join(dir, "..", "escape")), false)

    // a relative output_dir inside the home folder works
    const out = await speak({ text: "Hi", output_dir: "made/audio" })
    assert.equal(dirname(JSON.parse(out.output).file), join(dir, "made", "audio"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("transcribe tool: a public URL skips the upload; usage is reported to magpie when it is there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "soniox-stt-"))
  try {
    const sent = []
    const input = { magpie: { usage: (prov, call) => sent.push([prov, call]) } }
    const { p, calls } = await wired(sttMock({}), { input })
    const out = await withEnv("SONIOX_API_KEY", "tool-key", () =>
      p.tool.transcribe.execute({ url: "https://example.com/a.mp3", languages: ["en", "es"], model: "soniox-transcribe-v5" }, { directory: dir, abort: new AbortController().signal }),
    )
    assert.equal(out, "Hello world. Next line.")
    assert.equal(findCall(calls, "POST", "/v1/files"), undefined)
    const create = jsonBody(findCall(calls, "POST", "/v1/transcriptions"))
    assert.equal(create.audio_url, "https://example.com/a.mp3")
    assert.equal(create.model, "stt-async-v5")
    assert.deepEqual(create.language_hints, ["en", "es"])
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], "soniox")
    assert.equal(sent[0][1].kind, "stt")
    assert.equal(sent[0][1].model, "soniox-transcribe")
    assert.equal(sent[0][1].status, 200)

    // a failure is reported with its status
    const failing = await wired(sttMock({ states: [{ status: "error", error_type: "invalid_audio_file", error_message: "Bad audio" }] }), { input })
    await assert.rejects(withEnv("SONIOX_API_KEY", "tool-key", () => failing.p.tool.transcribe.execute({ file: "https://example.com/a.mp3" }, { directory: dir })), /ended as error \(invalid_audio_file\)/)
    assert.equal(sent[1][1].status, 400)
    assert.match(sent[1][1].error, /invalid_audio_file/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("voices tool: pages through shared and cloned voices, filters by search and limit", async () => {
  const handler = (call) => {
    const u = new URL(call.url)
    if (u.pathname === "/v1/shared-voices") {
      if (!u.searchParams.get("cursor")) {
        return { status: 200, body: { voices: [{ id: "Daniel", gender: "male", accent: "british", age: "middle_aged", use_case: ["narration"], style: ["warm"], description: "A warm British voice" }], next_page_cursor: "c2" } }
      }
      return { status: 200, body: { voices: [{ id: "Nina", gender: "female" }], next_page_cursor: null } }
    }
    if (u.pathname === "/v1/voices") {
      return { status: 200, body: { voices: [{ id: "uuid-1", name: "MyClone", models: [{ model: "tts-rt-v2", status: "ready" }] }], next_page_cursor: null } }
    }
    return { status: 404, body: {} }
  }
  const { p, calls } = await wired(handler)
  await withEnv("SONIOX_API_KEY", "tool-key", async () => {
    const all = await p.tool.voices.execute({}, {})
    assert.equal(all.split("\n")[0], "Voices (2 shared for tts-rt-v2, 1 cloned):")
    assert.match(all, /^Daniel {2}male, british, middle aged {2}use: narration; style: warm {2}— A warm British voice$/m)
    assert.match(all, /^Nina {2}female$/m)
    assert.match(all, /^MyClone {2}cloned voice, id: uuid-1 {2}ready for: tts-rt-v2$/m)
    assert.equal(all.split("\n").length, 4)

    const shared = calls.filter((c) => pathOf(c) === "/v1/shared-voices")
    assert.equal(shared.length, 2)
    assert.equal(new URL(shared[0].url).searchParams.get("model"), "tts-rt-v2")
    assert.equal(new URL(shared[1].url).searchParams.get("cursor"), "c2")
    assert.equal(shared[0].headers.get("authorization"), "Bearer tool-key")

    const found = await p.tool.voices.execute({ search: "DANIEL" }, {})
    assert.equal(found.split("\n")[0], 'Voices (2 shared for tts-rt-v2, 1 cloned) matching "daniel":')
    assert.equal(found.split("\n").length, 2)

    const none = await p.tool.voices.execute({ search: "zzz" }, {})
    assert.match(none, /No voices match\./)

    const one = await p.tool.voices.execute({ limit: 1 }, {})
    assert.equal(one.split("\n").length, 3)
    assert.match(one, /… 2 more; narrow with search or raise limit\.$/)

    const v1 = await p.tool.voices.execute({ model: "tts-rt-v1", limit: 300 }, {})
    assert.match(v1.split("\n")[0], /tts-rt-v1/)

    const clonedByModel = await p.tool.voices.execute({ search: "tts-rt-v2" }, {})
    assert.match(clonedByModel, /MyClone/)
  })
})

test("voices tool: a refused catalogue read is thrown with Soniox's words", async () => {
  const { p } = await wired(() => ({ status: 401, body: { status_code: 401, error_type: "unauthenticated", message: "Invalid API key" } }))
  await assert.rejects(withEnv("SONIOX_API_KEY", "tool-key", () => p.tool.voices.execute({}, {})), /Soniox could not list the voices of tts-rt-v2: Invalid API key/)
})

// ---- helpers -----------------------------------------------------------------

test("speechRoute recognises the three audio routes and nothing else", () => {
  assert.equal(I.speechRoute("https://api.soniox.com/v1/audio/speech"), "speech")
  assert.equal(I.speechRoute("https://api.soniox.com/v1/audio/transcriptions?x=1"), "transcriptions")
  assert.equal(I.speechRoute("https://api.soniox.com/v1/audio/translations"), "translations")
  assert.equal(I.speechRoute("https://api.soniox.com/v1/chat/completions"), "")
  assert.equal(I.speechRoute("not a url"), "")
})

test("model id resolvers", () => {
  const o = I.resolveOpts({})
  assert.equal(I.ttsModelOf("tts-1", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("tts-1-hd", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("gpt-4o-mini-tts", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("whisper-1", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf(undefined, o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("soniox-tts", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("soniox-tts-rt-v2", o), "tts-rt-v2")
  assert.equal(I.ttsModelOf("soniox-tts-rt-v1", o), "tts-rt-v1")
  assert.equal(I.ttsModelOf("tts-rt-v1", o), "tts-rt-v1")
  const o1 = I.resolveOpts({ ttsModel: "tts-rt-v1", sttModel: "stt-async-v5" })
  assert.equal(I.ttsModelOf("soniox-tts", o1), "tts-rt-v1")
  assert.equal(I.ttsModelOf("tts-1", o1), "tts-rt-v1")
  assert.equal(I.ttsModelOf("soniox-tts-rt-v2", o1), "tts-rt-v2")
  assert.equal(I.ttsModelOf("soniox-tts-rt-v1", o1), "tts-rt-v1")

  assert.equal(I.sttModelOf("soniox-transcribe", o), "stt-async-v6")
  assert.equal(I.sttModelOf("soniox-transcribe", o1), "stt-async-v5")
  assert.equal(I.sttModelOf("", o), "stt-async-v6")
  assert.equal(I.sttModelOf("soniox-transcribe-v5", o), "stt-async-v5")
  assert.equal(I.sttModelOf("soniox-transcribe-async-v5", o), "stt-async-v5")
  assert.equal(I.sttModelOf("soniox-transcribe-stt-async-v5", o), "stt-async-v5")
  assert.equal(I.sttModelOf("soniox-stt-async-v5", o), "stt-async-v5")
  assert.equal(I.sttModelOf("stt-async-v5", o), "stt-async-v5")
  assert.equal(I.sttModelOf("stt-rt-v6", o), "stt-async-v6")
  assert.equal(I.sttModelOf("whisper-1", o), "stt-async-v6")
  assert.equal(I.sttModelOf("gpt-4o-transcribe", o), "stt-async-v6")
  // a dated model keeps its whole id
  assert.equal(I.sttModelOf("soniox-transcribe-v6-2026-02-01", o), "stt-async-v6-2026-02-01")
  assert.equal(I.sttModelOf("stt-async-v6-2026-02-01", o), "stt-async-v6-2026-02-01")
  // what isn't a model id is not sent to Soniox as one
  assert.equal(I.sttModelOf("soniox-transcribe-stt-async-../../x", o), "stt-async-v6")
  assert.equal(I.sttModelOf("soniox-transcribe-v6/../v5", o), "stt-async-v6")
  assert.equal(I.sttModelOf("soniox-transcribe-v6?x=1", o), "stt-async-v6")
  assert.equal(I.sttModelOf("stt-async-v6\n", o), "stt-async-v6")
  assert.equal(I.sttModelOf("soniox-transcribe-", o), "stt-async-v6")
})

test("cleanHints splits, trims, dedupes and caps at 100", () => {
  assert.deepEqual(I.cleanHints("en, es", ["es", " fr "], ["zh"], "", null, undefined), ["en", "es", "fr", "zh"])
  assert.deepEqual(I.cleanHints("zh"), ["zh"])
  assert.equal(I.cleanHints(Array.from({ length: 150 }, (_, i) => `l${i}`)).length, 100)
})

test("stamp pads to hours and milliseconds", () => {
  assert.equal(I.stamp(3723456, ","), "01:02:03,456")
  assert.equal(I.stamp(900, "."), "00:00:00.900")
  assert.equal(I.stamp(-5, "."), "00:00:00.000")
})

test("cuesOf: exact threshold behaviour and speaker normalisation", () => {
  // gap of exactly 1000ms does not split; 1001 does
  assert.equal(I.cuesOf([{ text: "a", start_ms: 0, end_ms: 500 }, { text: "b", start_ms: 1500, end_ms: 2000 }]).length, 1)
  assert.equal(I.cuesOf([{ text: "a", start_ms: 0, end_ms: 500 }, { text: "b", start_ms: 1501, end_ms: 2000 }]).length, 2)
  // speaker changes split; missing speaker is null and joins
  const sp = I.cuesOf([
    { text: "a", start_ms: 0, end_ms: 100, speaker: "1" },
    { text: "b", start_ms: 100, end_ms: 200, speaker: "" },
    { text: "c", start_ms: 200, end_ms: 300, speaker: "1" },
  ])
  assert.deepEqual(sp.map((c) => [c.speaker, c.text]), [["1", "a"], [null, "b"], ["1", "c"]])
  // long text starts a new cue once the current one reaches 84 chars
  const many = Array.from({ length: 40 }, (_, i) => ({ text: `word${i} `, start_ms: i * 100, end_ms: i * 100 + 100 }))
  const cues = I.cuesOf(many)
  assert.ok(cues.length >= 2)
  for (const c of cues.slice(0, -1)) assert.ok(c.text.length >= 84)
  // a cue longer than 7s splits at the next token
  const long = I.cuesOf([{ text: " a", start_ms: 0, end_ms: 100 }, { text: " b", start_ms: 100, end_ms: 8001 }])
  assert.equal(long.length, 2)
})

test("wordsOf groups sub-word tokens into words but leaves spacing languages and CJK alone", () => {
  const pieces = [
    { text: "H", start_ms: 210, end_ms: 270 },
    { text: "ello", start_ms: 390, end_ms: 450 },
    { text: " from", start_ms: 570, end_ms: 630 },
    { text: " Mag", start_ms: 810, end_ms: 870 },
    { text: "p", start_ms: 1110, end_ms: 1170 },
    { text: "ie,", start_ms: 1290, end_ms: 1350 },
    { text: ".", start_ms: 1350, end_ms: 1360 },
    { text: " next", start_ms: 1400, end_ms: 1500 },
  ]
  assert.deepEqual(I.wordsOf(pieces), [
    { word: "Hello", start: 0.21, end: 0.45 },
    { word: " from", start: 0.57, end: 0.63 },
    { word: " Magpie,", start: 0.81, end: 1.35 },
    { word: ".", start: 1.35, end: 1.36 },
    { word: " next", start: 1.4, end: 1.5 },
  ])
  assert.deepEqual(I.wordsOf([{ text: "你好", start_ms: 0, end_ms: 200 }, { text: "世界", start_ms: 200, end_ms: 400 }]), [
    { word: "你好", start: 0, end: 0.2 },
    { word: "世界", start: 0.2, end: 0.4 },
  ])
  assert.deepEqual(I.wordsOf([{ text: "Hi", start_ms: 0, end_ms: 100, speaker: "1" }, { text: "there", start_ms: 100, end_ms: 200, speaker: "2" }]), [
    { word: "Hi", start: 0, end: 0.1, speaker: "1" },
    { word: "there", start: 0.1, end: 0.2, speaker: "2" },
  ])
})

test("transcriptOf: joins tokens when there is no text and prefers audio_duration_ms", () => {
  const a = I.transcriptOf({ tokens: [{ text: "a", start_ms: 0, end_ms: 100 }, { text: "b", start_ms: 100, end_ms: 250 }] }, { audio_duration_ms: 2000 })
  assert.equal(a.text, "ab")
  assert.equal(a.durationMs, 2000)
  const b = I.transcriptOf({ text: "Just text." }, {})
  assert.equal(b.text, "Just text.")
  assert.equal(b.durationMs, 0)
  assert.equal(b.detectedLanguage, "")
  const c = I.transcriptOf({ tokens: [{ text: "x", start_ms: 0, end_ms: 500, language: "ja" }] }, {})
  assert.equal(c.detectedLanguage, "ja")
  assert.equal(c.durationMs, 500)
})

test("sonioxErrorMessage reads REST, TTS and validation shapes", () => {
  assert.equal(I.sonioxErrorMessage({ json: { message: "Invalid", validation_errors: [{ location: "config.model", message: "must be one of" }] } }), "Invalid (config.model: must be one of)")
  assert.equal(I.sonioxErrorMessage({ json: { error_message: "TTS said no" } }), "TTS said no")
  assert.equal(I.sonioxErrorMessage({ json: { error: { message: "nested" } } }), "nested")
  assert.equal(I.sonioxErrorMessage({ json: { detail: "d" } }), "d")
  assert.equal(I.sonioxErrorMessage({ status: 500, text: "plain failure" }), "plain failure")
  assert.equal(I.sonioxErrorMessage({ status: 503, text: "" }), "Soniox answered 503")
})

test("credentialOf: env var, magpie plugin-auth.json, named accounts", () => {
  const root = mkdtempSync(join(tmpdir(), "soniox-auth-"))
  try {
    const cfg = join(root, "cfg")
    mkdirSync(join(cfg, "magpie"), { recursive: true })
    writeFileSync(join(cfg, "magpie", "plugin-auth.json"), JSON.stringify({
      soniox: { type: "api", key: "k-one" },
      "soniox#ab12cd": { type: "api", key: "k-two" },
      openai: { type: "api", key: "nope" },
    }))
    const env = { HOME: root, XDG_CONFIG_HOME: cfg }
    assert.deepEqual(I.credentialOf({}, null, env), { type: "api", key: "k-one" })
    assert.deepEqual(I.credentialOf({}, "soniox#ab12cd", env), { type: "api", key: "k-two" })
    assert.throws(() => I.credentialOf({}, "soniox#zzz", env), /No Soniox account "soniox#zzz"\. Signed in: soniox, soniox#ab12cd\./)
    assert.deepEqual(I.credentialOf({}, null, { ...env, SONIOX_API_KEY: " env-key " }), { type: "api", key: "env-key" })
    assert.throws(() => I.credentialOf({}, "soniox#missing", { ...env, SONIOX_API_KEY: "env-key" }), /No Soniox account "soniox#missing"/, "a named account never falls back to the env var")

    // a plugin-auth.json in the plugin's own directory wins over the global one
    const proj = join(root, "proj")
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, "plugin-auth.json"), JSON.stringify({ soniox: { type: "api", key: "proj-key" } }))
    assert.deepEqual(I.credentialOf({ directory: proj }, null, env), { type: "api", key: "proj-key" })

    // nothing anywhere: only magpie's config is read (no other host's files)
    const emptyCfg = join(root, "nocfg")
    assert.throws(
      () => I.credentialOf({}, null, { HOME: join(root, "nohome"), XDG_CONFIG_HOME: emptyCfg }),
      /No Soniox API key\. Set SONIOX_API_KEY, or sign in: `magpie plugin login soniox`\. Keys: https:\/\/console\.soniox\.com/,
    )
    assert.deepEqual(I.authFiles({ directory: proj }, env), [join(proj, "plugin-auth.json"), join(cfg, "magpie", "plugin-auth.json")])
    assert.deepEqual(I.authFiles({}, env), [join(cfg, "magpie", "plugin-auth.json")])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
