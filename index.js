/**
 * DeepSeek Harness host plugin: keep the OpenCode Go model selector in step
 * with OpenCode's public catalogue.
 *
 * DSH 0.4.0-rc.1 ships a static pi-ai 1.11.0 OpenCode Go catalogue. Refreshing
 * it through `ctx.piAiProviders.register()` alone cannot add models that speak
 * a different protocol from the installed ones, because a profile can only
 * override the wire protocol for the whole route. We therefore update the
 * installed catalogue's shared in-memory chat-model map, then publish a fresh
 * provider registration so the adapter rebuilds its snapshot. The registration
 * is a normal pi-ai profile row, so Models settings still edits this route as
 * an OpenCode Go account.
 */

import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_TIMEOUT_MS,
  PROVIDER_ID,
  buildCatalog,
  fetchLiveCatalog,
  replaceCatalogObject,
  snapshotCatalog,
} from './catalog.js'

export const name = 'opencode-go-live-catalog'
export const inject = ['piAiProviders']

const REFRESH_INTERVAL_MS = 30 * 60 * 1000
const RETRY_INTERVAL_MS = 60 * 1000
const PLUGIN_VERSION = '1.0.1'
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STATUS_FILE = path.join(DSH_HOME, 'logs', 'opencode-go-live-catalog-status.json')
const RUNTIME_FACTS = {
  argv: process.argv,
  resourcesPath: process.resourcesPath,
  cwd: process.cwd(),
  dshHome: DSH_HOME,
  dshInstallDir: process.env.DSH_INSTALL_DIR ?? null,
  dshProfileDir: process.env.DSH_PROFILE_DIR ?? null,
}

function recordStatus(update) {
  try {
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true })
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...RUNTIME_FACTS, ...update, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
  } catch {
    // Diagnostics are best-effort and must not interfere with model discovery.
  }
}

recordStatus({
  state: 'loading',
  pluginVersion: PLUGIN_VERSION,
  pid: process.pid,
  node: process.version,
})

function nodeModulesRoot() {
  const candidates = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    candidates.push(path.resolve(installDir, '..', '..'))
  }
  // The Desktop host is launched as `<exe> .../dsh-desktop-host/lib/index.js
  // <...>/app.asar/dsh ...`; its process environment does not carry the
  // DSH_INSTALL_DIR that tool subprocesses receive.
  const cliRoot = process.argv[2]
  if (typeof cliRoot === 'string' && cliRoot.length > 0) {
    candidates.push(path.join(cliRoot, 'node_modules'))
  }
  const hostEntry = process.argv[1]
  if (typeof hostEntry === 'string') {
    const marker = `${path.sep}node_modules${path.sep}`
    const at = hostEntry.lastIndexOf(marker)
    if (at >= 0) candidates.push(hostEntry.slice(0, at + marker.length - 1))
  }
  if (typeof process.resourcesPath === 'string') {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules'))
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, '@earendil-works', 'pi-ai', 'package.json'))
        && fs.existsSync(path.join(candidate, '@deepseek-ai', 'dsh-llm-pi-ai', 'package.json'))) {
        return candidate
      }
    } catch {
      // Try the next packaging layout.
    }
  }
  throw new Error('cannot locate the installed DSH node_modules; tried: ' + candidates.join(' | '))
}

function piAiModelsModule() {
  return path.join(nodeModulesRoot(), '@earendil-works', 'pi-ai', 'dist', 'providers', 'opencode-go.models.js')
}

function piAiAdapterModule() {
  return path.join(nodeModulesRoot(), '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')
}

/**
 * Reuse the exact profile schema the installed pi-ai adapter gives its own
 * `providers` entries. Besides validation, this is what lets the Models page
 * keep recognizing OpenCode Go as a pi-ai provider while this row owns it.
 */
async function loadProfileConfig() {
  try {
    const adapter = await import(pathToFileURL(piAiAdapterModule()).href)
    return adapter.Config?.dict?.providers?.inner
  } catch (error) {
    recordStatus({ state: 'schema-load-failed', error: error?.stack ?? String(error) })
    console.warn(`[${name}] cannot load the installed pi-ai profile schema: ${error?.message ?? String(error)}`)
    return undefined
  }
}

export const Config = await loadProfileConfig()

function deref(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    && typeof value.subscribe === 'function'
    ? value.get()
    : value
}

/** The row's config is a pi-ai profile. Drop values that only restate schema defaults. */
function profileFromConfig(config) {
  const profile = {}
  for (const [key, raw] of Object.entries(config ?? {})) {
    const value = deref(raw)
    if (value === undefined) continue
    if (key === 'models' && Array.isArray(value) && value.length === 0) continue
    if (['modelOverrides', 'compat', 'headers', 'thinkingBudgets'].includes(key)
      && value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === 0) continue
    profile[key] = structuredClone(value)
  }
  if (profile.displayName === undefined) profile.displayName = 'OpenCode Go'
  return profile
}

function isoNow() {
  return new Date().toISOString()
}

function compactIds(ids) {
  return ids.length === 0 ? '-' : ids.join(', ')
}

export function apply(ctx, config) {
  const profile = profileFromConfig(config)
  const explicitModels = Array.isArray(profile.models) && profile.models.length > 0

  ctx.effect(() => {
    let disposed = false
    let timer
    let inflight
    let controller
    let runtimeCatalog
    let baseline
    let lastGood
    let registration

    const log = (level, message) => {
      try {
        const logger = ctx.logger ?? console
        const fn = typeof logger[level] === 'function' ? logger[level].bind(logger) : logger.info?.bind(logger) ?? console.log
        fn(`[${name}] ${message}`)
      } catch {
        // Logging must never take the host plugin or an in-flight refresh down.
      }
    }

    const schedule = (delay) => {
      if (disposed) return
      timer = setTimeout(() => {
        timer = undefined
        void refresh()
      }, delay)
      timer.unref?.()
    }

    async function ensureRuntime() {
      if (runtimeCatalog !== undefined) return
      const imported = await import(pathToFileURL(piAiModelsModule()).href)
      const catalog = imported.OPENCODE_GO_MODELS
      if (catalog === null || typeof catalog !== 'object') {
        throw new Error('the installed pi-ai OpenCode Go catalogue was not found')
      }
      runtimeCatalog = catalog
      baseline = snapshotCatalog(catalog)
      lastGood = new Map(baseline)
    }

    async function refresh() {
      if (disposed) return
      if (inflight !== undefined) return inflight
      let ok = false
      controller = new AbortController()
      const localController = controller
      inflight = (async () => {
        try {
          await ensureRuntime()
          if (disposed) return
          const payload = await fetchLiveCatalog({ timeoutMs: DEFAULT_TIMEOUT_MS, signal: localController.signal })
          if (disposed) return

          const built = buildCatalog(payload, lastGood, baseline)
          const previous = lastGood
          let mutated = false
          try {
            if (built.changed) {
              replaceCatalogObject(runtimeCatalog, built.models)
              mutated = true
            }
            if (registration === undefined) {
              registration = ctx.piAiProviders.register(PROVIDER_ID, profile)
            } else if (built.changed) {
              registration.replace(profile)
            }
            lastGood = built.models
          } catch (error) {
            if (mutated) replaceCatalogObject(runtimeCatalog, previous)
            throw error
          }

          const { stats } = built
          const nameChanges = stats.renamed.map(change => `${change.id}: ${change.from} → ${change.to}`)
          const skipped = stats.skipped.map(entry => `${entry.id} (${entry.reason})`)
          let verification
          try {
            const llm = ctx.get('llm')
            if (llm !== undefined) {
              const listed = await llm.listModels(PROVIDER_ID)
              const provider = llm.listProviders().find(entry => entry.id === PROVIDER_ID)
              const configurable = llm.listConfigurableProviders().find(entry => entry.provider === PROVIDER_ID)
              const sample = listed.find(entry => entry.id === 'deepseek-v4.1-flash-fast')
              verification = {
                adapterCount: listed.length,
                adapterModels: listed.map(entry => entry.id),
                provider: provider ?? null,
                configurable: configurable ?? null,
                sample: sample === undefined ? null : await llm.resolveModelInfo(PROVIDER_ID, sample.id),
              }
              const models = ctx.get('modelController')
              if (models !== undefined) {
                const uiCatalog = await models.catalog()
                const group = uiCatalog.groups.find(entry => entry.id === PROVIDER_ID)
                verification.uiCatalog = group === undefined
                  ? { missing: true, failures: uiCatalog.failures ?? [] }
                  : {
                    id: group.id,
                    name: group.name,
                    count: group.models.length,
                    newModels: group.models.filter(entry => stats.added.includes(entry.id)),
                    defaultSelection: uiCatalog.default,
                  }
              }
            }
          } catch (error) {
            verification = { error: error?.message ?? String(error) }
          }
          log('info', `${isoNow()} 刷新成功：${stats.total} 个聊天模型；新增 [${compactIds(stats.added)}]；移除 [${compactIds(stats.removed)}]；改名 [${compactIds(nameChanges)}]；协议 ${JSON.stringify(stats.protocolCounts)}${skipped.length ? `；跳过 [${compactIds(skipped)}]` : ''}`)
          recordStatus({
            state: 'ok',
            pluginVersion: PLUGIN_VERSION,
            pid: process.pid,
            refreshedAt: isoNow(),
            total: stats.total,
            added: stats.added,
            removed: stats.removed,
            renamed: stats.renamed,
            skipped: stats.skipped,
            protocolCounts: stats.protocolCounts,
            registered: registration !== undefined,
            verification,
          })
          ok = true
        } catch (error) {
          if (!disposed) {
            log('warn', `${isoNow()} 刷新失败，保留上一次可用模型目录：${error?.message ?? String(error)}`)
            recordStatus({
              state: 'failed',
              pluginVersion: PLUGIN_VERSION,
              pid: process.pid,
              failedAt: isoNow(),
              error: error?.stack ?? error?.message ?? String(error),
              retainedModels: lastGood?.size ?? null,
              registered: registration !== undefined,
            })
          }
        } finally {
          inflight = undefined
          controller = undefined
          schedule(ok ? REFRESH_INTERVAL_MS : RETRY_INTERVAL_MS)
        }
      })()
      return inflight
    }

    log('info', `${isoNow()} v${PLUGIN_VERSION} 已启动；${explicitModels ? '检测到显式 models 配置，按配置固定模型列表' : `将自动同步 ${PROVIDER_ID} 模型目录`}`)

    if (explicitModels) {
      try {
        registration = ctx.piAiProviders.register(PROVIDER_ID, profile)
        recordStatus({
          state: 'ok',
          pluginVersion: PLUGIN_VERSION,
          mode: 'explicit-models',
          pid: process.pid,
          refreshedAt: isoNow(),
          total: profile.models.length,
          registered: true,
        })
      } catch (error) {
        log('error', `无法注册显式模型配置：${error?.message ?? String(error)}`)
        recordStatus({ state: 'failed', pluginVersion: PLUGIN_VERSION, pid: process.pid, error: error?.stack ?? String(error) })
      }
    } else {
      void refresh()
    }

    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      controller?.abort()
      if (registration !== undefined) {
        try {
          registration()
        } catch (error) {
          log('warn', `注销实时目录时出现错误：${error?.message ?? String(error)}`)
        }
        registration = undefined
      }
      if (runtimeCatalog !== undefined && baseline !== undefined) {
        try {
          replaceCatalogObject(runtimeCatalog, baseline)
          const restoredModels = Object.keys(runtimeCatalog).length
          recordStatus({
            state: 'disabled',
            pluginVersion: PLUGIN_VERSION,
            pid: process.pid,
            registered: false,
            restoredModels,
          })
        } catch {
          // The process is usually tearing down; the original objects remain in baseline.
        }
      }
    }
  })
}
