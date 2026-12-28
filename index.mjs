// magpie-soniox-speech — a Magpie provider plugin that serves Soniox as
// speech models.
//
// Soniox has no OpenAI-shaped audio API, so Magpie cannot point a key
// provider at it: its speech-to-text is an async JSON flow on
// api.soniox.com (upload a file, create a transcription, poll, read the
// transcript) and its text-to-speech is its own JSON call on
// tts-rt.soniox.com. This plugin stands between the two shapes. Magpie's
// /v1/audio/speech and /v1/audio/transcriptions arrive at the loader's
// fetch in OpenAI's shape; the fetch answers them in Soniox's.
//
// The two stable models are named so Magpie's catalog knows what each is
// for (catalog.ServesOf): "-tts" speaks, "transcribe" transcribes. Their
// capabilities keep them out of the chat lists and on the audio routes.
// When Magpie asks for the account's models, the plugin also lists the
// TTS and async STT models Soniox reports today (GET /v1/tts-models,
// GET /v1/models) as soniox-<tts id> and soniox-transcribe-<version>.
//
// Magpie's plugin surface this plugin uses:
//   auth.keysUrl    "Get a key" link on the key field
//   auth.options    switches in the provider editor: diarization,
//                   language_identification, keep_files, reduce_silence
//   auth.usage      this month's spend and request count (project-scoped
//                   GET /v1/usage/summary) and the prepaid balance when the
//                   key may read it (GET /v1/organization/balance)
//   auth.action     "Billing & credits" button on the usage card
//   provider.models the account's live model list, cached for a while
//   tool            transcribe / speak / voices for every agent through
//                   magpie's plugin tools MCP server
//   magpie.usage    reports the tools' calls to the usage ledger

import { randomBytes } from "node:crypto"
import { closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"

const PROVIDER = "soniox"
const STT_BASE = "https://api.soniox.com/v1"
const TTS_BASE = "https://tts-rt.soniox.com"
const NPM = "@ai-sdk/openai-compatible"
const KEYS_URL = "https://console.soniox.com"
const BILLING_URL = "https://console.soniox.com/org/billing/overview"

const SPEAKER = "soniox-tts"
const LISTENER = "soniox-transcribe"

// OpenAI /v1/audio/speech response_format → [Soniox audio_format, MIME
// type]. The Soniox format names are accepted as well, so a caller that
// knows the vendor's names can ask for them directly.
const SPEECH_FORMATS = {
  mp3: ["mp3", "audio/mpeg"],
  wav: ["wav", "audio/wav"],
  pcm: ["pcm_s16le", "audio/pcm"],
  pcm_s16le: ["pcm_s16le", "audio/pcm"],
  pcm_f32le: ["pcm_f32le", "audio/pcm"],
  pcm_mulaw: ["pcm_mulaw", "audio/pcm"],
  pcm_alaw: ["pcm_alaw", "audio/pcm"],
  opus: ["opus", "audio/opus"],
  aac: ["aac", "audio/aac"],
  flac: ["flac", "audio/flac"],
}

// The sample rates and bitrates Soniox documents for each TTS format
// (docs.soniox.com/tts/concepts/audio-formats). A requested rate or
// bitrate is moved to the nearest one the format takes. `rate` and
// `bitrate` are what Soniox uses when a request names neither.
const AUDIO_CAPS = {
  mp3: { rates: [16000, 24000, 32000, 44100, 48000], bitrates: [32000, 64000, 96000, 128000, 192000, 256000, 320000], rate: 24000, bitrate: 128000 },
  opus: { rates: [8000, 16000, 24000, 48000], bitrates: [16000, 32000, 64000, 96000, 128000, 256000], rate: 24000, bitrate: 64000 },
  aac: { rates: [16000, 24000, 44100, 48000], bitrates: [32000, 64000, 96000, 128000, 192000, 256000, 320000], rate: 24000, bitrate: 128000 },
  wav: { rates: [8000, 16000, 24000, 44100, 48000], rate: 24000 },
  pcm_s16le: { rates: [8000, 16000, 24000, 44100, 48000], rate: 24000 },
  pcm_f32le: { rates: [8000, 16000, 24000, 44100, 48000], rate: 24000 },
  pcm_mulaw: { rates: [8000], rate: 8000 },
  pcm_alaw: { rates: [8000], rate: 8000 },
  flac: { rates: [16000, 24000, 44100, 48000], rate: 24000 },
}

// Soniox TTS reads at most 5000 characters and makes at most 2 minutes of
// audio per request; speed runs from 0.7 to 1.3.
const TTS_MAX_CHARS = 5000
const SPEED_LEAST = 0.7
const SPEED_MOST = 1.3

// OpenAI's built-in voice names have no Soniox counterpart; one of them
// (or no voice at all) means the configured default voice.
const OPENAI_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova",
  "sage", "shimmer", "verse", "marin", "cedar",
])

// OpenAI's TTS model names: an agent that names one of these is asking
// for OpenAI, so the configured Soniox model speaks instead.
const OPENAI_TTS_MODELS = new Set(["tts-1", "tts-1-hd", "gpt-4o-mini-tts"])

const RESPONSE_FORMATS = new Set(["json", "text", "verbose_json", "srt", "vtt"])

// The audio and video formats Soniox transcribes from an uploaded file
// (docs: /stt/async/async-transcription#audio-formats). The transcribe
// tool only reads files with one of these extensions, and at most 1 GB of
// them at a time.
const AUDIO_EXTENSIONS = new Set(["aac", "aiff", "amr", "asf", "flac", "mp3", "ogg", "wav", "webm", "m4a", "mp4"])
const MAX_AUDIO_BYTES = 1_000_000_000
// O_NOFOLLOW where the platform has it (not Windows); a final-component
// symlink swapped in after the containment check then fails the open.
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

const defaults = {
  sttModel: "stt-async-v6",
  ttsModel: "tts-rt-v2",
  defaultVoice: "Maya",
  defaultLanguage: "zh",
  sampleRate: 24000,
  bitrate: 128000,
  languageHintsStrict: false,
  diarization: false,
  languageIdentification: true,
  keepFiles: false,
  reduceSilence: false,
  pollIntervalMs: 2000,
  pollTimeoutMs: 600000,
  requestTimeoutMs: 30000,
  uploadTimeoutMs: 120000,
  ttsTimeoutMs: 180000,
  catalogTtlMs: 300000,
  usageTimeoutMs: 15000,
  outputDir: "soniox-output",
}

// Soniox error_type values that mean the account has no money left: a
// 402, which keeps the sign-in (paying again is what fixes it).
const QUOTA_TYPES = new Set([
  "organization_balance_exhausted",
  "organization_monthly_budget_exhausted",
  "project_monthly_budget_exhausted",
])

// A failed async transcription carries no HTTP status of its own; this is
// the closest status for the error_type the transcription object names.
const STT_FAIL_STATUS = {
  invalid_request: 400,
  model_not_available: 400,
  invalid_audio_file: 400,
  unauthenticated: 401,
  organization_balance_exhausted: 402,
  organization_monthly_budget_exhausted: 402,
  project_monthly_budget_exhausted: 402,
  permission_denied: 403,
  file_not_found: 404,
  file_download_failed: 502,
  file_download_blocked: 502,
  transcription_output_too_long: 413,
  limit_exceeded: 429,
  request_timeout: 504,
  internal_error: 500,
  service_unavailable: 503,
}

// ---- errors and small helpers ------------------------------------------------

class SonioxError extends Error {
  constructor(status, message, { signIn, code, headers } = {}) {
    super(message)
    this.name = "SonioxError"
    this.status = status
    this.signIn = signIn
    this.code = code
    this.headers = headers
  }
}

function fail(status, message, { signIn, code, headers } = {}) {
  const h = { "content-type": "application/json", ...(headers ?? {}) }
  if (signIn) h["x-magpie-sign-in"] = signIn
  return new Response(
    JSON.stringify({ error: { message, type: "invalid_request_error", code: code ?? status } }),
    { status, headers: h },
  )
}

// speechRoute is which audio route a url is: "speech", "transcriptions",
// "translations", or "" for any other request.
function speechRoute(url) {
  let path
  try {
    path = new URL(String(url)).pathname
  } catch {
    return ""
  }
  return path.match(/\/audio\/(speech|transcriptions|translations)$/)?.[1] ?? ""
}

async function toRequest(input, init) {
  if (input instanceof Request && init === undefined) return input
  if (input instanceof Request) return new Request(input, init)
  return new Request(String(input?.url ?? input), init)
}

const positive = (v, fallback, least = 1) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= least ? n : fallback
}

function nearest(allowed, want) {
  const n = Number(want)
  if (!Array.isArray(allowed) || !allowed.length) return undefined
  if (!Number.isFinite(n)) return allowed[0]
  let best = allowed[0]
  for (const v of allowed) if (Math.abs(v - n) < Math.abs(best - n)) best = v
  return best
}

// anySignal joins abort signals, with a polyfill for hosts whose
// AbortSignal has no any().
function anySignal(list) {
  const signals = list.filter(Boolean)
  if (!signals.length) return undefined
  if (signals.length === 1) return signals[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals)
  const ctrl = new AbortController()
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason)
      break
    }
    s.addEventListener("abort", () => ctrl.abort(s.reason), { once: true })
  }
  return ctrl.signal
}

const abortReason = (signal) => signal?.reason ?? new DOMException("This operation was aborted", "AbortError")

// span is a duration for messages: "30s", "120s", "30ms".
const span = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms)}ms`)

function sleep(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(abortReason(signal))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// resolveOpts folds the plugin's options (plugins.json `options`) over the
// defaults and sanitizes the rest.
function resolveOpts(raw) {
  const o = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) }
  for (const key of ["pollIntervalMs", "pollTimeoutMs", "requestTimeoutMs", "uploadTimeoutMs", "ttsTimeoutMs", "catalogTtlMs", "usageTimeoutMs", "sampleRate", "bitrate"]) {
    o[key] = positive(o[key], defaults[key], key === "pollIntervalMs" ? 10 : key === "pollTimeoutMs" ? 50 : 1)
  }
  // Whether the options named the audio's rate and bitrate themselves:
  // unnamed, each TTS format's own default is sent (opus is 64000 bps,
  // mp3 and aac 128000), not one rate and bitrate for every format.
  o.setRate = !!(raw && typeof raw === "object" && Number.isFinite(Number(raw.sampleRate)) && Number(raw.sampleRate) >= 1)
  o.setBitrate = !!(raw && typeof raw === "object" && Number.isFinite(Number(raw.bitrate)) && Number(raw.bitrate) >= 1)
  for (const key of ["ttsModel", "sttModel", "defaultVoice", "defaultLanguage", "outputDir"]) {
    o[key] = typeof o[key] === "string" && o[key].trim() ? o[key].trim() : defaults[key]
  }
  o.languageHintsStrict = o.languageHintsStrict === true
  return o
}

// ---- talking to Soniox -------------------------------------------------------

// httpJSON sends one request and reads its answer as JSON when it is JSON.
// It answers {status, json, text, headers, error, timedOut}; status 0 means
// the request never got an answer (error says why: timeout or network). It
// throws when the caller's own signal aborted: the caller gave up, not
// Soniox.
async function httpJSON(send, url, init = {}, timeoutMs = 30000) {
  const caller = init.signal
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 30000))
  const signal = anySignal([caller, timeout])
  let res
  try {
    res = await send(url, { ...init, signal })
  } catch (e) {
    if (caller?.aborted) throw e
    const timedOut = timeout.aborted || e?.name === "TimeoutError"
    return {
      status: 0,
      json: null,
      text: "",
      headers: new Headers(),
      timedOut,
      error: timedOut ? `no answer within ${span(timeoutMs)}` : (e?.cause?.message || e?.message || String(e)),
    }
  }
  let text
  try {
    text = await res.text()
  } catch (e) {
    if (caller?.aborted) throw e
    const timedOut = timeout.aborted
    return {
      status: 0,
      json: null,
      text: "",
      headers: res.headers,
      timedOut,
      error: timedOut ? `the answer was cut short after ${span(timeoutMs)}` : (e?.cause?.message || e?.message || String(e)),
    }
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* a non-JSON answer keeps json null; the caller reads text */
  }
  return { status: res.status, json, text, headers: res.headers, error: "", timedOut: false }
}

// sonioxJSON is one JSON call to Soniox with the account's key.
function sonioxJSON(send, key, url, init = {}, timeoutMs = 30000) {
  const headers = new Headers(init.headers)
  headers.set("authorization", `Bearer ${key}`)
  if (!headers.has("accept")) headers.set("accept", "application/json")
  if (init.body !== undefined && !(typeof FormData !== "undefined" && init.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  return httpJSON(send, url, { ...init, headers }, timeoutMs)
}

// sonioxErrorMessage reads what a Soniox refusal says: REST answers carry
// {status_code, error_type, message, validation_errors}, TTS REST answers
// {error_code, error_type, error_message}.
function sonioxErrorMessage(r) {
  const j = r?.json
  if (j && typeof j === "object") {
    const said = [j.error_message, j.message, j.detail, j.error?.message, typeof j.error === "string" ? j.error : ""].find(
      (v) => typeof v === "string" && v.trim(),
    )
    const issues = Array.isArray(j.validation_errors)
      ? j.validation_errors.map((v) => (typeof v === "string" ? v : [v?.location ?? v?.field, v?.message].filter(Boolean).join(": "))).filter(Boolean)
      : []
    if (said && issues.length) return `${said.trim()} (${issues.join("; ")})`.slice(0, 500)
    if (said) return said.trim().slice(0, 500)
    if (issues.length) return issues.join("; ").slice(0, 500)
    return JSON.stringify(j).slice(0, 300)
  }
  const text = String(r?.text ?? "").trim()
  return text.slice(0, 300) || `Soniox answered ${r?.status ?? "no status"}`
}

// hintOf adds how to fix a refusal that the vendor's words don't explain.
function hintOf(status, type, route = "") {
  if (status === 402) return `add credits or raise the budget at ${BILLING_URL}`
  if (status === 403 && type === "permission_denied") return `the API key's project isn't allowed that action; check its permissions at ${KEYS_URL}`
  if (status === 413) return route === "speech" ? "Soniox TTS makes at most 2 minutes of audio per request; split the text into shorter parts" : "the recording is longer than Soniox accepts for this model"
  if (status === 429) return "Soniox's rate or concurrency limit was reached; retry shortly"
  if (status === 401) return `create a key at ${KEYS_URL} and sign in again`
  return ""
}

// refusal says what a Soniox refusal means for the sign-in and the agent:
// a 401 (unauthenticated) is a dead key ("expired"); a 402 quota, a 403
// permission refusal and a 429 limit are the account's, and signing in
// again doesn't fix them ("kept"). A rate limit's Retry-After goes on.
function refusal(r, { route = "" } = {}) {
  const j = r?.json && typeof r.json === "object" ? r.json : null
  const type = String(j?.error_type ?? "").toLowerCase()
  const raw = Number(r?.status) || 0
  let status = raw
  let signIn
  if (raw === 0) {
    status = r?.timedOut ? 504 : 502
  } else if (raw === 401) {
    status = 401
    signIn = !type || type === "unauthenticated" ? "expired" : "kept"
  } else if (raw === 402 || QUOTA_TYPES.has(type)) {
    status = 402
    signIn = "kept"
  } else if (raw === 403) {
    status = 403
    signIn = type === "temp_api_key_session_expired" ? "expired" : "kept"
  } else if (type === "unauthenticated") {
    status = 401
    signIn = "expired"
  }
  const retryAfter = r?.headers?.get?.("retry-after")
  let message = raw === 0
    ? `Soniox could not be reached: ${r?.error || "no answer"}`
    : sonioxErrorMessage(r)
  const hint = hintOf(status, type, route)
  if (hint) message = `${message} — ${hint}`
  return {
    status,
    signIn,
    code: type || undefined,
    headers: retryAfter ? { "retry-after": retryAfter } : undefined,
    message,
  }
}

function refusalError(r, { prefix = "", route = "" } = {}) {
  const out = refusal(r, { route })
  return new SonioxError(out.status, prefix ? `${prefix}: ${out.message}` : out.message, {
    signIn: out.signIn,
    code: out.code,
    headers: out.headers,
  })
}

// failedJob is an async transcription that ended as error/failed: it has
// no HTTP status, so one is picked from its error_type.
function failedJob(id, job) {
  const type = String(job?.error_type ?? "").toLowerCase()
  const detail = typeof job?.error_message === "string" ? job.error_message.trim() : ""
  const state = String(job?.status ?? "")
  const status = STT_FAIL_STATUS[type] ?? 502
  const hint = hintOf(status, type, "transcribe")
  const head = `Soniox transcription ${id} ended as ${state || "error"}${type ? ` (${type})` : ""}`
  const signIn = status === 401 ? "expired" : status === 402 || status === 403 ? "kept" : undefined
  return new SonioxError(status, `${head}${detail ? `: ${detail}` : ""}${hint ? ` — ${hint}` : ""}`, {
    signIn,
    code: type || undefined,
  })
}

// failureResponse turns anything thrown on an audio route into the OpenAI
// error body the agent shows, with the sign-in header when it applies.
function failureResponse(e, { signal } = {}) {
  if (signal?.aborted) throw e
  if (e instanceof SonioxError) return fail(e.status, e.message, { signIn: e.signIn, code: e.code, headers: e.headers })
  return fail(502, `Soniox request failed: ${e?.message ?? String(e)}`)
}

// ---- model ids ---------------------------------------------------------------

// ttsModelOf is the Soniox TTS model a request's "model" names: a Soniox
// id (tts-rt-v2), a local id (soniox-tts, soniox-tts-rt-v2), or OpenAI's
// names and anything else that falls back to the configured model.
function ttsModelOf(requested, opts) {
  const asked = typeof requested === "string" ? requested.trim() : ""
  const rest = asked.startsWith("soniox-") ? asked.slice("soniox-".length) : asked
  if (!rest || rest === "tts" || rest === SPEAKER) return opts.ttsModel
  if (OPENAI_TTS_MODELS.has(rest) || /^tts-1(-|$)/.test(rest) || /^gpt-4o-mini-tts/.test(rest)) return opts.ttsModel
  if (rest === opts.ttsModel) return opts.ttsModel
  if (rest.startsWith("tts-")) return rest
  return opts.ttsModel
}

// sttModelOf is the Soniox async STT model a request's "model" names:
// stt-async-v6, soniox-transcribe-v6, soniox-transcribe, and OpenAI's
// names (whisper-1, gpt-4o-transcribe…) or Soniox real-time ids, which
// this async flow can't serve and so take the configured model.
function sttModelOf(requested, opts) {
  const asked = typeof requested === "string" ? requested.trim() : ""
  if (!asked || asked === LISTENER) return opts.sttModel
  const rest = asked.startsWith("soniox-") ? asked.slice("soniox-".length) : asked
  if (!rest || rest === "transcribe") return opts.sttModel
  let model = ""
  if (rest.startsWith("stt-async-")) model = rest
  else if (rest.startsWith("transcribe-")) {
    const tail = rest.slice("transcribe-".length)
    model = !tail ? opts.sttModel : tail.startsWith("stt-async-") ? tail : tail.startsWith("async-") ? `stt-${tail}` : `stt-async-${tail}`
  } else return opts.sttModel
  // A model id is letters, digits, dashes and dots (stt-async-v6,
  // stt-async-v6-2026-02-01); anything else in what was asked names no
  // model of Soniox's, and the configured one is asked for instead.
  return /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(model) ? model : opts.sttModel
}

// ---- the account's models ----------------------------------------------------

// bootModels are the two stable rows before the account's live list is
// read (and the list magpie keeps when reading it fails).
function bootModels(opts) {
  return {
    [SPEAKER]: row(SPEAKER, "Soniox TTS", "tts", opts.ttsModel),
    [LISTENER]: row(LISTENER, "Soniox speech recognition", "stt", opts.sttModel),
  }
}

// row is a model as both readers take it: the config hook reads
// `modalities`, the provider.models hook's row is used whole, where
// `capabilities` says audio alone among a speech model's outputs and no
// output for a transcription model — no text, so neither is a chat model.
function row(id, name, kind, apiId, tag) {
  const speaking = kind === "tts"
  return {
    id,
    name,
    providerID: PROVIDER,
    api: { id: apiId || id, url: STT_BASE, npm: NPM },
    modalities: speaking ? { input: ["text"], output: ["audio"] } : { input: ["audio"], output: [] },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: speaking, image: false, audio: !speaking, video: false, pdf: false },
      output: { text: false, image: false, audio: speaking, video: false, pdf: false },
      interleaved: false,
    },
    limit: { context: 0, output: 0 },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    release_date: "",
    ...(tag ? { tag } : {}),
  }
}

// newestPerFamily keeps only the newest version of each model family.
// Soniox keeps a deprecated generation in its model list, unaliased, until
// it is removed (docs: stt-rt-v5 and stt-async-v5 next to v6, retired
// Feb 1, 2027), and the API has no deprecation field — a lower `-vN` of a
// family whose higher `-vN` is also listed is the deprecated one. Ids
// without a trailing `-vN` have no family and pass through.
function newestPerFamily(models) {
  const parsed = models.map((m) => {
    const hit = /^(.*)-v(\d+)$/.exec(m.id)
    return { m, family: hit ? hit[1] : null, version: hit ? Number(hit[2]) : -1 }
  })
  const top = new Map()
  for (const { family, version } of parsed) {
    if (family && !(top.get(family) >= version)) top.set(family, version)
  }
  return parsed.filter(({ family, version }) => !family || top.get(family) === version).map(({ m }) => m)
}

// modelsRows is the account's model list: the two stable rows (soniox-tts
// and soniox-transcribe point at the configured models) plus one row for
// every other current TTS model and async STT model Soniox reports
// (aliased_model_id is null). Real-time STT models are left out: this
// plugin's transcription flow is the async REST one. Deprecated older
// generations (a family's v5 while v6 is current) are left out too.
function modelsRows(catalog, opts) {
  const rows = {}
  const ttsListed = (catalog?.tts ?? []).filter((m) => m && typeof m.id === "string" && m.id && !m.aliased_model_id)
  const sttListed = (catalog?.stt ?? []).filter(
    (m) => m && typeof m.id === "string" && m.id && !m.aliased_model_id && m.transcription_mode === "async",
  )
  const ttsActive = newestPerFamily(ttsListed)
  const sttAsync = newestPerFamily(sttListed)
  const voicesTag = (m) => (Array.isArray(m?.voices) && m.voices.length ? `${m.voices.length} voice${m.voices.length === 1 ? "" : "s"}`.slice(0, 16) : "")
  const langsTag = (m) => (Array.isArray(m?.languages) && m.languages.length ? `${m.languages.length} language${m.languages.length === 1 ? "" : "s"}`.slice(0, 16) : "")
  const ttsInfo = ttsListed.find((m) => m.id === opts.ttsModel)
  const sttInfo = sttListed.find((m) => m.id === opts.sttModel)
  rows[SPEAKER] = row(SPEAKER, "Soniox TTS", "tts", opts.ttsModel, voicesTag(ttsInfo))
  rows[LISTENER] = row(LISTENER, "Soniox speech recognition", "stt", opts.sttModel, langsTag(sttInfo))
  for (const m of ttsActive) {
    if (m.id === opts.ttsModel) continue
    const id = `soniox-${m.id}`
    if (rows[id]) continue
    rows[id] = row(id, `Soniox ${typeof m.name === "string" && m.name ? m.name : m.id}`, "tts", m.id, voicesTag(m))
  }
  for (const m of sttAsync) {
    if (m.id === opts.sttModel) continue
    const tail = m.id.replace(/^stt-(async-)?/, "") || m.id.replace(/[^A-Za-z0-9]+/g, "-")
    const id = `soniox-transcribe-${tail}`
    if (rows[id]) continue
    rows[id] = row(id, `Soniox ${typeof m.name === "string" && m.name ? m.name : m.id}`, "stt", m.id, langsTag(m))
  }
  return rows
}

// fetchCatalog reads the TTS and STT model lists in parallel.
async function fetchCatalog(send, key, opts, signal) {
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" }
  const [tts, stt] = await Promise.all([
    httpJSON(send, `${STT_BASE}/tts-models`, { headers, signal }, opts.requestTimeoutMs),
    httpJSON(send, `${STT_BASE}/models`, { headers, signal }, opts.requestTimeoutMs),
  ])
  for (const r of [tts, stt]) {
    if (r.status !== 200 || !r.json) throw refusalError(r, { prefix: "Soniox could not list its models" })
  }
  return {
    tts: Array.isArray(tts.json.models) ? tts.json.models : [],
    stt: Array.isArray(stt.json.models) ? stt.json.models : [],
  }
}

// ---- text to speech ----------------------------------------------------------

// ttsPayload is Soniox's TTS body for an OpenAI /audio/speech body: model,
// voice, language, format, and the sample rate and bitrate that format
// takes. When the account's model list is cached, its speed limits and
// voice ids (letter case) are used; a voice it doesn't list still passes
// through, as Soniox accepts more voices than the list names.
function ttsPayload(body, opts, flags, catalog) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new SonioxError(400, 'send {"model", "input", "voice"} as JSON, as OpenAI\'s /v1/audio/speech takes it')
  }
  if (typeof body.input !== "string" || !body.input.trim()) {
    throw new SonioxError(400, "input is the text to read aloud, and it is empty")
  }
  if (body.input.length > TTS_MAX_CHARS) {
    throw new SonioxError(400, `input is ${body.input.length} characters: Soniox TTS reads at most ${TTS_MAX_CHARS} per request, so split the text into shorter parts`)
  }
  if (body.stream_format === "sse") {
    throw new SonioxError(400, 'Soniox returns the audio in one piece, not OpenAI\'s server-sent events: leave "stream_format" off or set it to "audio"')
  }
  const format = String(body.response_format ?? "mp3").toLowerCase()
  const mapped = SPEECH_FORMATS[format]
  if (!mapped) {
    throw new SonioxError(400, `response_format is one of ${Object.keys(SPEECH_FORMATS).join(", ")}, not ${format}`)
  }
  const [audioFormat, mime] = mapped
  const model = ttsModelOf(body.model, opts)
  const info = (catalog?.tts ?? []).find((m) => m && m.id === model) ?? null

  let voice = typeof body.voice === "string" ? body.voice.trim() : ""
  if (!voice || OPENAI_VOICES.has(voice.toLowerCase())) voice = opts.defaultVoice
  const known = Array.isArray(info?.voices) ? info.voices : []
  const canon = known.find((v) => typeof v?.id === "string" && v.id.toLowerCase() === voice.toLowerCase())
  if (canon) voice = canon.id

  let language = typeof body.language === "string" ? body.language.trim() : ""
  if (!language) language = opts.defaultLanguage || "zh"

  const payload = { model, language, voice, audio_format: audioFormat, text: body.input }
  const caps = AUDIO_CAPS[audioFormat] ?? {}
  // A rate or bitrate the options name is moved to the nearest one the
  // format takes; unnamed, the format's own default is sent as it is.
  payload.sample_rate = opts.setRate ? nearest(caps.rates, opts.sampleRate) : caps.rate
  if (caps.bitrates) payload.bitrate = opts.setBitrate ? nearest(caps.bitrates, opts.bitrate) : caps.bitrate

  // speed only goes when the request asks for one and the model can take
  // it: a model whose catalog row says it can't (supports_speed_adjustment
  // false, its speed_min and speed_max null) refuses it.
  const speed = Number(body.speed)
  const adjustable = !info || info.supports_speed_adjustment !== false
  if (Number.isFinite(speed) && speed > 0 && adjustable) {
    const least = positive(info?.speed_min, SPEED_LEAST, 0.01)
    const most = Math.max(least, positive(info?.speed_max, SPEED_MOST, 0.01))
    payload.speed = Math.min(most, Math.max(least, speed))
  } else if (Number.isFinite(speed) && speed > 0) {
    throw new SonioxError(400, `Soniox model ${model} does not adjust its speaking speed: leave "speed" off or pick a model that does`)
  }

  if (flags?.reduceSilence) {
    if (info && info.supports_silence_reduction === false) {
      throw new SonioxError(400, `Soniox model ${model} does not support reduce_silence: turn that switch off or pick a model that does`)
    }
    payload.reduce_silence = true
  }

  return { payload, mime, model, voice, language, format: audioFormat }
}

// ttsRequest asks Soniox for the audio and answers its bytes, or throws a
// SonioxError that says what Soniox refused and what it means for the
// sign-in.
async function ttsRequest(send, key, opts, flags, catalog, body, signal) {
  const built = ttsPayload(body, opts, flags, catalog)
  const timeoutMs = opts.ttsTimeoutMs
  const timer = AbortSignal.timeout(timeoutMs)
  const sig = anySignal([signal, timer])
  let res
  try {
    res = await send(`${TTS_BASE}/tts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "audio/*, */*",
      },
      body: JSON.stringify(built.payload),
      signal: sig,
    })
  } catch (e) {
    if (signal?.aborted) throw e
    const timedOut = timer.aborted || e?.name === "TimeoutError"
    throw new SonioxError(
      timedOut ? 504 : 502,
      timedOut ? `Soniox TTS did not answer within ${span(timeoutMs)}` : `Soniox could not be reached: ${e?.cause?.message || e?.message || e}`,
    )
  }
  const ctype = (res.headers.get("content-type") ?? "").toLowerCase()
  if (!res.ok || ctype.includes("json") || ctype.includes("text/")) {
    let text = ""
    try {
      text = await res.text()
    } catch (e) {
      if (signal?.aborted) throw e
    }
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* keep text */
    }
    if (!res.ok) {
      const out = refusal({ status: res.status, json, text, headers: res.headers }, { route: "speech" })
      throw new SonioxError(out.status, out.message, { signIn: out.signIn, code: out.code, headers: out.headers })
    }
    const said = sonioxErrorMessage({ json, text, status: res.status })
    throw new SonioxError(502, `Soniox TTS answered without audio: ${said}`)
  }
  let buf
  try {
    buf = new Uint8Array(await res.arrayBuffer())
  } catch (e) {
    if (signal?.aborted) throw e
    throw new SonioxError(502, `Soniox TTS's answer was cut short: ${e?.message ?? e}`)
  }
  return { ...built, bytes: buf }
}

async function speakRequest({ send, key, opts, flags, catalog, req }) {
  let body
  try {
    body = JSON.parse(await req.text())
  } catch {
    throw new SonioxError(400, 'the body is not JSON: /v1/audio/speech takes {"model", "input", "voice"…} as OpenAI\'s does')
  }
  const out = await ttsRequest(send, key, opts, flags, catalog, body, req.signal)
  return new Response(out.bytes, { status: 200, headers: { "content-type": out.mime } })
}

// ---- speech to text ----------------------------------------------------------

// cue building for srt/vtt out of Soniox tokens (text with start_ms /
// end_ms): a new cue starts on a speaker change, a pause over a second,
// a full cue of text, or seven seconds of speech.
function tokenTimes(t) {
  const start = typeof t.start_ms === "number" ? t.start_ms : (typeof t.start === "number" ? t.start * 1000 : 0)
  const end = typeof t.end_ms === "number" ? t.end_ms : (typeof t.end === "number" ? t.end * 1000 : start)
  return [start, end]
}

function speakerOf(t) {
  const s = t?.speaker
  return s === undefined || s === null || s === "" ? null : String(s)
}

function cuesOf(tokens) {
  const cues = []
  let cur = null
  for (const t of tokens) {
    if (!t || typeof t.text !== "string") continue
    const [start, end] = tokenTimes(t)
    const speaker = speakerOf(t)
    if (
      !cur ||
      speaker !== cur.speaker ||
      start - cur.end > 1000 ||
      cur.text.length >= 84 ||
      end - cur.start > 7000
    ) {
      cur = { start, end, speaker, text: t.text }
      cues.push(cur)
    } else {
      cur.text += t.text
      cur.end = end
    }
  }
  return cues
}

function stamp(ms, sep) {
  const total = Math.max(0, Math.round(ms))
  const h = String(Math.floor(total / 3600000)).padStart(2, "0")
  const m = String(Math.floor(total / 60000) % 60).padStart(2, "0")
  const s = String(Math.floor(total / 1000) % 60).padStart(2, "0")
  const r = String(total % 1000).padStart(3, "0")
  return `${h}:${m}:${s}${sep}${r}`
}

// cueText is a cue's words, with the speaker in front when Soniox gave
// one (diarization was on).
function cueText(c) {
  const body = String(c.text ?? "").trim()
  return c.speaker !== null && c.speaker !== undefined && c.speaker !== "" ? `Speaker ${c.speaker}: ${body}` : body
}

function asSrt(cues) {
  return (
    cues
      .map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${cueText(c)}\n`)
      .join("\n") + "\n"
  )
}

function asVtt(cues) {
  return (
    "WEBVTT\n\n" +
    cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${cueText(c)}\n`).join("\n") +
    "\n"
  )
}

// wordsOf groups Soniox's tokens into the word-level timestamps OpenAI's
// verbose_json carries: a Soniox token is sometimes a piece of a word
// ("H", "ello", "."), sometimes a word with its leading space (" from"),
// and in languages written without spaces it is the unit itself. A token
// that has no leading space and continues an ASCII letter or digit joins
// the word before it; anything else starts a new word. Speaker changes
// always start one.
function wordsOf(tokens) {
  const words = []
  let cur = null
  for (const t of tokens) {
    const [s, e] = tokenTimes(t)
    const speaker = speakerOf(t)
    if (cur && cur.speaker === speaker && !/^\s/.test(t.text) && /[A-Za-z0-9]$/.test(cur.word)) {
      cur.word += t.text
      cur.end = e
    } else {
      cur = { word: t.text, start: s, end: e, speaker }
      words.push(cur)
    }
  }
  return words.map((w) => ({
    word: w.word,
    start: w.start / 1000,
    end: w.end / 1000,
    ...(w.speaker !== null ? { speaker: w.speaker } : {}),
  }))
}

// cleanHints folds the language fields (language, languages[],
// language_hints[]) into Soniox's language_hints: distinct, non-empty,
// at most 100. It stops at 100 while scanning, so a huge list costs one
// pass and no quadratic membership checks.
function cleanHints(...lists) {
  const out = []
  const seen = new Set()
  const add = (s) => {
    if (!s || seen.has(s) || out.length >= 100) return
    seen.add(s)
    out.push(s)
  }
  for (const list of lists) {
    if (out.length >= 100) break
    for (const item of Array.isArray(list) ? list : [list]) {
      if (out.length >= 100) break
      if (typeof item !== "string") continue
      for (const part of item.split(",")) {
        add(part.trim())
        if (out.length >= 100) break
      }
    }
  }
  return out
}

// isWithin says whether target is base itself or a path below it (a
// lexical check on already-resolved paths).
function isWithin(base, target) {
  const rel = relative(base, target)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

// homePath resolves a tool-supplied path from the home folder and refuses
// one that leaves it: an absolute path elsewhere, a ".." escape, a UNC or
// device name, or a symlink that points out. Symlinks on the existing part
// of the path are resolved first, so a folder that does not exist yet is
// judged by where it would really be created. It answers the resolved path
// and the symlink-resolved one.
function homePath(homeDir, name) {
  const base = resolve(homeDir)
  const target = resolve(base, name)
  const outside = () => new Error(`${name} is outside the home folder (${base}); keep local paths inside it`)
  if (!isWithin(base, target)) throw outside()
  let realBase
  try {
    realBase = realpathSync(base)
  } catch {
    throw outside()
  }
  let found = target
  let realFound = null
  for (;;) {
    try {
      realFound = realpathSync(found)
      break
    } catch (e) {
      // Only a path that does not exist yet is walked up from; anything
      // else (a symlink loop, no permission, a bad name) fails closed.
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw outside()
      const up = dirname(found)
      if (up === found) throw outside()
      found = up
    }
  }
  const real = resolve(realFound, relative(found, target))
  if (!isWithin(realBase, real)) throw outside()
  return { path: target, real }
}

function strField(form, name) {
  const v = form.get(name)
  return typeof v === "string" ? v.trim() : ""
}

function granularitiesOf(form) {
  const out = new Set()
  for (const key of ["timestamp_granularities[]", "timestamp_granularities"]) {
    for (const v of form.getAll(key)) {
      if (typeof v !== "string") continue
      for (const g of v.split(",")) {
        const s = g.trim().toLowerCase()
        if (s === "word" || s === "segment") out.add(s)
      }
    }
  }
  return out
}

// transcriptOf reads what a transcript says: the text a client asked for
// (the translation's own tokens for a translation), tokens with times,
// the detected source language and the audio's duration.
function transcriptOf(transcript, transcription, { translate = false } = {}) {
  const all = Array.isArray(transcript?.tokens) ? transcript.tokens.filter((t) => t && typeof t.text === "string") : []
  const translated = all.filter((t) => t.translation_status === "translation")
  const original = all.filter((t) => t.translation_status !== "translation")
  let tokens = all
  let text = typeof transcript?.text === "string" ? transcript.text : ""
  if (translate && translated.length) {
    tokens = translated
    text = translated.map((t) => t.text).join("")
  } else if (!text && all.length) {
    text = all.map((t) => t.text).join("")
  }
  const langOf = (list) => list.find((t) => typeof t.language === "string" && t.language)?.language ?? ""
  const detectedLanguage = langOf(translate && translated.length ? original : all) || langOf(all)
  const audioMs = Number(transcription?.audio_duration_ms)
  const lastEnd = tokens.length ? tokenTimes(tokens[tokens.length - 1])[1] : 0
  const durationMs = Number.isFinite(audioMs) && audioMs > 0 ? audioMs : Math.max(0, lastEnd)
  return { tokens, text, detectedLanguage, durationMs }
}

// transcriptBody shapes a finished transcription the way the client asked:
// json ({text}), text, srt, vtt or verbose_json ({task, language,
// duration, text, segments?, words?} as OpenAI's whisper-1 returns them;
// timestamp_granularities[] picks segments and words, both when absent;
// speaker is added when diarization gave one).
function transcriptBody(out, { format = "json", translate = false, hints = [], granularities } = {}) {
  const { tokens, text, detectedLanguage, durationMs } = transcriptOf(out.transcript, out.transcription, { translate })
  const language = detectedLanguage || hints[0] || ""
  const cues = () => {
    if (tokens.length) return cuesOf(tokens)
    const plain = text.trim()
    return plain ? [{ start: 0, end: Math.max(durationMs, 1000), speaker: null, text: plain }] : []
  }
  if (format === "text") return { body: text, contentType: "text/plain; charset=utf-8" }
  if (format === "srt") return { body: asSrt(cues()), contentType: "text/plain; charset=utf-8" }
  if (format === "vtt") return { body: asVtt(cues()), contentType: "text/plain; charset=utf-8" }
  if (format === "verbose_json") {
    const wanted = granularities instanceof Set ? granularities : new Set()
    const wantWords = wanted.size === 0 || wanted.has("word")
    const wantSegments = wanted.size === 0 || wanted.has("segment")
    const payload = { task: translate ? "translate" : "transcribe", language, duration: durationMs / 1000, text }
    if (wantSegments) {
      payload.segments = cues().map((c, i) => ({
        id: i,
        start: c.start / 1000,
        end: c.end / 1000,
        text: c.text.trim(),
        ...(c.speaker !== null && c.speaker !== "" ? { speaker: c.speaker } : {}),
      }))
    }
    if (wantWords) payload.words = wordsOf(tokens)
    return { body: payload, contentType: "application/json" }
  }
  return { body: { text }, contentType: "application/json" }
}

// runTranscription runs Soniox's async flow for one job: upload the file
// (or pass a public URL), create the transcription, poll it until it ends,
// read the transcript, and delete the transcription and file afterward
// unless keepFiles says to leave them (Soniox asks users to clean up after
// themselves; kept items count against the project's storage limits and
// are auto-deleted after 30 days).
async function runTranscription({ send, key, opts, job, signal }) {
  const keepFiles = !!job.keepFiles
  const auth = { authorization: `Bearer ${key}` }
  let fileId = ""
  let transcriptionId = ""
  try {
    // 1. upload the recording, unless it is already a public URL
    let body
    if (job.blob) {
      const form = new FormData()
      form.append("file", job.blob, job.filename || "audio")
      const up = await sonioxJSON(send, key, `${STT_BASE}/files`, { method: "POST", body: form, signal }, opts.uploadTimeoutMs)
      if (up.status < 200 || up.status >= 300 || !up.json?.id) {
        throw refusalError(up, { route: "transcribe", prefix: "Soniox file upload failed" })
      }
      fileId = String(up.json.id)
      body = { model: job.model, file_id: fileId }
    } else if (job.audioUrl) {
      body = { model: job.model, audio_url: job.audioUrl }
    } else {
      throw new SonioxError(400, "no audio to transcribe: give a file or a public URL")
    }
    if (job.hints?.length) {
      body.language_hints = job.hints
      if (job.hintsStrict) body.language_hints_strict = true
    }
    body.enable_speaker_diarization = !!job.diarization
    body.enable_language_identification = !!job.languageIdentification
    if (job.context) body.context = job.context
    if (job.translation) body.translation = job.translation

    // 2. create the async transcription (POST /v1/transcriptions, 201)
    const created = await sonioxJSON(send, key, `${STT_BASE}/transcriptions`, { method: "POST", body: JSON.stringify(body), signal }, opts.requestTimeoutMs)
    if ((created.status !== 200 && created.status !== 201) || !created.json?.id) {
      throw refusalError(created, { route: "transcribe", prefix: "Soniox transcription create failed" })
    }
    transcriptionId = String(created.json.id)

    // 3. poll until it ends: queued → processing → completed, or a terminal
    // failure state (the API reference names it "error"; the errors page
    // writes "failed", so any other state is read as an ending).
    const deadline = Date.now() + opts.pollTimeoutMs
    const pollEvery = opts.pollIntervalMs
    let done = null
    for (;;) {
      const r = await sonioxJSON(send, key, `${STT_BASE}/transcriptions/${encodeURIComponent(transcriptionId)}`, { signal }, opts.requestTimeoutMs)
      const transient = r.status === 0 || r.status === 429 || r.status >= 500
      if (transient) {
        if (Date.now() + pollEvery > deadline) {
          throw refusalError(r, { route: "transcribe", prefix: "Soniox transcription status failed" })
        }
        await sleep(pollEvery, signal)
        continue
      }
      if (r.status !== 200 || !r.json) {
        throw refusalError(r, { route: "transcribe", prefix: "Soniox transcription status failed" })
      }
      const state = String(r.json.status ?? "")
      if (state === "completed") {
        done = r.json
        break
      }
      if (state !== "queued" && state !== "processing") throw failedJob(transcriptionId, r.json)
      if (Date.now() + pollEvery > deadline) {
        throw new SonioxError(504, `Soniox transcription ${transcriptionId} did not finish within ${span(opts.pollTimeoutMs)}`)
      }
      await sleep(pollEvery, signal)
    }

    // 4. read the transcript
    const tr = await sonioxJSON(send, key, `${STT_BASE}/transcriptions/${encodeURIComponent(transcriptionId)}/transcript`, { signal }, opts.requestTimeoutMs)
    if (tr.status !== 200 || !tr.json) {
      throw refusalError(tr, { route: "transcribe", prefix: "Soniox transcript read failed" })
    }
    return { transcription: done, transcript: tr.json, model: job.model, languageHints: job.hints ?? [] }
  } finally {
    // Best effort, on success and failure alike: a fresh timeout signal so
    // the cleanup still goes out when the caller's signal aborted.
    if (!keepFiles && (transcriptionId || fileId)) {
      const gone = AbortSignal.timeout(5000)
      const drops = []
      if (transcriptionId) {
        drops.push(httpJSON(send, `${STT_BASE}/transcriptions/${encodeURIComponent(transcriptionId)}`, { method: "DELETE", headers: auth, signal: gone }, 5000))
      }
      if (fileId) {
        drops.push(httpJSON(send, `${STT_BASE}/files/${encodeURIComponent(fileId)}`, { method: "DELETE", headers: auth, signal: gone }, 5000))
      }
      await Promise.allSettled(drops)
    }
  }
}

async function transcribeRequest({ send, key, opts, flags, req }) {
  const translate = speechRoute(req.url) === "translations"
  let form
  try {
    form = await req.formData()
  } catch {
    throw new SonioxError(400, "send the audio as multipart/form-data, as OpenAI's /v1/audio/transcriptions takes it: a file and a model")
  }
  const file = form.get("file")
  if (!file || typeof file === "string") throw new SonioxError(400, "the form's file is the recording, and it is missing")
  if (typeof file.size === "number" && file.size === 0) throw new SonioxError(400, "the form's file is empty")
  const format = (strField(form, "response_format") || "json").toLowerCase()
  if (!RESPONSE_FORMATS.has(format)) {
    throw new SonioxError(400, `response_format is one of json, text, verbose_json, srt, vtt, not ${format}`)
  }
  const hints = cleanHints(
    strField(form, "language"),
    form.getAll("languages[]"),
    form.getAll("languages"),
    form.getAll("language_hints[]"),
    form.getAll("language_hints"),
  )
  const prompt = strField(form, "prompt")
  const target = strField(form, "target_language") || strField(form, "to")
  const granularities = granularitiesOf(form)
  const job = {
    blob: file,
    filename: typeof file.name === "string" && file.name ? file.name : "audio",
    model: sttModelOf(strField(form, "model"), opts),
    hints,
    hintsStrict: !!opts.languageHintsStrict,
    diarization: flags.diarization,
    languageIdentification: flags.languageIdentification,
    context: prompt,
    translation: translate ? { type: "one_way", target_language: target || "en" } : null,
    keepFiles: flags.keepFiles,
  }
  const out = await runTranscription({ send, key, opts, job, signal: req.signal })
  const { body, contentType } = transcriptBody(out, { format, translate, hints, granularities })
  return typeof body === "string" ? new Response(body, { status: 200, headers: { "content-type": contentType } }) : Response.json(body)
}

// ---- account usage -----------------------------------------------------------

// readUsage is the account's usage card: this UTC month's spend and
// request count from GET /v1/usage/summary (project-scoped, which every
// project key may read) and, when the key is allowed to read it, the
// organization's prepaid balance. The month's cost is a display-only
// window: Soniox has no fixed allowance to weigh accounts by.
async function readUsage(send, key, opts, hostInput) {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const start = new Date(Date.UTC(year, month, 1))
  const next = new Date(Date.UTC(year, month + 1, 1))
  const end = new Date(Math.max(now.getTime(), start.getTime() + 1000))
  const q = new URLSearchParams({ start_time: start.toISOString(), end_time: end.toISOString() })
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" }
  const [u, b] = await Promise.all([
    httpJSON(send, `${STT_BASE}/usage/summary?${q}`, { headers }, opts.usageTimeoutMs),
    httpJSON(send, `${STT_BASE}/organization/balance`, { headers }, opts.usageTimeoutMs),
  ])
  if (u.status === 401) {
    return { error: `Soniox refused this API key: ${sonioxErrorMessage(u)}`, signIn: "expired", windows: [] }
  }
  if (u.status !== 200 || !u.json?.total) {
    const why = u.status === 0
      ? `Soniox is unreachable: ${u.error}`
      : `Soniox answered HTTP ${u.status} reading usage: ${sonioxErrorMessage(u)}`
    return { error: why, ...(u.status === 403 ? { signIn: "kept" } : {}), windows: [] }
  }
  const total = u.json.total
  const cost = Number(total.total_cost_usd)
  const requests = Number(total.total_num_requests)
  const spent = Number.isFinite(cost) ? `$${cost.toFixed(2)} spent` : "usage this month"
  const count = Number.isFinite(requests) && requests > 0 ? ` · ${requests} request${requests === 1 ? "" : "s"}` : ""
  const out = {
    plan: "Pay as you go",
    windows: [{
      name: "This month",
      display: `${spent}${count}`,
      startsAt: start.toISOString(),
      resetsAt: next.toISOString(),
      span: Math.round((next.getTime() - start.getTime()) / 1000),
    }],
  }
  // The balance is an organization read a project key may be denied (403);
  // it is left out then, without failing the card.
  if (b.status === 200 && b.json && typeof b.json.available_balance_usd === "string" && b.json.invoice_billing_enabled !== true) {
    const balance = Number(b.json.available_balance_usd)
    if (Number.isFinite(balance)) out.balance = `$${balance.toFixed(2)}`
    if (b.json.balance_exhausted === true) out.error = "The prepaid balance is exhausted: add credits in the Soniox Console"
  }
  if (hostInput?.magpie?.cardActions) {
    out.actions = [{ id: "billing", label: "Billing & credits", labels: { zh: "账单与额度" } }]
  }
  return out
}

// ---- tools for every agent ---------------------------------------------------

// Where magpie keeps what the auth hook saved: in its config directory,
// which the host also hands each plugin as its own `directory`.
function authFiles(input, env = process.env) {
  const home = env.HOME || homedir()
  return [
    input?.directory && join(input.directory, "plugin-auth.json"),
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "magpie", "plugin-auth.json"),
  ].filter(Boolean)
}

// credentialOf is the API key a tool call uses: SONIOX_API_KEY, else the
// account signed in through magpie (`account` picks one of several
// magpie accounts, e.g. soniox#ab12cd).
function credentialOf(input, account, env = process.env) {
  if (!account && typeof env.SONIOX_API_KEY === "string" && env.SONIOX_API_KEY.trim()) {
    return { type: "api", key: env.SONIOX_API_KEY.trim() }
  }
  const ids = new Set()
  for (const file of authFiles(input, env)) {
    let all = null
    try {
      all = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!all || typeof all !== "object") continue
    for (const [id, auth] of Object.entries(all)) {
      if (id !== PROVIDER && !id.startsWith(`${PROVIDER}#`)) continue
      ids.add(id)
      if (account ? id !== account : id !== PROVIDER) continue
      if (auth?.type === "api" && typeof auth.key === "string" && auth.key.trim()) {
        return { type: "api", key: auth.key.trim() }
      }
    }
  }
  if (account) {
    throw new Error(`No Soniox account "${account}".${ids.size ? ` Signed in: ${[...ids].join(", ")}.` : " Sign in with `magpie plugin login soniox`."}`)
  }
  throw new Error(
    `No Soniox API key. Set SONIOX_API_KEY, or sign in: \`magpie plugin login soniox\`. Keys: ${KEYS_URL}`,
  )
}

// Tool arguments are a JSON Schema object, as magpie's tools take them.
function argsOf(properties, required = []) {
  return { type: "object", properties, ...(required.length ? { required } : {}) }
}

async function listSharedVoices(send, key, model, opts, signal) {
  const out = []
  let cursor = ""
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ model })
    if (cursor) q.set("cursor", cursor)
    const r = await sonioxJSON(send, key, `${STT_BASE}/shared-voices?${q}`, { signal }, opts.requestTimeoutMs)
    if (r.status !== 200 || !r.json) throw refusalError(r, { prefix: `Soniox could not list the voices of ${model}` })
    for (const v of Array.isArray(r.json.voices) ? r.json.voices : []) if (v && typeof v.id === "string" && v.id) out.push(v)
    cursor = typeof r.json.next_page_cursor === "string" ? r.json.next_page_cursor : ""
    if (!cursor) break
  }
  return out
}

async function listClonedVoices(send, key, opts, signal) {
  const out = []
  let cursor = ""
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams()
    if (cursor) q.set("cursor", cursor)
    const qs = q.toString()
    const r = await sonioxJSON(send, key, `${STT_BASE}/voices${qs ? `?${qs}` : ""}`, { signal }, opts.requestTimeoutMs)
    if (r.status !== 200 || !r.json) throw refusalError(r, { prefix: "Soniox could not list the project's voices" })
    for (const v of Array.isArray(r.json.voices) ? r.json.voices : []) if (v && typeof v.id === "string" && v.id) out.push(v)
    cursor = typeof r.json.next_page_cursor === "string" ? r.json.next_page_cursor : ""
    if (!cursor) break
  }
  return out
}

function voiceLine(v) {
  const bits = [v.gender, typeof v.accent === "string" ? v.accent.replace(/_/g, " ") : "", typeof v.age === "string" ? v.age.replace(/_/g, " ") : ""].filter(Boolean).join(", ")
  const tags = [
    Array.isArray(v.use_case) && v.use_case.length ? `use: ${v.use_case.join("/")}` : "",
    Array.isArray(v.style) && v.style.length ? `style: ${v.style.join("/")}` : "",
  ].filter(Boolean).join("; ")
  const desc = typeof v.description === "string" ? v.description.replace(/\s+/g, " ").trim() : ""
  return `${v.id}  ${bits || "voice"}${tags ? `  ${tags}` : ""}${desc ? `  — ${desc.length > 140 ? desc.slice(0, 137) + "…" : desc}` : ""}`
}

function clonedVoiceLine(v) {
  const models = Array.isArray(v.models) ? v.models.filter((m) => m && typeof m.model === "string") : []
  const ready = models.filter((m) => m.status === "ready").map((m) => m.model)
  const other = models.filter((m) => m.status && m.status !== "ready").map((m) => `${m.model}: ${m.status}`)
  return `${v.name ?? "(unnamed)"}  cloned voice, id: ${v.id}${ready.length ? `  ready for: ${ready.join(", ")}` : ""}${other.length ? `  ${other.join(", ")}` : ""}`
}

// voiceMatches is whether a voice's id, description, gender, accent or tags
// hold the search text.
function voiceMatches(v, needle) {
  if (!needle) return true
  const hay = [
    v.id, v.name, v.filename, v.description, v.gender, v.accent, v.age,
    ...(Array.isArray(v.use_case) ? v.use_case : []),
    ...(Array.isArray(v.style) ? v.style : []),
    ...(Array.isArray(v.models) ? v.models.map((m) => m?.model).filter((x) => typeof x === "string") : []),
  ]
  return hay.some((s) => typeof s === "string" && s.toLowerCase().includes(needle))
}

// ---- the plugin --------------------------------------------------------------

function createPlugin({ fetchImpl = globalThis.fetch, input: hostInput = {}, options = {} } = {}) {
  const send = fetchImpl
  const opts = resolveOpts(options)
  const legacy = options && typeof options === "object" ? options : {}

  // A switch declared in auth.options is read live from magpie
  // (input.magpie.option). The plugin's own options (camelCase, as the
  // README lists them, or the switch's own key) also count: when both are
  // given, either one being on turns the feature on.
  const flag = (key, legacyKey = key) => {
    let sw
    try {
      sw = hostInput?.magpie?.option?.(PROVIDER, key)
    } catch {
      sw = undefined
    }
    let given = false
    let on = false
    for (const k of legacyKey === key ? [key] : [legacyKey, key]) {
      if (Object.prototype.hasOwnProperty.call(legacy, k)) {
        given = true
        if (legacy[k]) on = true
      }
    }
    if (given) return sw === true || on
    if (typeof sw === "boolean") return sw
    return !!defaults[legacyKey]
  }
  const readFlags = () => ({
    diarization: flag("diarization", "diarization"),
    languageIdentification: flag("language_identification", "languageIdentification"),
    keepFiles: flag("keep_files", "keepFiles"),
    reduceSilence: flag("reduce_silence", "reduceSilence"),
  })

  // The account's model list, cached per key for catalogTtlMs. A failure
  // isn't cached; concurrent readers share one read.
  const catalogs = new Map()
  const loading = new Map()
  const catalogFor = (key, signal) => {
    const had = catalogs.get(key)
    if (had && Date.now() - had.at < opts.catalogTtlMs) return Promise.resolve(had.value)
    let p = loading.get(key)
    if (!p) {
      p = fetchCatalog(send, key, opts, signal).then((value) => {
        catalogs.set(key, { at: Date.now(), value })
        return value
      })
      loading.set(key, p)
      p.finally(() => {
        if (loading.get(key) === p) loading.delete(key)
      }).catch(() => {})
    }
    return p
  }
  const peekCatalog = (key) => {
    const had = catalogs.get(key)
    return had && Date.now() - had.at < opts.catalogTtlMs ? had.value : null
  }

  const reportHost = (call) => {
    try {
      if (typeof hostInput?.magpie?.usage === "function") hostInput.magpie.usage(PROVIDER, call)
    } catch {
      /* an older magpie: nothing to report to */
    }
  }

  // Tool paths: the home folder. (The plugin's `directory` is magpie's
  // own per-plugin folder, not where the user's files are.)
  const home = () => process.env.HOME || homedir()

  // The loader's fetch: magpie hands it OpenAI-shaped requests under
  // STT_BASE. /audio/speech and /audio/(transcriptions|translations) are
  // turned into Soniox's own; anything else is refused (no chat models).
  const audioFetch = async (key, input, init) => {
    const req = await toRequest(input, init)
    const route = speechRoute(req.url)
    try {
      if (route === "speech") {
        const flags = readFlags()
        let cat = peekCatalog(key)
        // The catalog knows the model's voices (their letter case) and
        // what it supports (speed, reduce_silence). Magpie fills the
        // cache when it asks for the account's models (sign-in, reload, a
        // switch change, and building an account's request), and it is
        // used here whenever it is there. A cold cache costs a request
        // nothing: nothing is read for the catalog's sake alone, except
        // under reduce_silence, which a model without support refuses,
        // and the refusal is better made here, with what to do about it.
        // (So the first request after a start without the models hook
        // sends a voice as it was spelled: Soniox takes either case.)
        if (!cat && flags.reduceSilence) cat = await catalogFor(key, req.signal).catch(() => null)
        return await speakRequest({ send, key, opts, flags, catalog: cat, req })
      }
      if (route === "transcriptions" || route === "translations") {
        return await transcribeRequest({ send, key, opts, flags: readFlags(), req })
      }
    } catch (e) {
      return failureResponse(e, { signal: req.signal })
    }
    return fail(400, "the soniox provider serves only /v1/audio/speech and /v1/audio/transcriptions; it has no chat models")
  }

  const auth = {
    provider: PROVIDER,
    methods: [
      {
        type: "api",
        label: "Soniox API key (console.soniox.com → API Keys)",
        labels: { zh: "Soniox API 密钥（console.soniox.com → API Keys）" },
        placeholder: "Soniox API key",
      },
    ],
    // Where the "Get a key ↗" link goes.
    keysUrl: KEYS_URL,
    // magpie's own switches for the provider (its editor's Plugin options,
    // read live through input.magpie.option).
    options: [
      {
        key: "diarization",
        label: "Speaker diarization",
        labels: { zh: "说话人分离" },
        description:
          "Enable speaker diarization (enable_speaker_diarization): Soniox labels who spoke each word, and srt, vtt and verbose_json answers and the transcribe tool show Speaker <id>.",
        descriptions: {
          zh: "开启说话人分离（enable_speaker_diarization）：Soniox 会标注每段话的说话人，srt、vtt、verbose_json 以及 transcribe 工具的输出都会显示 Speaker <id>。",
        },
        default: false,
      },
      {
        key: "language_identification",
        label: "Language identification",
        labels: { zh: "语言识别" },
        description:
          "Enable language identification (enable_language_identification): each token carries its language, so verbose_json reports the language it detected and multi-language audio is labelled per part.",
        descriptions: {
          zh: "开启语言识别（enable_language_identification）：每个 token 都会带上语言，verbose_json 会报告检测到的语言，多语言音频按段标注。",
        },
        default: true,
      },
      {
        key: "keep_files",
        label: "Keep uploaded audio on Soniox",
        labels: { zh: "在 Soniox 保留上传的音频" },
        description:
          "Leave uploaded files and transcriptions in the Soniox project after the transcript is read. They count against the project's storage limits (10 GB / 1,000 files / 2,000 transcriptions) and are auto-deleted after 30 days. Off: the plugin deletes both.",
        descriptions: {
          zh: "读取转写结果后不删除 Soniox 项目里的上传文件和转写任务。它们会占用项目存储配额（10 GB / 1000 个文件 / 2000 个转写任务），30 天后自动删除。关闭时插件会删除它们。",
        },
        default: false,
      },
      {
        key: "reduce_silence",
        label: "Reduce silence (TTS)",
        labels: { zh: "缩短停顿（TTS）" },
        description:
          "Send reduce_silence: true with text-to-speech requests, so short pauses between words are shortened. Only models with supports_silence_reduction (tts-rt-v2) accept it.",
        descriptions: {
          zh: "文本转语音时发送 reduce_silence: true，缩短词间停顿。只有支持 supports_silence_reduction 的模型（如 tts-rt-v2）可用。",
        },
        default: false,
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return {}
      const key = String(auth.key)
      return {
        baseURL: STT_BASE,
        apiKey: key,
        fetch: (input, init) => audioFetch(key, input, init),
      }
    },
    async usage(getAuth) {
      try {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return await readUsage(send, String(auth.key), opts, hostInput)
      } catch (e) {
        return { error: `Soniox usage could not be read: ${e?.message ?? e}`, windows: [] }
      }
    },
    async action(getAuth, provider, { id } = {}) {
      if (id === "billing") return { url: BILLING_URL }
      throw new Error(`soniox has no action "${id}"`)
    },
  }

  const provider = {
    id: PROVIDER,
    async models(p, { auth: account, signal } = {}) {
      if (account?.type !== "api" || !account.key) return p?.models ?? bootModels(opts)
      let catalog
      try {
        catalog = await catalogFor(String(account.key), signal)
      } catch (e) {
        if (e?.signIn === "expired") {
          throw Object.assign(new Error(`Soniox refused this API key: ${e?.message ?? e}`), { signIn: "expired" })
        }
        throw new Error(e?.message ?? String(e))
      }
      return { ...(p?.models ?? {}), ...modelsRows(catalog, opts) }
    },
  }

  const config = async (cfg) => {
    cfg.provider ??= {}
    // ??= keeps a provider the user configured in plugins.json.
    cfg.provider[PROVIDER] ??= {
      name: "Soniox",
      npm: NPM,
      api: STT_BASE,
      models: bootModels(opts),
    }
  }

  return buildHooks({ send, opts, auth, provider, config, readFlags, catalogFor, peekCatalog, credentialOf: (account) => credentialOf(hostInput, account), home, reportHost })
}

// buildHooks assembles the plugin's hooks and its tools for every agent.
function buildHooks({ send, opts, auth, provider, config, readFlags, catalogFor, peekCatalog, credentialOf: keyFor, home, reportHost }) {
  const tool = ({ description, properties, required, execute }) => ({ description, args: argsOf(properties, required), execute })
  const ACCOUNT = {
    type: "string",
    description: "Which signed-in Soniox account to use when there are several (e.g. soniox#ab12cd).",
  }

  const tools = {
    transcribe: tool({
      description:
        "Transcribe an audio or video recording with Soniox speech-to-text, or translate it with Soniox's speech translation. " +
        "Takes a local file path or a public http(s) audio URL. Returns the transcript text, or srt, vtt, json or verbose_json as asked. " +
        "Long recordings are handled asynchronously by Soniox and the call waits for the result.",
      properties: {
        file: {
          type: "string",
          description:
            "Path to a local audio or video file inside your home folder (aac, aiff, amr, asf, flac, mp3, ogg, wav, webm, m4a, mp4). " +
            "Relative paths resolve from your home folder.",
        },
        url: { type: "string", description: "Public http(s) URL of the audio to transcribe, instead of a local file." },
        model: { type: "string", description: "Soniox async speech-to-text model, e.g. stt-async-v6 (default: the plugin's sttModel setting)." },
        language: { type: "string", description: "The expected language code (ISO 639-1, e.g. en, zh)." },
        languages: { type: "array", items: { type: "string" }, description: "Several expected language codes, e.g. [\"en\", \"es\"]; Soniox picks the one spoken." },
        translate_to: { type: "string", description: "Translate the recording into this language code (e.g. en) with Soniox's speech translation." },
        diarize: { type: "boolean", description: "Label who spoke each segment and word (speaker diarization). Default: the plugin's diarization switch." },
        context: { type: "string", description: "Extra context or terms that may occur in the audio (names, domain vocabulary) to improve accuracy." },
        response_format: { type: "string", enum: ["text", "json", "srt", "vtt", "verbose_json"], description: "Answer format: text (default), json, srt, vtt or verbose_json." },
        account: ACCOUNT,
      },
      async execute(args, ctx) {
        const started = Date.now()
        const { key } = keyFor(args?.account)
        const file = typeof args?.file === "string" ? args.file.trim() : ""
        const url = typeof args?.url === "string" ? args.url.trim() : ""
        if (!file && !url) throw new Error("Give a local file path in `file`, or a public audio URL in `url`.")
        if (file && url) throw new Error("Give either `file` or `url`, not both.")
        const format = typeof args?.response_format === "string" && args.response_format ? args.response_format.toLowerCase() : "text"
        if (!RESPONSE_FORMATS.has(format)) throw new Error(`response_format is one of ${[...RESPONSE_FORMATS].join(", ")}, not ${format}`)
        const flags = readFlags()
        const job = {
          model: sttModelOf(args?.model, opts),
          hints: cleanHints(args?.language, args?.languages),
          hintsStrict: !!opts.languageHintsStrict,
          diarization: typeof args?.diarize === "boolean" ? args.diarize : flags.diarization,
          languageIdentification: flags.languageIdentification,
          context: typeof args?.context === "string" ? args.context.trim() : "",
          translation:
            typeof args?.translate_to === "string" && args.translate_to.trim()
              ? { type: "one_way", target_language: args.translate_to.trim() }
              : null,
          keepFiles: flags.keepFiles,
        }
        if (url || /^https?:\/\//i.test(file)) {
          job.audioUrl = url || file
        } else {
          const { path, real } = homePath(home(), file)
          const ext = extname(real).slice(1).toLowerCase()
          if (!AUDIO_EXTENSIONS.has(ext)) {
            throw new Error(`The file ${basename(path)} is not a supported audio file (${[...AUDIO_EXTENSIONS].join(", ")}).`)
          }
          // Open once, then check and read that same descriptor: the file
          // cannot be swapped for another (or grow past the cap) between
          // the containment check and the read.
          let fd
          try {
            fd = openSync(real, fsConstants.O_RDONLY | NOFOLLOW)
          } catch (e) {
            throw new Error(`Could not read the audio file ${path}: ${e?.code === "ENOENT" ? "no such file" : e?.message ?? e}`)
          }
          let buf
          try {
            const st = fstatSync(fd)
            if (!st.isFile()) throw new Error(`The audio file ${path} is not a regular file.`)
            if (st.size > MAX_AUDIO_BYTES) {
              throw new Error(`The audio file ${path} is ${Math.ceil(st.size / 1e6)} MB: the transcribe tool reads at most ${MAX_AUDIO_BYTES / 1e6} MB at a time.`)
            }
            buf = Buffer.alloc(st.size)
            let off = 0
            while (off < st.size) {
              const n = readSync(fd, buf, off, st.size - off, null)
              if (!n) break
              off += n
            }
            if (off !== st.size) buf = buf.subarray(0, off)
          } finally {
            closeSync(fd)
          }
          if (!buf.length) throw new Error(`The audio file ${path} is empty.`)
          job.blob = new Blob([buf])
          job.filename = basename(path)
        }
        try {
          const out = await runTranscription({ send, key, opts, job, signal: ctx?.abort })
          reportHost({ kind: "stt", model: LISTENER, status: 200, ms: Date.now() - started })
          const { body } = transcriptBody(out, { format, translate: !!job.translation, hints: job.hints, granularities: new Set() })
          return typeof body === "string" ? body : JSON.stringify(body, null, 2)
        } catch (e) {
          reportHost({
            kind: "stt",
            model: LISTENER,
            status: typeof e?.status === "number" ? e.status : 500,
            ms: Date.now() - started,
            error: String(e?.message ?? e).slice(0, 500),
          })
          throw e
        }
      },
    }),

    speak: tool({
      description:
        "Read text aloud with Soniox text-to-speech and save the audio file. " +
        "Returns the saved file path (and the audio itself when small enough). Costs Soniox TTS usage.",
      properties: {
        text: { type: "string", description: "The text to read aloud (at most 5000 characters, about 2 minutes of audio per call)." },
        voice: { type: "string", description: "Soniox voice id, e.g. Maya, Daniel, Nina; the voices tool lists them. Default: the plugin's defaultVoice setting." },
        language: { type: "string", description: "Language code of the text, e.g. en, zh (default: the plugin's defaultLanguage setting)." },
        format: { type: "string", enum: ["mp3", "wav", "opus", "aac", "flac", "pcm"], description: "Audio format (default mp3)." },
        speed: { type: "number", minimum: 0.7, maximum: 1.3, description: "Speaking rate from 0.7 to 1.3 (1.0 is normal)." },
        model: { type: "string", description: "Soniox TTS model, e.g. tts-rt-v2 (default: the plugin's ttsModel setting)." },
        output_dir: { type: "string", description: "Folder to save the audio in, relative to your home folder (must stay inside it; default: soniox-output in your home folder)." },
        account: ACCOUNT,
      },
      required: ["text"],
      async execute(args, ctx) {
        const started = Date.now()
        const { key } = keyFor(args?.account)
        const flags = readFlags()
        // The agent's output_dir stays inside the home folder; the plugin's
        // own outputDir option is the user's and resolves as given.
        const dirArg = typeof args?.output_dir === "string" && args.output_dir.trim() ? args.output_dir.trim() : ""
        if (dirArg) homePath(home(), dirArg)
        let cat = peekCatalog(key)
        if (!cat && flags.reduceSilence) cat = await catalogFor(key, ctx?.abort).catch(() => null)
        const body = {
          model: args?.model,
          input: args?.text,
          voice: args?.voice,
          language: args?.language,
          response_format: args?.format ?? "mp3",
          speed: args?.speed,
        }
        try {
          const out = await ttsRequest(send, key, opts, flags, cat, body, ctx?.abort)
          // Resolve again after the wait: a folder checked before the TTS
          // call can change while it is in flight. Create and write under
          // the symlink-resolved path, and refuse a link now pointing out.
          const dir = dirArg ? homePath(home(), dirArg).real : resolve(home(), opts.outputDir)
          mkdirSync(dir, { recursive: true })
          const outDir = realpathSync(dir)
          if (dirArg && !isWithin(realpathSync(resolve(home())), outDir)) {
            throw new Error(`${dirArg} is outside the home folder (${resolve(home())}); keep local paths inside it`)
          }
          const stampText = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")
          const rand = randomBytes(2).toString("hex")
          const ext = out.format.startsWith("pcm_") ? "pcm" : out.format
          const path = join(outDir, `soniox-tts-${stampText}-${rand}.${ext}`)
          const buf = Buffer.from(out.bytes)
          // wx: create a new file; never follow a planted symlink or overwrite one.
          writeFileSync(path, buf, { flag: "wx" })
          reportHost({ kind: "tts", model: SPEAKER, status: 200, ms: Date.now() - started })
          const summary = { file: path, bytes: buf.length, format: out.format, mime: out.mime, model: out.model, voice: out.voice, language: out.language }
          const result = { output: JSON.stringify({ ...summary, note: `Saved the speech audio to ${path}` }, null, 2) }
          // The audio goes back as an MCP audio part when it is small
          // enough to be useful inline (2 MB); the saved file is always the
          // answer.
          if (buf.length <= 2_000_000) result.content = [{ type: "audio", data: buf.toString("base64"), mimeType: out.mime }]
          return result
        } catch (e) {
          reportHost({
            kind: "tts",
            model: SPEAKER,
            status: typeof e?.status === "number" ? e.status : 500,
            ms: Date.now() - started,
            error: String(e?.message ?? e).slice(0, 500),
          })
          throw e
        }
      },
    }),

    voices: tool({
      description:
        "List Soniox text-to-speech voices: the shared voices built into a TTS model and the voices cloned in the project. " +
        "Use a voice's id as `voice` when speaking text with the speak tool.",
      properties: {
        model: { type: "string", description: "TTS model whose shared voices to list, e.g. tts-rt-v2 (default: the plugin's ttsModel setting)." },
        search: { type: "string", description: "Only voices whose id, description, gender, accent or tags contain this text." },
        limit: { type: "integer", minimum: 1, maximum: 300, description: "Most voices to list (default 40)." },
        account: ACCOUNT,
      },
      async execute(args, ctx) {
        const { key } = keyFor(args?.account)
        const model = ttsModelOf(args?.model, opts)
        const search = typeof args?.search === "string" ? args.search.trim().toLowerCase() : ""
        const limitRaw = Number(args?.limit)
        const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(300, Math.floor(limitRaw)) : 40
        const [shared, cloned] = await Promise.all([
          listSharedVoices(send, key, model, opts, ctx?.abort),
          listClonedVoices(send, key, opts, ctx?.abort),
        ])
        const lines = [
          ...shared.filter((v) => voiceMatches(v, search)).map(voiceLine),
          ...cloned.filter((v) => voiceMatches(v, search)).map(clonedVoiceLine),
        ]
        const head = `Voices (${shared.length} shared for ${model}, ${cloned.length} cloned)${search ? ` matching "${search}"` : ""}:`
        if (!lines.length) return `${head}\nNo voices match.`
        const shown = lines.slice(0, limit)
        const more = lines.length > shown.length ? `\n… ${lines.length - shown.length} more; narrow with search or raise limit.` : ""
        return `${head}\n${shown.join("\n")}${more}`
      },
    }),
  }

  return {
    config,
    auth,
    provider,
    tool: tools,
  }
}

export const SonioxSpeechPlugin = async (input = {}, options = {}) => createPlugin({ input, options })

// Magpie calls every exported function as a plugin; tests reach the
// internals through this object, which magpie leaves alone.
export const _internal = {
  createPlugin,
  buildHooks,
  speechRoute,
  toRequest,
  httpJSON,
  sonioxJSON,
  sonioxErrorMessage,
  hintOf,
  refusal,
  refusalError,
  failedJob,
  failureResponse,
  resolveOpts,
  ttsModelOf,
  sttModelOf,
  bootModels,
  modelsRows,
  row,
  fetchCatalog,
  ttsPayload,
  ttsRequest,
  speakRequest,
  runTranscription,
  transcribeRequest,
  transcriptOf,
  transcriptBody,
  wordsOf,
  cuesOf,
  asSrt,
  asVtt,
  stamp,
  tokenTimes,
  cleanHints,
  readUsage,
  authFiles,
  credentialOf,
  SPEECH_FORMATS,
  AUDIO_CAPS,
  SPEAKER,
  LISTENER,
  PROVIDER,
  KEYS_URL,
  BILLING_URL,
  defaults,
}
