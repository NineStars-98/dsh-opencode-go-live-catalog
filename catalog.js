/**
 * OpenCode Go's public model catalogue → the in-memory pi-ai catalogue used by
 * DSH's installed llm-pi-ai adapter.
 *
 * The upstream catalogue is richer than DSH: it contains embeddings, decision
 * models, and several wire protocols. DSH only serves chat models. This module
 * keeps that boundary explicit and fails a refresh as a whole when the reply is
 * malformed, instead of publishing a truncated model list.
 */

export const PROVIDER_ID = 'opencode-go'
export const DEFAULT_CATALOG_URL = 'https://opencode.ai/inference/go/v1/models'
export const DEFAULT_TIMEOUT_MS = 20_000
export const MIN_CHAT_MODELS = 5
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const USER_AGENT = 'dsh-opencode-go-live-catalog/1.0.1 (+DeepSeek Harness plugin)'

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** upstream recommended_api / api key → DSH pi-ai wire protocol */
const API_BY_UPSTREAM = {
  'chat-completions': 'openai-completions',
  'responses': 'openai-responses',
  'messages': 'anthropic-messages',
  'generate-content': 'google-generative-ai',
  'google-generative-ai': 'google-generative-ai',
}

/** native DSH protocol → upstream api keys that can serve it */
const UPSTREAM_KEYS_BY_API = {
  'openai-completions': ['chat-completions'],
  'openai-responses': ['responses'],
  'anthropic-messages': ['messages'],
  'google-generative-ai': ['generate-content', 'google-generative-ai'],
}

const DEFAULT_BASE_URLS = {
  'openai-completions': 'https://opencode.ai/inference/go/openai/v1',
  'openai-responses': 'https://opencode.ai/inference/go/openai/v1',
  'anthropic-messages': 'https://opencode.ai/inference/go/anthropic',
  'google-generative-ai': 'https://opencode.ai/inference/go/google/v1beta',
}

const SUPPORTED_APIS = new Set(Object.keys(DEFAULT_BASE_URLS))

export class CatalogError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'CatalogError'
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined
}

function finitePrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function clone(value) {
  return structuredClone(value)
}

/** Map upstream input modalities to the two pi-ai accepts: text and image. */
function normalizeInput(modalities) {
  const upstream = Array.isArray(modalities) ? modalities : []
  const input = []
  if (upstream.includes('text')) input.push('text')
  if (upstream.some(value => typeof value === 'string' && (value === 'image' || value.startsWith('image/')))) {
    input.push('image')
  }
  return input.length > 0 ? input : undefined
}

function effortsOf(model) {
  const effort = model?.capabilities?.reasoning?.effort
  return Array.isArray(effort) ? effort.filter(value => typeof value === 'string') : []
}

/** A conservative pi-ai thinking map for a brand-new model with no family template. */
function genericThinkingMap(model) {
  const map = Object.fromEntries(THINKING_LEVELS.map(level => [level, null]))
  for (const effort of effortsOf(model)) {
    if (effort === 'none') {
      map.off = 'none'
    } else if (THINKING_LEVELS.includes(effort)) {
      map[effort] = effort
    }
  }
  return map
}

/**
 * The levels DSH can actually offer for a model. This mirrors the installed
 * adapter's rule: `off`…`high` accept a missing mapping as the default,
 * while `xhigh` and `max` need an explicit non-null spelling. DSH rejects the
 * whole model group when a reasoning-capable model yields no selectable level,
 * which is why always-on models with no adjustable effort are published as
 * `reasoning: false` below rather than with an empty effort list.
 */
export function selectableReasoningLevels(model) {
  if (!model?.reasoning) return []
  const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : {}
  return THINKING_LEVELS.filter((level) => {
    const mapped = map[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

function normalizeReasoning(model, upstream, template) {
  if (upstream?.capabilities?.reasoning?.supported !== true) {
    delete model.thinkingLevelMap
    return false
  }
  let map = isRecord(template?.thinkingLevelMap) ? clone(template.thinkingLevelMap) : undefined
  if (map === undefined || selectableReasoningLevels({ reasoning: true, thinkingLevelMap: map }).length === 0) {
    // A static template may describe an always-on model with no adjustable
    // level (all nulls). Prefer levels actually advertised upstream; when
    // there are none, let pi-ai use its native provider default by not
    // advertising an effort selector at all.
    map = genericThinkingMap(upstream)
  }
  if (selectableReasoningLevels({ reasoning: true, thinkingLevelMap: map }).length === 0) {
    delete model.thinkingLevelMap
    return false
  }
  model.thinkingLevelMap = map
  return true
}

/** Convert upstream scalar pricing to pi-ai's ModelCost. Tiers are not used by DSH. */
function costOf(model, fallback) {
  const base = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...(isRecord(fallback) ? fallback : {}),
  }
  const text = model?.cost?.text
  if (!isRecord(text)) return base
  const input = isRecord(text.input) ? text.input : {}
  const output = isRecord(text.output) ? text.output : {}
  const cache = isRecord(input.cache) ? input.cache : {}
  const read = finitePrice(cache.read)
  let write = finitePrice(cache.write)
  if (write === undefined && isRecord(cache.write)) {
    const values = Object.values(cache.write).map(finitePrice).filter(value => value !== undefined)
    if (values.length > 0) write = Math.max(...values)
  }
  const next = {
    ...base,
    input: finitePrice(input.price) ?? base.input,
    output: finitePrice(output.price) ?? base.output,
    cacheRead: read ?? base.cacheRead,
    cacheWrite: write ?? base.cacheWrite,
  }
  // A template's tier table describes the template, not this model.
  delete next.tiers
  return next
}

function upstreamSupports(model, api) {
  const apis = isRecord(model.api) ? model.api : undefined
  if (apis === undefined) return false
  return (UPSTREAM_KEYS_BY_API[api] ?? []).some(key => isRecord(apis[key]))
}

function apiDesiredByUpstream(model) {
  const apis = isRecord(model.api) ? model.api : {}
  const recommended = API_BY_UPSTREAM[model.recommended_api]
  if (recommended !== undefined && isRecord(apis[model.recommended_api])) return recommended
  const order = ['chat-completions', 'responses', 'messages', 'generate-content']
  for (const key of order) {
    if (isRecord(apis[key]) && API_BY_UPSTREAM[key] !== undefined) return API_BY_UPSTREAM[key]
  }
  return undefined
}

function usableBaseUrl(model, api) {
  for (const key of UPSTREAM_KEYS_BY_API[api] ?? []) {
    const candidate = model?.api?.[key]?.base_url
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    try {
      const url = new URL(candidate)
      if (url.protocol !== 'https:' || url.hostname !== 'opencode.ai'
        || !url.pathname.startsWith('/inference/go/')) continue
      let base = candidate.replace(/\/+$/, '')
      // pi-ai's Anthropic adapter appends /v1/messages itself.
      if (api === 'anthropic-messages' && base.endsWith('/v1')) base = base.slice(0, -3)
      return base
    } catch {
      // Fall through to the fixed official endpoint.
    }
  }
  return DEFAULT_BASE_URLS[api]
}

function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index++
  return index
}

/**
 * Pick the nearest known model as a capability template. New members of an
 * existing family inherit tested wire-compatibility switches and effort maps,
 * while capacity, modalities, name, price, and protocol still come from live.
 */
function chooseTemplate(id, api, current, baseline) {
  const candidates = []
  const seen = new Set()
  for (const source of [current, baseline]) {
    if (!source) continue
    for (const model of source.values()) {
      if (!isRecord(model) || model.api !== api || seen.has(model.id)) continue
      seen.add(model.id)
      candidates.push(model)
    }
  }
  if (candidates.length === 0) return undefined
  const lower = id.toLowerCase()
  let best
  let bestScore = -1
  for (const candidate of candidates) {
    const other = candidate.id.toLowerCase()
    const prefix = commonPrefixLength(lower, other)
    let score = prefix * 10
    if (other.startsWith(`${lower}-`) || lower.startsWith(`${other}-`)) score += 10_000
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

function genericModel(id, name, api, baseUrl, model, input, contextWindow, maxTokens, reasoning) {
  const result = {
    id,
    name,
    api,
    provider: PROVIDER_ID,
    baseUrl,
    reasoning,
    input: input ?? ['text'],
    cost: costOf(model, undefined),
    contextWindow: contextWindow ?? 1_000_000,
    maxTokens: maxTokens ?? 128_000,
    type: 'chat',
  }
  if (api === 'openai-completions') {
    result.compat = {
      supportsStore: false,
      supportsStrictMode: true,
      maxTokensField: 'max_tokens',
    }
  } else if (api === 'openai-responses') {
    result.compat = { sessionAffinityFormat: 'openai-nosession' }
  }
  if (reasoning) {
    const map = genericThinkingMap(model)
    if (selectableReasoningLevels({ reasoning: true, thinkingLevelMap: map }).length > 0) {
      result.thinkingLevelMap = map
    } else {
      result.reasoning = false
    }
  }
  return result
}

function materialize(model, current, baseline) {
  const id = model.id
  const known = current.get(id) ?? baseline.get(id)
  let api
  if (isRecord(known) && SUPPORTED_APIS.has(known.api) && upstreamSupports(model, known.api)) {
    // Preserve the protocol a previously shipped model was tested with; several
    // models expose more than one endpoint and upstream may change its favourite.
    api = known.api
  } else {
    api = apiDesiredByUpstream(model)
  }
  if (api === undefined) return { skipped: 'no DSH-supported chat protocol' }

  const template = isRecord(known) ? known : chooseTemplate(id, api, current, baseline)
  const name = typeof model.name === 'string' && model.name.trim() ? model.name.trim() : (template?.name ?? id)
  const input = normalizeInput(model.modalities?.input) ?? (Array.isArray(template?.input) ? [...template.input] : ['text'])
  const contextWindow = positiveInt(model.limit?.context) ?? positiveInt(template?.contextWindow) ?? 1_000_000
  const maxTokens = positiveInt(model.limit?.output) ?? positiveInt(template?.maxTokens) ?? 128_000
  const reasoning = model?.capabilities?.reasoning?.supported === true
  const baseUrl = usableBaseUrl(model, api)

  if (!isRecord(template)) {
    return { model: genericModel(id, name, api, baseUrl, model, input, contextWindow, maxTokens, reasoning) }
  }

  const next = clone(template)
  next.id = id
  next.name = name
  next.api = api
  next.provider = PROVIDER_ID
  next.baseUrl = baseUrl
  next.type = 'chat'
  next.input = input
  next.contextWindow = contextWindow
  next.maxTokens = maxTokens
  next.cost = costOf(model, template.cost)
  next.reasoning = normalizeReasoning(next, model, template)
  return { model: next }
}

/** Validate the public reply before any model is trusted. */
export function readUpstreamPayload(payload, minimum = MIN_CHAT_MODELS) {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new CatalogError('catalogue reply has no data array')
  }
  const chat = []
  const seen = new Set()
  for (const entry of payload.data) {
    if (!isRecord(entry) || entry.type !== 'chat') continue
    if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id !== entry.id.trim()) {
      throw new CatalogError('catalogue contains a chat model with an invalid id')
    }
    if (seen.has(entry.id)) throw new CatalogError(`catalogue lists model "${entry.id}" more than once`)
    seen.add(entry.id)
    chat.push(entry)
  }
  if (chat.length < minimum) {
    throw new CatalogError(`catalogue exposed only ${chat.length} chat models; expected at least ${minimum}`)
  }
  return chat
}

/**
 * Build the next model objects without mutating anything.
 * @returns {{models: Map<string, object>, stats: object, changed: boolean}}
 */
export function buildCatalog(payload, currentModels, baselineModels = currentModels, minimum = MIN_CHAT_MODELS) {
  const current = currentModels instanceof Map ? currentModels : new Map(Object.entries(currentModels ?? {}))
  const baseline = baselineModels instanceof Map ? baselineModels : new Map(Object.entries(baselineModels ?? {}))
  const upstream = readUpstreamPayload(payload, minimum)
  const models = new Map()
  const skipped = []
  for (const model of upstream) {
    const result = materialize(model, current, baseline)
    if (result.skipped !== undefined) {
      skipped.push({ id: model.id, reason: result.skipped })
      continue
    }
    models.set(model.id, result.model)
  }
  if (models.size < minimum) {
    throw new CatalogError(`only ${models.size} catalogue models can be served by DSH; expected at least ${minimum}`)
  }

  const added = [...models.keys()].filter(id => !current.has(id))
  const removed = [...current.keys()].filter(id => !models.has(id))
  const renamed = []
  for (const [id, model] of models) {
    const before = current.get(id)
    if (before !== undefined && before.name !== model.name) renamed.push({ id, from: before.name, to: model.name })
  }
  let changed = added.length > 0 || removed.length > 0 || skipped.some(entry => current.has(entry.id))
  if (!changed) {
    if (models.size !== current.size) changed = true
    else {
      for (const [id, model] of models) {
        if (JSON.stringify(model) !== JSON.stringify(current.get(id))) {
          changed = true
          break
        }
      }
    }
  }
  return {
    models,
    changed,
    stats: {
      total: models.size,
      added,
      removed,
      renamed,
      skipped,
      protocolCounts: [...models.values()].reduce((counts, model) => {
        counts[model.api] = (counts[model.api] ?? 0) + 1
        return counts
      }, {}),
    },
  }
}

/** Snapshot the live map object (models are immutable by convention; keys are not). */
export function snapshotCatalog(catalog) {
  return new Map(Object.entries(catalog))
}

/** Replace the shared pi-ai catalogue in place, keeping its object identity. */
export function replaceCatalogObject(catalog, models) {
  for (const key of Object.keys(catalog)) delete catalog[key]
  for (const [id, model] of models) catalog[id] = model
}

function describeError(error) {
  const message = error && error.message ? error.message : String(error)
  const cause = error && error.cause
  const detail = cause && (cause.code || cause.message)
  return detail ? `${message} (${detail})` : message
}

/**
 * Read the public upstream catalogue. No API key, cookie, or account data is
 * sent: this endpoint is the catalogue OpenCode publishes for its Go plan.
 */
export async function fetchLiveCatalog(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    url = DEFAULT_CATALOG_URL,
    signal,
  } = options
  if (typeof fetchImpl !== 'function') throw new CatalogError('this runtime provides no fetch implementation')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
  timer.unref?.()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: combined,
      redirect: 'follow',
    })
  } catch (error) {
    clearTimeout(timer)
    throw new CatalogError(`could not reach ${url}: ${describeError(error)}`, { cause: error })
  }
  try {
    if (!response.ok) throw new CatalogError(`${url} answered HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => {})
      throw new CatalogError(`catalogue reply is ${declared} bytes, above ${MAX_RESPONSE_BYTES}`)
    }
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new CatalogError(`catalogue reply is ${text.length} characters, above ${MAX_RESPONSE_BYTES}`)
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch (error) {
      throw new CatalogError(`${url} did not return JSON`, { cause: error })
    }
    return payload
  } catch (error) {
    if (error instanceof CatalogError) throw error
    throw new CatalogError(`reading ${url} failed: ${describeError(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
}
