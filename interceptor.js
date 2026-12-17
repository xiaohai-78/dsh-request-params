/**
 * Applies the rules to the model requests this process sends.
 *
 * dsh's model adapters all send requests through the global `fetch`, so wrapping it is the one place that sees every
 * route (the DeepSeek adapter and the `llm-pi-ai` providers). The wrapper only touches POST requests whose body is a JSON
 * object and whose URL looks like a model endpoint or is a path a rule names; everything else passes straight through. An
 * internal failure never stops a request: it is sent unchanged and the failure is shown in the request log.
 */
import { Buffer } from 'node:buffer'
import { CREDENTIAL_HEADERS, applyRules, invalidTargets, requestModel, rulesFor, targetsUrl } from './rules.js'

/** The header the DeepSeek adapter sets to the dsh session id; `{{session}}` uses it when present. */
export const SESSION_HEADER = 'x-deepseek-harness-session-id'
/** The most sent-body text the request log keeps across all requests, and the most one body may have, in UTF-8 bytes. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024
/** How much of a non-2xx response body is kept for the request log. */
export const ERROR_TEXT_CHARS = 2048
const VALUE_TEXT_CHARS = 300
const MAX_CHANGES_PER_ENTRY = 60
const MAX_ENDPOINTS = 50
const MAX_MODELS_PER_ENDPOINT = 10

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const hasRequest = input => typeof Request !== 'undefined' && input instanceof Request

/**
 * The headers the plugin saw, as a list the page can show: the name and value, whether a parameter set it, and
 * whether its value is sensitive. A credential header is always sensitive; any header whose value holds an
 * environment value a rule used is sensitive too.
 */
function headersOf(headers, setNames, secrets) {
  return [...headers].map(([name, value]) => ({
    name,
    value,
    set: setNames.has(name.toLowerCase()),
    secret: CREDENTIAL_HEADERS.has(name.toLowerCase()) || secrets.some(secret => secret !== '' && value.includes(secret)),
  }))
}

/**
 * @param {RequestInfo | URL} input - the first argument of `fetch`.
 * @returns {URL | undefined} the absolute URL, or undefined when it cannot be read.
 */
function urlOf(input) {
  try {
    if (input instanceof URL) return input
    return new URL(typeof input === 'string' ? input : input.url)
  } catch {
    // A relative or malformed URL is not a model endpoint; `fetch` reports it.
    return undefined
  }
}

/**
 * @param {RequestInfo | URL} input - the first argument of `fetch`.
 * @param {RequestInit | undefined} init - the second argument.
 * @returns {Promise<string | undefined>} the request body as text, or undefined when the body is absent or is a stream.
 */
async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === 'string') return body
  if (body === undefined && hasRequest(input)) return input.body === null ? undefined : await input.clone().text()
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return new TextDecoder().decode(body)
  return undefined
}

/**
 * @param {Response} response - a cloned response.
 * @param {number} limit - the most characters to read.
 * @returns {Promise<string>} the start of the body.
 */
async function readHead(response, limit) {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.cancel().catch(() => {
      // The clone's other branch is the one the caller reads; a failed cancel here changes nothing for it.
    })
  }
  return text.slice(0, limit)
}

/** @param {unknown} value - a change value. @returns {string | undefined} its JSON text, cut for the log. */
function valueText(value) {
  if (value === undefined) return undefined
  const text = JSON.stringify(value)
  return text.length > VALUE_TEXT_CHARS ? `${text.slice(0, VALUE_TEXT_CHARS)}…` : text
}

/**
 * Create the fetch wrapper and its request log.
 * @param {{ getConfig: () => { enabled: boolean, rules: object[] }, beforeRequest?: () => Promise<void>,
 *   env?: Record<string, string | undefined>, now?: () => number, target?: { fetch: typeof fetch }, maxRecent?: number,
 *   maxBodyBytes?: number }} options -
 *   where the current rules come from (read on every request), a hook awaited before the rules are read on each POST
 *   (the host reloads rules changed on disk there; a rejection is ignored), the environment `{{env:NAME}}` reads, the clock,
 *   the object whose `fetch` is wrapped, how many requests the log keeps, and the total body-text budget in bytes.
 * @returns {{ install: () => void, uninstall: () => void, recent: () => object[], endpoints: () => object[],
 *   body: (id: number) => { text: string, secrets: string[] } | undefined, clearRecent: () => void }} `install` wraps
 *   `target.fetch`; `uninstall` restores it when the wrapper is still the outermost one and otherwise turns the wrapper
 *   into a pass-through; `recent` lists the logged requests newest first without their body text; `body` gives one
 *   request's sent body and the environment values it may contain; `endpoints` lists the model endpoints seen;
 *   `clearRecent` empties the log and keeps the endpoints.
 */
export function createInterceptor({ getConfig, beforeRequest = async () => {}, env = process.env, now = Date.now, target = globalThis, maxRecent = 50, maxBodyBytes = MAX_BODY_BYTES }) {
  let original
  let active = false
  let seq = 0
  const log = []
  const endpoints = new Map()
  const bodies = new Map()
  let bodyBytes = 0

  /** Forget a request's kept body, if it still has one. */
  const forgetBody = (id) => {
    const record = bodies.get(id)
    if (record === undefined) return
    bodies.delete(id)
    bodyBytes -= record.bytes
  }

  /**
   * Keep the exact text a request was handed to fetch with, within the body budget. The oldest kept bodies are
   * released first; their records stay and say so.
   */
  const keepBody = (entry, text, secrets) => {
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > maxBodyBytes) {
      entry.bodyState = 'too-large'
      return
    }
    while (bodyBytes + bytes > maxBodyBytes) {
      const oldest = log.find(item => bodies.has(item.id))
      if (oldest === undefined) break
      forgetBody(oldest.id)
      oldest.bodyState = 'released'
    }
    bodies.set(entry.id, { text, secrets: [...new Set(secrets)].filter(secret => typeof secret === 'string' && secret !== ''), bytes })
    bodyBytes += bytes
    entry.bodyState = 'kept'
    entry.bodyBytes = bytes
  }

  const remember = (entry, url, model) => {
    log.push(entry)
    if (log.length > maxRecent) forgetBody(log.shift().id)
    const key = `${url.host}${url.pathname}`
    let endpoint = endpoints.get(key)
    if (endpoint === undefined) {
      endpoint = { scheme: url.protocol.slice(0, -1), host: url.host, path: url.pathname, count: 0, models: [], lastAt: entry.at }
      endpoints.set(key, endpoint)
    }
    endpoint.count += 1
    endpoint.lastAt = entry.at
    if (model !== undefined && !endpoint.models.includes(model) && endpoint.models.length < MAX_MODELS_PER_ENDPOINT) endpoint.models.push(model)
    if (endpoints.size > MAX_ENDPOINTS) {
      const oldest = [...endpoints.values()].reduce((a, b) => (a.lastAt <= b.lastAt ? a : b))
      endpoints.delete(`${oldest.host}${oldest.path}`)
    }
  }

  /**
   * Work out what to send for one call, and log it.
   * @returns {Promise<{ input: RequestInfo | URL, init: RequestInit | undefined, entry?: object, secrets?: string[] }>} the
   *   arguments to pass on, and the environment values the rules put into this request.
   */
  const prepare = async (input, init) => {
    const method = (init?.method ?? (hasRequest(input) ? input.method : 'GET')).toUpperCase()
    const url = urlOf(input)
    if (method !== 'POST' || url === undefined) return { input, init }
    await beforeRequest().catch(() => {
      // A failed reload keeps the rules already in memory.
    })
    const config = getConfig()
    const { modelEndpoint, rules } = rulesFor(config, url)
    if (!modelEndpoint && !rules.some(rule => targetsUrl(rule, url))) return { input, init }
    const text = await bodyTextOf(input, init)
    if (text === undefined) return { input, init }
    if (Buffer.byteLength(text, 'utf8') > maxBodyBytes) {
      // Too large to read and keep: remember that it went out, without its body.
      const entry = { id: ++seq, at: now(), method, host: url.host, path: url.pathname, model: undefined, paused: !config.enabled, matched: [], changed: false, changes: [], skipped: [], bodyState: 'too-large' }
      try {
        entry.headers = headersOf(new Headers(init?.headers ?? (hasRequest(input) ? input.headers : undefined)), new Set(), [])
      } catch {
        entry.headers = []
      }
      remember(entry, url, undefined)
      return { input, init, entry }
    }
    let body
    try {
      body = JSON.parse(text)
    } catch {
      // Not JSON: not a model call this plugin can change.
      return { input, init }
    }
    if (!isObject(body)) return { input, init }
    const model = requestModel(body, url)
    const entry = { id: ++seq, at: now(), method, host: url.host, path: url.pathname, model, paused: !config.enabled, matched: [], changed: false, changes: [], skipped: [] }
    remember(entry, url, model)
    let headers
    let seenHeaders = []
    try {
      headers = new Headers(init?.headers ?? (hasRequest(input) ? input.headers : undefined))
      seenHeaders = headersOf(headers, new Set(), [])
      const result = applyRules({ ...config, rules }, { url, body }, { env, session: headers.get(SESSION_HEADER) ?? undefined })
      entry.matched = result.matched
      entry.invalid = invalidTargets({ rules }, url, model)
      entry.skipped = result.skipped.map(({ rule, kind, path, reason, detail }) => ({ rule, kind, path, reason, detail }))
      entry.changes = result.changes.slice(0, MAX_CHANGES_PER_ENTRY).map(change => ({ rule: change.rule, kind: change.kind, path: change.path, value: valueText(change.value), secret: change.secret === true }))
      if (result.changes.length > MAX_CHANGES_PER_ENTRY) entry.moreChanges = result.changes.length - MAX_CHANGES_PER_ENTRY
      const setNames = new Set(Object.keys(result.headers.set).map(name => name.toLowerCase()))
      if (!result.changed) {
        keepBody(entry, text, result.secrets)
        entry.headers = headersOf(headers, setNames, result.secrets)
        return { input, init, entry, secrets: result.secrets }
      }
      for (const name of result.headers.remove) headers.delete(name)
      for (const [name, value] of Object.entries(result.headers.set)) headers.set(name, value)
      // The body length changes, so a declared length would be wrong; fetch computes it again.
      headers.delete('content-length')
      entry.changed = true
      const sentText = JSON.stringify(result.body)
      keepBody(entry, sentText, result.secrets)
      entry.headers = headersOf(headers, setNames, result.secrets)
      return { input, init: { ...init, headers, body: sentText }, entry, secrets: result.secrets }
    } catch (error) {
      entry.changed = false
      entry.failed = error instanceof Error ? error.message : String(error)
      keepBody(entry, text, [])
      entry.headers = seenHeaders
      return { input, init, entry }
    }
  }

  const wrapped = async function (input, init) {
    if (!active) return original.call(this, input, init)
    let prepared
    try {
      prepared = await prepare(input, init)
    } catch {
      // Reading the request failed (for example a consumed Request); send it as it was.
      prepared = { input, init }
    }
    const { entry, secrets = [] } = prepared
    const started = now()
    let response
    try {
      response = await original.call(this, prepared.input, prepared.init)
    } catch (error) {
      if (entry !== undefined) {
        // A request the caller cancelled (the stop button) is not a connection failure.
        if (error?.name === 'AbortError') entry.aborted = true
        else entry.networkError = error instanceof Error ? error.message : String(error)
      }
      throw error
    }
    if (entry !== undefined) {
      entry.status = response.status
      entry.durationMs = now() - started
      if (!response.ok) {
        const copy = response.clone()
        const hidden = [...new Set(secrets)].filter(value => value.length >= 4)
        // A gateway may echo a value back in its error; a value that came from the environment is never kept.
        readHead(copy, ERROR_TEXT_CHARS).then(text => { entry.errorText = hidden.reduce((out, value) => out.split(value).join('[env]'), text) }, () => {
          // The error body could not be read; the status is still logged.
        })
      }
    }
    return response
  }

  return {
    install() {
      if (active) return
      original = target.fetch
      target.fetch = wrapped
      active = true
    },
    uninstall() {
      if (!active) return
      active = false
      if (target.fetch === wrapped) target.fetch = original
    },
    recent: () => log.map(entry => structuredClone(entry)).reverse(),
    endpoints: () => [...endpoints.values()].map(endpoint => structuredClone(endpoint)).sort((a, b) => b.lastAt - a.lastAt),
    body(id) {
      const record = bodies.get(id)
      return record === undefined ? undefined : { text: record.text, secrets: [...record.secrets] }
    },
    clearRecent() {
      log.length = 0
      bodies.clear()
      bodyBytes = 0
    },
  }
}
