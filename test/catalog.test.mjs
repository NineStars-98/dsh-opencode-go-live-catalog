import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  CatalogError,
  buildCatalog,
  fetchLiveCatalog,
  readUpstreamPayload,
  replaceCatalogObject,
  selectableReasoningLevels,
  snapshotCatalog,
} from '../catalog.js'

const here = new URL('./fixtures/', import.meta.url)
const live = JSON.parse(fs.readFileSync(new URL('opencode-go-live-2026-12-26.json', here), 'utf8'))
const baseline = new Map(Object.entries(
  JSON.parse(fs.readFileSync(new URL('pi-ai-1.9.0-chat-models.json', here), 'utf8')),
))

function fresh() {
  return new Map(baseline)
}

test('updates the installed chat catalogue to the complete live chat catalogue', () => {
  const before = JSON.stringify([...baseline])
  const result = buildCatalog(live, fresh(), baseline)
  assert.equal(result.changed, true)
  assert.equal(result.models.size, 34)
  assert.deepEqual([...result.models.keys()], live.data.filter(model => model.type === 'chat').map(model => model.id))
  assert.deepEqual(result.stats.added, [
    'muse-ember-1.1',
    'deepseek-v4.1-flash-fast',
    'glm-5.3-fast',
    'kimi-k3.1-pro-fast',
    'kimi-k3.2-flash',
    'subq-savant-1.4',
    'subq-savant-1.5',
  ])
  assert.deepEqual(result.stats.removed, [
    'muse-ember-1.1-free',
    'muse-spark-1.2-contributor',
    'muse-spark-1.3-contributor',
    'subq-savant-1.4-free',
  ])
  assert.deepEqual(result.stats.renamed, [
    { id: 'deepseek-v4.1-flash', from: 'DeepSeek V4.1 Flash 1017', to: 'DeepSeek V4.1 Flash 1214' },
    { id: 'hy4-flash', from: 'Hy4 flash', to: 'Hy4.1 flash' },
  ])
  assert.deepEqual(result.stats.skipped, [])
  assert.deepEqual(result.stats.protocolCounts, {
    'openai-completions': 20,
    'openai-responses': 6,
    'anthropic-messages': 7,
    'google-generative-ai': 1,
  })
  assert.equal(JSON.stringify([...baseline]), before, 'the baseline snapshot must stay untouched')
  for (const model of result.models.values()) {
    assert.equal(model.provider, 'opencode-go')
    assert.equal(model.type, 'chat')
    assert.ok(Number.isInteger(model.contextWindow) && model.contextWindow > 0)
    assert.ok(Number.isInteger(model.maxTokens) && model.maxTokens > 0)
    assert.ok(model.input.length > 0 && model.input.every(value => value === 'text' || value === 'image'))
    assert.ok(model.input.includes('text'))
    assert.match(model.baseUrl, /^https:\/\/opencode\.ai\/inference\/go\//)
    assert.ok(!('thinkingLevelMap' in model) || model.reasoning === true)
    // DSH rejects the whole provider group if a reasoning model offers no
    // selectable effort level. Every reasoning model here must have at least one.
    assert.ok(!model.reasoning || selectableReasoningLevels(model).length > 0, model.id)
  }
})

test('always-on models without adjustable efforts use the native provider default', () => {
  const result = buildCatalog(live, fresh(), baseline)
  for (const id of ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'minimax-m3', 'qwen3.7-plus', 'iceman-contributor-free', 'longcat-2.5']) {
    const model = result.models.get(id)
    // Upstream still says reasoning is supported. DSH needs a non-empty effort
    // list for reasoning:true, so the safe projection is an empty selector.
    assert.equal(model.reasoning, false, id)
    assert.equal('thinkingLevelMap' in model, false, id)
    assert.deepEqual(selectableReasoningLevels(model), [], id)
  }
  assert.ok(selectableReasoningLevels(result.models.get('deepseek-v4.1-flash')).length >= 3)
  assert.ok(selectableReasoningLevels(result.models.get('muse-ember-1.1')).includes('max'))
})

test('does not admit embedding or decision models into the chat picker', () => {
  const result = buildCatalog(live, fresh(), baseline)
  for (const model of result.models.values()) {
    const upstream = live.data.find(entry => entry.id === model.id)
    assert.equal(upstream.type, 'chat')
    assert.ok(model.api !== 'embeddings')
    assert.ok(!model.api.startsWith('typesafe'))
  }
  assert.ok(!result.models.has('text-embedding-3-small'))
  assert.ok(!result.models.has('gemini-embedding-2'))
  assert.ok(!result.models.has('gemini-decision-1'))
  assert.ok(!result.models.has('jev-1.16'))
})

test('new DeepSeek and GLM models inherit their family compatibility', () => {
  const result = buildCatalog(live, fresh(), baseline)
  const flash = result.models.get('deepseek-v4.1-flash-fast')
  assert.equal(flash.api, 'openai-completions')
  assert.equal(flash.baseUrl, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(flash.compat.thinkingFormat, 'deepseek')
  assert.equal(flash.compat.requiresReasoningContentOnAssistantMessages, true)
  assert.equal(flash.compat.maxTokensField, 'max_tokens')
  assert.deepEqual(flash.input, ['text', 'image'])
  assert.equal(flash.contextWindow, 1_000_000)
  assert.equal(flash.maxTokens, 384_000)
  assert.equal(flash.reasoning, true)
  assert.equal(flash.thinkingLevelMap.max, 'max')

  const glm = result.models.get('glm-5.3-fast')
  assert.equal(glm.api, 'openai-completions')
  assert.equal(glm.compat.maxTokensField, 'max_tokens')
  assert.deepEqual(glm.input, ['text'])
  assert.equal(glm.api === 'openai-completions', true)
})

test('new Kimi, Muse and SubQ models use the right protocol and template', () => {
  const result = buildCatalog(live, fresh(), baseline)
  const kimis = result.models.get('kimi-k3.2-flash')
  assert.equal(kimis.api, 'openai-completions')
  assert.equal(kimis.compat.supportsMidConvoSystemMessages, true)
  assert.equal(kimis.compat.supportsStore, false)
  assert.equal(kimis.contextWindow, 1_048_576)
  assert.equal(kimis.maxTokens, 1_048_576)
  assert.deepEqual(kimis.input, ['text', 'image'])
  assert.equal(kimis.maxTokens, live.data.find(model => model.id === 'kimi-k3.2-flash').limit.output)

  for (const id of ['muse-ember-1.1', 'subq-savant-1.4', 'subq-savant-1.5']) {
    const model = result.models.get(id)
    assert.equal(model.api, 'openai-responses', id)
    assert.equal(model.compat.sessionAffinityFormat, 'openai-nosession', id)
    assert.equal(model.reasoning, true, id)
    assert.equal(model.thinkingLevelMap.max, 'max', id)
    assert.equal(model.cost.input, live.data.find(entry => entry.id === id).cost.text.input.price, id)
  }
  assert.equal(result.models.get('muse-ember-1.1').maxTokens, 270_000)
  assert.equal(result.models.get('subq-savant-1.4').contextWindow, 4_194_304)
  assert.equal(result.models.get('subq-savant-1.5').maxTokens, 4_194_304)
})

test('a second identical refresh is a no-op', () => {
  const first = buildCatalog(live, fresh(), baseline)
  const second = buildCatalog(live, first.models, baseline)
  assert.equal(second.changed, false)
  assert.deepEqual(second.stats.added, [])
  assert.deepEqual(second.stats.removed, [])
  assert.deepEqual(second.stats.renamed, [])
  assert.equal(second.stats.total, first.stats.total)
  assert.deepEqual([...second.models.keys()], [...first.models.keys()])
})

test('a previously removed model can return and is recognised as known', () => {
  const first = buildCatalog(live, fresh(), baseline)
  const without = new Map(first.models)
  without.delete('glm-5.4')
  const second = buildCatalog(live, without, baseline)
  assert.equal(second.models.has('glm-5.4'), true)
  assert.deepEqual(second.stats.added, ['glm-5.4'])
  assert.equal(second.models.get('glm-5.4').compat.maxTokensField, 'max_tokens')
})

test('rejects malformed or suspiciously small catalogues as a whole', () => {
  assert.throws(() => readUpstreamPayload(null), CatalogError)
  assert.throws(() => readUpstreamPayload({ data: [] }), CatalogError)
  assert.throws(() => readUpstreamPayload({ data: [{ id: 'x', type: 'embedding' }] }), CatalogError)
  assert.throws(() => readUpstreamPayload({
    data: [
      { id: 'same', type: 'chat' },
      { id: 'same', type: 'chat' },
      { id: 'a', type: 'chat' }, { id: 'b', type: 'chat' }, { id: 'c', type: 'chat' }, { id: 'd', type: 'chat' },
    ],
  }), /more than once/)
  assert.throws(() => readUpstreamPayload({
    data: [
      { id: ' lead', type: 'chat' },
      { id: 'a', type: 'chat' }, { id: 'b', type: 'chat' }, { id: 'c', type: 'chat' }, { id: 'd', type: 'chat' },
    ],
  }), /invalid id/)
  assert.throws(() => buildCatalog(live, fresh(), baseline, 35), /at least 35/)
})

test('skips unsupported protocols and fails when too few chat models remain', () => {
  const unsupported = {
    data: Array.from({ length: 5 }, (_, index) => ({
      id: `future-${index}`,
      type: 'chat',
      recommended_api: 'some-unknown-protocol',
      api: { 'some-unknown-protocol': { base_url: 'https://opencode.ai/inference/go/future/v1' } },
      modalities: { input: ['text'] },
      limit: { context: 1000, output: 100 },
      capabilities: { reasoning: { supported: false } },
    })),
  }
  assert.throws(() => buildCatalog(unsupported, fresh(), baseline), /can be served by DSH/)

  const mixed = {
    data: [
      ...live.data.filter(model => model.type === 'chat').slice(0, 5),
      ...unsupported.data.map(entry => ({ ...entry, id: `extra-${entry.id}` })),
    ],
  }
  const result = buildCatalog(mixed, fresh(), baseline)
  assert.equal(result.models.size, 5)
  assert.equal(result.stats.skipped.length, 5)
  assert.ok(result.stats.skipped.every(entry => /no DSH-supported chat protocol/.test(entry.reason)))
})

test('handles a brand-new family without a template through the generic path', () => {
  const payload = {
    data: [
      ...live.data.filter(model => model.type === 'chat').slice(0, 5),
      {
        id: 'brand-new-family',
        type: 'chat',
        name: 'Brand New Family',
        recommended_api: 'chat-completions',
        api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
        modalities: { input: ['text', 'image/png', 'video/mp4'] },
        limit: { context: 222000, output: 12000 },
        capabilities: { reasoning: { supported: true, effort: ['none', 'low', 'max'] } },
        cost: { text: { input: { price: 1.25 }, output: { price: 3.5 } } },
      },
    ],
  }
  // No prior catalogue at all forces the generic model builder for every entry.
  const result = buildCatalog(payload, new Map(), new Map())
  const model = result.models.get('brand-new-family')
  assert.equal(model.api, 'openai-completions')
  assert.deepEqual(model.input, ['text', 'image'])
  assert.equal(model.contextWindow, 222000)
  assert.equal(model.maxTokens, 12000)
  assert.equal(model.reasoning, true)
  assert.equal(model.thinkingLevelMap.off, 'none')
  assert.equal(model.thinkingLevelMap.low, 'low')
  assert.equal(model.thinkingLevelMap.max, 'max')
  assert.equal(model.thinkingLevelMap.medium, null)
  assert.equal(model.cost.input, 1.25)
  assert.equal(model.cost.output, 3.5)
  assert.equal(model.provider, 'opencode-go')
  assert.deepEqual(model.input, ['text', 'image'])
})

test('catalog replacement keeps the module map identity and can be rolled back', () => {
  const shared = { ...Object.fromEntries(baseline) }
  const snapshot = snapshotCatalog(shared)
  const result = buildCatalog(live, snapshot, snapshot)
  replaceCatalogObject(shared, result.models)
  assert.equal(shared['muse-ember-1.1'].api, 'openai-responses')
  assert.equal('muse-spark-1.2-contributor' in shared, false)
  assert.equal(Object.keys(shared).length, 34)
  replaceCatalogObject(shared, snapshot)
  assert.deepEqual(Object.keys(shared), Object.keys(Object.fromEntries(snapshot)))
  assert.equal(shared['deepseek-v4.1-flash'].name, 'DeepSeek V4.1 Flash 1017')
  assert.equal(shared['muse-ember-1.1'], undefined)
})

test('fetch uses only public headers and rejects HTTP or JSON failures', async () => {
  let seen
  const fetched = await fetchLiveCatalog({
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return new Response(JSON.stringify(live), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(fetched.data.length, 42)
  assert.equal(seen.url, 'https://opencode.ai/inference/go/v1/models')
  assert.equal(seen.init.method, 'GET')
  assert.deepEqual(Object.keys(seen.init.headers).sort(), ['accept', 'user-agent'])
  assert.equal('authorization' in seen.init.headers, false)
  assert.match(seen.init.headers['user-agent'], /^dsh-opencode-go-live-catalog\//)

  await assert.rejects(
    fetchLiveCatalog({ timeoutMs: 1000, fetchImpl: async () => new Response('no', { status: 503 }) }),
    /HTTP 503/,
  )
  await assert.rejects(
    fetchLiveCatalog({ timeoutMs: 1000, fetchImpl: async () => new Response('<html>not json</html>', { status: 200 }) }),
    /did not return JSON/,
  )
  await assert.rejects(
    fetchLiveCatalog({ timeoutMs: 1000, fetchImpl: async () => { throw new TypeError('network down') } }),
    /could not reach/,
  )
})

test('fetch enforces timeout and response size guards', async () => {
  await assert.rejects(
    fetchLiveCatalog({
      timeoutMs: 25,
      fetchImpl: async (_url, init) => await new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      }),
    }),
    /could not reach/,
  )
  await assert.rejects(
    fetchLiveCatalog({
      timeoutMs: 1000,
      fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-length': '999999999' } }),
    }),
    /above/,
  )
})
