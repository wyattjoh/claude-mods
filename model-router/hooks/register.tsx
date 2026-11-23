import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, PluginOptions, Register } from 'claude-code'
import type { Config, ConfigState, Phase, Route, Toggle } from '../types'

const phaseAtom = atom({ plugin: 'model-router', key: 'phase' } as const, 'armed')
const routeAtom = atom({ plugin: 'model-router', key: 'route' } as const, null)
const ON: Toggle = { isOn: true, reason: null }
const toggleAtom = atom({ plugin: 'model-router', key: 'toggle' } as const, ON)
const configAtom = atom({ plugin: 'model-router', key: 'config' } as const, null)

/** Decision models read a bounded window of the state; the head carries the request. */
const MAX_STATE_CHARS = 1500

const USAGE = 'session [on|off] | global [on|off] | reload | status'

/** How often the config file is checked for changes. */
const WATCH_MS = 2000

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
 * What a new config file starts as, and what fills a field the file leaves out.
 */
export const DEFAULT_CONFIG: Config = {
  endpoint: '',
  question: 'Which Claude model should handle this coding-assistant request? Pick the smallest model that will do it well.',
  models: {
    haiku: 'quick lookups, simple questions, small one-line edits',
    sonnet: 'everyday coding such as features, moderate multi-file changes, debugging and tests',
    opus: 'hard problems such as architecture, deep debugging, large refactors, research and planning',
  },
}

/**
 * Reads a config file's text over the defaults. `models` maps each alias to
 * when to pick it and replaces the default models whole; an empty
 * description drops the alias. Text that isn't a JSON object is an error,
 * never a silent default.
 */
export function parseConfig(text: string): { config: Config; error: string | null } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { config: DEFAULT_CONFIG, error: `not valid JSON: ${String(error).slice(0, 120)}` }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { config: DEFAULT_CONFIG, error: 'not a JSON object' }
  const r = raw as Record<string, unknown>
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  // An entry may also be `{ "when": "…" }`, the shape an earlier version wrote.
  const describe = (entry: unknown) => (typeof entry === 'string' ? entry : isObject(entry) && typeof entry.when === 'string' ? entry.when : '').trim()
  const models = isObject(r.models)
    ? Object.fromEntries(
        Object.entries(r.models)
          .map(([alias, entry]) => [alias.trim(), describe(entry)] as const)
          .filter(([alias, when]) => alias !== '' && when !== ''),
      )
    : DEFAULT_CONFIG.models
  return {
    config: {
      endpoint: typeof r.endpoint === 'string' ? r.endpoint.trim() : DEFAULT_CONFIG.endpoint,
      question: typeof r.question === 'string' && r.question.trim() !== '' ? r.question : DEFAULT_CONFIG.question,
      models,
    },
    error: null,
  }
}

/**
 * A first config file, keeping the endpoint, choices and question an earlier
 * version kept in /config.
 */
export function seedConfig(options: PluginOptions): Config {
  const choices = parseChoices(options.choices)
  return parseConfig(JSON.stringify({
    endpoint: options.endpoint,
    question: options.instructions,
    models: Object.keys(choices).length > 0 ? choices : DEFAULT_CONFIG.models,
  })).config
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

/**
 * The footer label, in the Pi router's `[Auto] model — reason` shape.
 */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
type Level = (typeof LEVELS)[number]

/**
 * The /config field holding an alias's effort: `opus` → `effortOpus`.
 */
export function effortKey(alias: string): string {
  return `effort${alias.charAt(0).toUpperCase()}${alias.slice(1).toLowerCase()}`
}

/**
 * The effort set for a routed alias, from its /config row, or undefined
 * (`keep`, unknown, no row) to leave the session's effort as it is.
 */
export function effortFor(options: PluginOptions, alias: string): Level | undefined {
  const value = options[effortKey(alias)]
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value) ? (value as Level) : undefined
}

export function modeLabel(isConfigured: boolean, toggle: Toggle, phase: Phase, route: Route | null): string {
  if (!isConfigured) return '[Auto] off'
  if (!toggle.isOn) return toggle.reason ? `[Auto] off — ${toggle.reason}` : '[Auto] off'
  if (phase === 'armed') return '[Auto] armed'
  if (phase === 'routing') return '[Auto] routing…'
  if (phase === 'skipped') return '[Auto] skipped'
  if (route?.pick) return `[Auto] ${route.pick}${route.effort ? ` · ${route.effort}` : ''} · ${route.reason}`
  return `[Auto] kept — ${route?.reason ?? 'no decision'}`
}

/**
 * The transcript line for a decision, like the Pi router's entry:
 * `[Auto] model — reason · latency`.
 */
export function decisionLine(route: Route, model: string): string {
  const latency = route.latencyMs === undefined ? '' : ` · ${Math.round(route.latencyMs)} ms`
  const effort = route.effort ? ` · ${route.effort}` : ''
  const head = route.pick ? `[Auto] ${model}${effort}` : `[Auto] kept ${model}`
  return `${head} — ${route.reason}${latency}${route.pick ? ' · defaults unchanged' : ''}`
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({
      name: 'model-router',
      description: 'Model router: show its state, turn routing on or off for this session or globally, or reload its config file',
      argumentHint: USAGE,
      // Runs at once, even while a turn streams, instead of queueing behind it.
      immediate: true,
    })
    await loadConfig($, options)
    await watchConfig($, options)
    if ((await read($, phaseAtom)) === 'armed' && (await hasConversation($))) await update($, phaseAtom, () => 'skipped')
    return result
  })

  // A /clear starts a fresh conversation: route its first prompt again. A
  // /resume continues an old one, so leave it alone.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, phaseAtom, () => 'armed')
      await update($, routeAtom, () => null)
    }
    if (e.reason === 'resume') await update($, phaseAtom, () => 'skipped')
    return next(e)
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = await currentLabel($, options)
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, label] } })
  })

  // The answer is printed as a transcript line and the command returns no
  // text: a local command with no text and no context records nothing for
  // the model, not even the line typed, so the model never reads it.
  on('command.run', { command: 'model-router' }, async ($, e) => {
    $.ui.log(await answer($, options, e.args))
    return {}
  })


  // Choosing a model yourself turns routing off for the session. The router's
  // own /model runs skip this hook, and its switches are source 'command'.
  on('command.run', { command: 'model' }, async ($, e, next) => {
    const result = await next(e)
    if (e.origin.kind === 'composer' && e.args.trim() !== '') await turnOff($, 'manual /model')
    return result
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    const result = await next(e)
    if (e.source === 'picker') await turnOff($, 'model picker')
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    // Slash commands (a /clear included) leave the router armed; only a typed
    // prompt is routed. The phase, not `$.session.turns()`, says whether the
    // conversation has started: turns() counts slash-command rows too.
    if (e.origin.kind !== 'composer' || e.command || e.isMeta) return next(e)
    if (!effectiveToggle(options, await read($, toggleAtom)).isOn) return next(e)
    if ((await read($, phaseAtom)) !== 'armed') return next(e)
    const state = await read($, configAtom)
    if (!state || state.error || !isConfigured(state.config)) return next(e)
    if (e.attachments?.length) {
      await update($, phaseAtom, () => 'skipped')
      return next(e)
    }
    await update($, phaseAtom, () => 'routing')
    // /model can't run inside a hook the turn waits on, so hold the prompt,
    // switch once the session is idle, then send the prompt as typed.
    const text = e.text
    $.clock.after(0, () => routeThenSubmit($, options, state.config, text))
    return { drop: 'model-router: picking a model for this session…' }
  })
}

/**
 * Whether the model has answered in this conversation: true for a resumed
 * session, false for a fresh one even after slash commands (which
 * `$.session.turns()` counts) or a plugin reload.
 */
async function hasConversation($: Engine): Promise<boolean> {
  const messages = await $.session.messages({ last: 50 })
  return !('deny' in messages) && messages.some(message => message.role === 'assistant')
}

/**
 * `$XDG_CONFIG_HOME/claude-mods/model-router.json`, under `~/.config` by default.
 */
async function configPath($: Engine): Promise<string> {
  const xdg = await $.env.get('XDG_CONFIG_HOME')
  const base = typeof xdg === 'string' && xdg !== '' ? xdg : `${await $.env.get('HOME')}/.config`
  return `${base}/claude-mods/model-router.json`
}

/**
 * Reads the config file into the session's state. A missing file is written
 * from the defaults (keeping what an earlier version kept in /config); a
 * broken one is reported and left alone.
 */
async function loadConfig($: Engine, options: PluginOptions): Promise<ConfigState> {
  const path = await configPath($)
  const text = await readText($, path)
  if (text === null || text.trim() === '') {
    const config = seedConfig({ ...(await legacyOptions($)), ...options })
    await $.fs.write(path, `${JSON.stringify(config, null, 2)}\n`)
    const state = { config, error: null, path }
    await update($, configAtom, () => state)
    return state
  }
  const state = { ...parseConfig(text), path }
  await update($, configAtom, () => state)
  return state
}

/**
 * The plugin's old /config rows, read from the user settings file, to seed a
 * first config file.
 */
async function legacyOptions($: Engine): Promise<PluginOptions> {
  const text = await readText($, `${await $.env.get('HOME')}/.claude/settings.json`)
  try {
    const options = (JSON.parse(text ?? '{}') as { pluginConfigs?: Record<string, { options?: PluginOptions }> })
      .pluginConfigs?.['model-router@claude-mods']?.options
    return options ?? {}
  } catch {
    return {}
  }
}

let watcher: { cancel(): void } | undefined
let seen: string | undefined

/**
 * Re-reads the config file when it changes: no file watch reaches a mod, so
 * its size and modification time are checked every WATCH_MS.
 */
async function watchConfig($: Engine, options: PluginOptions) {
  watcher?.cancel()
  seen = await fileVersion($, await configPath($))
  watcher = $.clock.every(WATCH_MS, () => {
    void reloadIfChanged($, options).catch(() => {})
  })
}

async function reloadIfChanged($: Engine, options: PluginOptions) {
  const path = await configPath($)
  const version = await fileVersion($, path)
  // A missing file is mid-save (editors replace it) or deleted: wait, never re-seed.
  if (version === undefined || version === seen) return
  seen = version
  const state = await loadConfig($, options)
  $.ui.log(state.error ? `config error in ${path}: ${state.error}` : `reloaded ${path}`)
}

async function fileVersion($: Engine, path: string): Promise<string | undefined> {
  try {
    const stat = await $.fs.stat(path)
    return stat.kind === 'file' ? `${stat.mtimeMs}:${stat.size}` : undefined
  } catch {
    return undefined
  }
}

async function answer($: Engine, options: PluginOptions, args: string): Promise<string> {
  const [scope = 'status', value, ...rest] = args.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const isValue = value === undefined || value === 'on' || value === 'off'
  const isScoped = scope === 'session' || scope === 'global'
  if (rest.length > 0 || !isValue || (!isScoped && value !== undefined) || (!isScoped && scope !== 'status' && scope !== 'reload')) {
    return `usage: /model-router ${USAGE}`
  }
  if (scope === 'session' && value !== undefined) {
    await update($, toggleAtom, () => (value === 'on' ? { isOn: true, reason: null, isExplicit: true } : { isOn: false, reason: 'turned off', isExplicit: true }))
  }
  if (scope === 'global' && value !== undefined) {
    const written = await $.config.set({ key: 'model-router.enabled', value: value === 'on' })
    if ('deny' in written && typeof written.deny === 'string') return `couldn't save: ${written.deny}`
    // The session follows the new setting, so the change shows at once.
    await update($, toggleAtom, () => ON)
    return `routing ${value} for new sessions and this one`
  }
  if (scope === 'reload') {
    const state = await loadConfig($, options)
    if (state.error) return `config error in ${state.path}: ${state.error}`
    const offered = Object.keys(state.config.models).join(', ') || 'none'
    return `reloaded ${state.path} · endpoint ${state.config.endpoint || '(none: routing off)'} · offers ${offered}`
  }
  const model = await $.session.model()
  const route = await read($, routeAtom)
  const decision = route ? ` · ${decisionLine(route, model)}` : ''
  const label = await currentLabel($, options)
  // The label already says "global off" when that is why routing is off.
  const global = label.endsWith('global off') ? '' : ` · global ${isEnabled(options) ? 'on' : 'off'}`
  return `${label}${global} · session model ${model}${decision}`
}

async function currentLabel($: Engine, options: PluginOptions): Promise<string> {
  const state = await read($, configAtom)
  if (state?.error) return '[Auto] off — config error'
  const toggle = effectiveToggle(options, await read($, toggleAtom))
  return modeLabel(isConfigured(state?.config ?? DEFAULT_CONFIG), toggle, await read($, phaseAtom), await read($, routeAtom))
}

function isEnabled(options: PluginOptions): boolean {
  return options.enabled !== false
}

/**
 * Whether routing is on now: a choice made this session (`session on|off`,
 * a model chosen by hand) wins; otherwise the global /config row decides.
 */
export function effectiveToggle(options: PluginOptions, toggle: Toggle): Toggle {
  if (toggle.isExplicit) return toggle
  return isEnabled(options) ? ON : { isOn: false, reason: 'global off' }
}

async function turnOff($: Engine, reason: string) {
  await update($, toggleAtom, () => ({ isOn: false, reason, isExplicit: true }))
}

function isConfigured(config: Config): boolean {
  return config.endpoint !== '' && Object.keys(config.models).length > 0
}

function numberOption(options: PluginOptions, key: 'minProbability' | 'timeoutMs', fallback: number): number {
  const value = Number(options[key])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

async function routeThenSubmit($: Engine, options: PluginOptions, config: Config, text: string) {
  const startedAt = await $.clock.now()
  try {
    const decided = await decide($, options, config, text)
    const effort = decided.pick === null ? undefined : effortFor(options, decided.pick)
    const route = { ...decided, ...(effort ? { effort } : {}), latencyMs: (await $.clock.now()) - startedAt }
    if (route.pick !== null) {
      const model = isSameModel(route.pick, await $.session.model()) ? undefined : route.pick
      await switchForSession($, model, effort)
    }
    await update($, routeAtom, () => route)
    $.ui.log(decisionLine(route, await $.session.model()))
  } catch (error) {
    await update($, routeAtom, () => ({ pick: null, reason: `error: ${String(error).slice(0, 120)}` }))
  } finally {
    await update($, phaseAtom, () => 'done')
    await clearHeldDraft($, text)
    await $.prompt.submit({ text, asUser: true })
  }
}

/**
 * A dropped prompt goes back into the input box; empty it before the resend,
 * unless the person has started typing something else there.
 */
async function clearHeldDraft($: Engine, text: string) {
  try {
    if ((await $.prompt.read()).text.trim() === text.trim()) await $.prompt.fill({ text: '' })
  } catch {
    // No box to clear (headless or under a dialog).
  }
}

async function decide($: Engine, options: PluginOptions, config: Config, text: string): Promise<Route> {
  const choices = config.models
  const request = $.http
    .fetch(config.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(decisionRequest(text, choices, config.question)),
    })
    .then(response => response.ok
      ? readPick(JSON.parse(response.text), choices, numberOption(options, 'minProbability', 0.4))
      : { pick: null, reason: `endpoint answered ${response.status}` })
  const timeoutMs = numberOption(options, 'timeoutMs', 2500)
  const timeout = $.clock.sleep(timeoutMs).then((): Route => ({ pick: null, reason: `timed out after ${timeoutMs}ms` }))
  return Promise.race([request, timeout])
}

/**
 * Switches the live model with /model and the effort with /effort, which both
 * also save what they set as defaults, then writes the user settings file
 * back as it was so the defaults stay. Writes nothing back when anything
 * besides `model` and `effortLevel` changed meanwhile.
 */
async function switchForSession($: Engine, model: string | undefined, effort: Level | undefined) {
  if (model === undefined && effort === undefined) return
  const path = `${await $.env.get('HOME')}/.claude/settings.json`
  const original = await readText($, path)
  if (model !== undefined) await $.command.run({ command: 'model', args: model })
  if (effort !== undefined) await $.command.run({ command: 'effort', args: effort })
  if (original === null) return
  const after = await readText($, path)
  if (after === null || after === original) return
  if (!onlySessionKeysDiffer(original, after)) {
    $.ui.log('settings.json changed beyond the model and effort while switching; left it as is')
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
 * True when two settings files parse and differ in nothing but the keys
 * /model and /effort write: `model` and `effortLevel`.
 */
export function onlySessionKeysDiffer(before: string, after: string): boolean {
  try {
    const { model: _m1, effortLevel: _e1, ...restBefore } = JSON.parse(before) as Record<string, unknown>
    const { model: _m2, effortLevel: _e2, ...restAfter } = JSON.parse(after) as Record<string, unknown>
    return JSON.stringify(restBefore) === JSON.stringify(restAfter)
  } catch {
    return false
  }
}
