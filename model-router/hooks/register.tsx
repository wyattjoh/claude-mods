import type { EngineInterface as Engine, PluginOptions, Register } from 'claude-code'
import type { Route } from '../types'

const routedRef = { plugin: 'model-router', key: 'routed' } as const
const routeRef = { plugin: 'model-router', key: 'route' } as const

/** Decision models read a bounded window of the state; the head carries the request. */
const MAX_STATE_CHARS = 1500

export type Choices = Record<string, string>

/**
 * Parses `alias: description; alias: description` into an object; entries
 * without a colon or with an empty alias are skipped.
 */
export function parseChoices(raw: unknown): Choices {
  if (typeof raw !== 'string') return {}
  const entries = raw
    .split(';')
    .map(entry => entry.trim())
    .filter(entry => entry.includes(':'))
    .map(entry => {
      const at = entry.indexOf(':')
      return [entry.slice(0, at).trim(), entry.slice(at + 1).trim()] as const
    })
    .filter(([alias, description]) => alias !== '' && description !== '')
  return Object.fromEntries(entries)
}

/**
 * The System One request body asking which of `choices` fits `text`.
 */
export function decisionRequest(text: string, choices: Choices, instructions: string) {
  return {
    state: { request: text.slice(0, MAX_STATE_CHARS) },
    questions: { model: { type: 'choice', instructions, criteria: choices } },
  }
}

/**
 * Reads the pick out of a System One response: the chosen alias when it is
 * one of `choices` and its probability reaches `minProbability`.
 */
export function readPick(body: unknown, choices: Choices, minProbability: number): Route {
  const answer = (body as { answers?: { model?: { choice?: unknown; probabilities?: Record<string, unknown> } } } | null)
    ?.answers?.model
  const choice = answer?.choice
  if (typeof choice !== 'string' || !Object.hasOwn(choices, choice)) return { pick: null, reason: 'no usable answer' }
  const probability = Number(answer?.probabilities?.[choice] ?? 0)
  const shown = probability.toFixed(2)
  return probability >= minProbability
    ? { pick: choice, reason: `p=${shown}` }
    : { pick: null, reason: `${choice} at p=${shown} is under ${minProbability}` }
}

/**
 * Whether the session already runs the model an alias names
 * (`opus` and `claude-opus-5-5`, or two spellings of one id).
 */
export function isSameModel(alias: string, sessionModel: string): boolean {
  const a = alias.toLowerCase()
  const s = sessionModel.toLowerCase()
  return a === s || s.includes(`-${a}-`) || s.startsWith(`${a}-`)
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({ name: 'model-router', description: "Show the model router's decision for this session" })
    return result
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await $.state.set(routedRef, false)
      await $.state.set(routeRef, null)
    }
    return next(e)
  })

  on('command.run', { command: 'model-router' }, async $ => {
    const route = (await $.state.get(routeRef)).value
    const model = await $.session.model()
    if (!endpointOf(options)) return { text: 'model-router: off (no endpoint set in /config)' }
    if (!route) return { text: `model-router: no prompt routed yet; session model ${model}` }
    return { text: `model-router: ${route.pick ?? 'kept the current model'} (${route.reason}); session model ${model}` }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'composer' || e.command || e.isMeta || e.attachments?.length) return next(e)
    if (!endpointOf(options) || Object.keys(parseChoices(options.choices)).length === 0) return next(e)
    if ((await $.state.get(routedRef)).value === true) return next(e)
    await $.state.set(routedRef, true)
    if ((await $.session.turns()) > 0) return next(e)
    // /model can't run inside a hook the turn waits on, so hold the prompt,
    // switch once the session is idle, then send the prompt as typed.
    const text = e.text
    $.clock.after(0, () => routeThenSubmit($, options, text))
    return { drop: 'model-router: picking a model for this session…' }
  })
}

function endpointOf(options: PluginOptions): string {
  return typeof options.endpoint === 'string' ? options.endpoint.trim() : ''
}

function numberOption(options: PluginOptions, key: 'minProbability' | 'timeoutMs', fallback: number): number {
  const value = Number(options[key])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

async function routeThenSubmit($: Engine, options: PluginOptions, text: string) {
  try {
    const route = await decide($, options, text)
    await $.state.set(routeRef, route)
    if (route.pick !== null && !isSameModel(route.pick, await $.session.model())) {
      await switchForSession($, route.pick)
      $.ui.log(`model-router: this session runs ${route.pick} (${route.reason}); your default model is unchanged`)
    }
  } catch (error) {
    await $.state.set(routeRef, { pick: null, reason: `error: ${String(error).slice(0, 120)}` })
  } finally {
    await $.prompt.submit({ text, asUser: true })
  }
}

async function decide($: Engine, options: PluginOptions, text: string): Promise<Route> {
  const choices = parseChoices(options.choices)
  const instructions = typeof options.instructions === 'string' && options.instructions.trim() !== ''
    ? options.instructions
    : 'Which model should handle this request?'
  const request = $.http
    .fetch(endpointOf(options), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(decisionRequest(text, choices, instructions)),
    })
    .then(response => response.ok
      ? readPick(JSON.parse(response.text), choices, numberOption(options, 'minProbability', 0.4))
      : { pick: null, reason: `endpoint answered ${response.status}` })
  const timeoutMs = numberOption(options, 'timeoutMs', 2500)
  const timeout = $.clock.sleep(timeoutMs).then((): Route => ({ pick: null, reason: `timed out after ${timeoutMs}ms` }))
  return Promise.race([request, timeout])
}

/**
 * Switches the live model with /model, which also saves it as the default,
 * then writes the user settings file back as it was so the default stays.
 * Writes nothing back when anything besides `model` changed meanwhile.
 */
async function switchForSession($: Engine, alias: string) {
  const path = `${await $.env.get('HOME')}/.claude/settings.json`
  const original = await readText($, path)
  await $.command.run({ command: 'model', args: alias })
  if (original === null) return
  const after = await readText($, path)
  if (after === null || after === original) return
  if (!onlyModelDiffers(original, after)) {
    $.ui.log('model-router: settings.json changed beyond the model while switching; left it as is')
    return
  }
  await $.fs.write(path, original)
}

async function readText($: Engine, path: string): Promise<string | null> {
  try {
    return String(await $.fs.read(path))
  } catch {
    return null
  }
}

/**
 * True when two settings files parse and differ in nothing but `model`.
 */
export function onlyModelDiffers(before: string, after: string): boolean {
  try {
    const { model: _before, ...restBefore } = JSON.parse(before) as Record<string, unknown>
    const { model: _after, ...restAfter } = JSON.parse(after) as Record<string, unknown>
    return JSON.stringify(restBefore) === JSON.stringify(restAfter)
  } catch {
    return false
  }
}
