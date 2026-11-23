import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, PluginOptions, Register } from 'claude-code'
import type { Config, ConfigState, Phase, Route, Toggle } from '../types'

const phaseAtom = atom({ plugin: 'model-router', key: 'phase' } as const, 'armed')
const focusAtom = atom({ plugin: 'model-router', key: 'focus' } as const, null)
const routeAtom = atom({ plugin: 'model-router', key: 'route' } as const, null)
const ON: Toggle = { isOn: true, reason: null }
const toggleAtom = atom({ plugin: 'model-router', key: 'toggle' } as const, ON)
const configAtom = atom({ plugin: 'model-router', key: 'config' } as const, null)

const NAME = 'model-router'
const SETTINGS = 'model-router-settings'
const EFFORT_CYCLE = ['keep', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const PROBABILITY_CYCLE = [0.3, 0.4, 0.5, 0.6, 0.7] as const
const TIMEOUT_CYCLE = [1000, 2500, 5000] as const

/** Decision models read a bounded window of the state; the head carries the request. */
const MAX_STATE_CHARS = 1500

export type Choices = Record<string, string>

/**
 * What the router uses when the config file leaves a field out, and what a
 * new config file starts as.
 */
export const DEFAULT_CONFIG: Config = {
  endpoint: '',
  question: 'Which Claude model should handle this coding-assistant request? Pick the smallest model that will do it well.',
  minProbability: 0.4,
  timeoutMs: 2500,
  models: {
    haiku: { when: 'quick lookups, simple questions, small one-line edits', effort: 'high' },
    sonnet: { when: 'everyday coding such as features, moderate multi-file changes, debugging and tests', effort: 'high' },
    opus: { when: 'hard problems such as architecture, deep debugging, large refactors, research and planning', effort: 'medium' },
    fable: { when: '', effort: 'high' },
  },
}

/**
 * Reads a config file's text over the defaults: fields of the wrong type
 * fall back to the default, and `models` replaces the default models whole.
 * Text that isn't a JSON object is an error, never a silent default.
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
  const number = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback)
  const models = r.models !== null && typeof r.models === 'object' && !Array.isArray(r.models)
    ? Object.fromEntries(
        Object.entries(r.models as Record<string, unknown>)
          .filter(([alias, entry]) => alias.trim() !== '' && entry !== null && typeof entry === 'object')
          .map(([alias, entry]) => {
            const e = entry as Record<string, unknown>
            return [alias.trim(), { when: typeof e.when === 'string' ? e.when : '', effort: typeof e.effort === 'string' ? e.effort : 'keep' }]
          }),
      )
    : DEFAULT_CONFIG.models
  return {
    config: {
      endpoint: typeof r.endpoint === 'string' ? r.endpoint.trim() : DEFAULT_CONFIG.endpoint,
      question: typeof r.question === 'string' && r.question.trim() !== '' ? r.question : DEFAULT_CONFIG.question,
      minProbability: number(r.minProbability, DEFAULT_CONFIG.minProbability),
      timeoutMs: number(r.timeoutMs, DEFAULT_CONFIG.timeoutMs),
      models,
    },
    error: null,
  }
}

/**
 * A first config file built from the plugin's old /config rows, so moving to
 * the file keeps an endpoint, descriptions and efforts already set.
 */
export function seedConfig(options: PluginOptions): Config {
  const choices = parseChoices(options.choices)
  const aliases = [...new Set([...Object.keys(DEFAULT_CONFIG.models), ...Object.keys(choices)])]
  const models = Object.fromEntries(
    aliases.map(alias => {
      const legacy = options[effortKey(alias)]
      const fallback = DEFAULT_CONFIG.models[alias]
      return [alias, {
        when: choices[alias] ?? (typeof options.choices === 'string' ? '' : fallback?.when ?? ''),
        effort: typeof legacy === 'string' ? legacy : fallback?.effort ?? 'keep',
      }]
    }),
  )
  return parseConfig(JSON.stringify({
    endpoint: options.endpoint,
    question: options.instructions,
    minProbability: options.minProbability,
    timeoutMs: options.timeoutMs,
    models,
  })).config
}

/**
 * The models the endpoint chooses between: those with a `when`.
 */
export function choicesOf(config: Config): Choices {
  return Object.fromEntries(
    Object.entries(config.models)
      .filter(([, entry]) => entry.when.trim() !== '')
      .map(([alias, entry]) => [alias, entry.when.trim()]),
  )
}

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

/**
 * The footer label, in the Pi router's `[Auto] model — reason` shape.
 */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
type Level = (typeof LEVELS)[number]

/**
 * The legacy /config field that held an alias's effort: `opus` → `effortOpus`.
 */
export function effortKey(alias: string): string {
  return `effort${alias.charAt(0).toUpperCase()}${alias.slice(1).toLowerCase()}`
}

/**
 * The effort set for a routed alias, or undefined (`keep`, unknown) to leave
 * the session's effort as it is.
 */
export function effortFor(config: Config, alias: string): Level | undefined {
  const value = config.models[alias]?.effort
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
      description: 'Model router: show its state, or turn routing on or off for this session',
      argumentHint: '[on | off | status] (no argument opens settings)',
    })
    await loadConfig($, options)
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
    const label = await currentLabel($)
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, label] } })
  })

  on('command.run', { command: 'model-router' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === '') {
      await loadConfig($, options)
      await $.ui.open({ id: SETTINGS, title: 'Model router', focus: true, closeOnEscape: true, rows: 24 })
      return {}
    }
    if (arg === 'on') await update($, toggleAtom, () => ON)
    if (arg === 'off') await update($, toggleAtom, () => ({ isOn: false, reason: 'turned off' }))
    if (arg !== 'on' && arg !== 'off' && arg !== 'status') return { text: 'usage: /model-router [on | off | status]' }
    const model = await $.session.model()
    const route = await read($, routeAtom)
    const decision = route ? ` · ${decisionLine(route, model)}` : ''
    return { text: `${await currentLabel($)} · session model ${model}${decision}` }
  })

  on('ui.render', { component: 'Pane', requestId: SETTINGS }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const state = await read($, configAtom)
    const config = state?.config ?? DEFAULT_CONFIG
    const toggle = await read($, toggleAtom)
    const route = await read($, routeAtom)
    const focused = await read($, focusAtom)
    const model = await $.session.model()
    const offered = Object.keys(choicesOf(config))

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{await currentLabel($)}</Text>
          <Text dimColor>{`session model ${model}`}</Text>
          {route ? <Text dimColor>{decisionLine(route, model)}</Text> : null}
        </Box>
        <Box flexDirection="column">
          {settingsRows(config, toggle).map((row, i) => (
            <Button key={row.key} plain autoFocus={i === 0 ? true : undefined} onPress={() => stepSetting($, row.key, 1)}>
              <Text color="suggestion">{row.key === focused ? '❯ ' : '  '}</Text>
              <Text color={row.key === focused ? 'suggestion' : undefined}>{row.label.padEnd(22)}</Text>
              <Text color={row.color}>{row.value}</Text>
            </Button>
          ))}
          <Button key="reload" plain onPress={() => reloadConfig($, options)}>
            <Text color="suggestion">{focused === 'reload' ? '❯ ' : '  '}</Text>
            <Text color={focused === 'reload' ? 'suggestion' : undefined}>Reload config file</Text>
          </Button>
        </Box>
        <Box flexDirection="column">
          {state?.error ? <Text color="error">{`Config error: ${state.error}`}</Text> : null}
          <Text dimColor>{`File      ${state?.path ?? '~/.config/claude-mods/model-router.json'}`}</Text>
          <Text dimColor>{`Endpoint  ${config.endpoint || '(none: routing off)'}`}</Text>
          <Text dimColor>{`Offered   ${offered.join(', ') || '(none)'}`}</Text>
        </Box>
        <Text dimColor>↑/↓ select · Enter changes · Esc closes</Text>
      </Box>
    )
  })

  // The ring's position, so the focused row can draw its ❯.
  on('ui.focus', { requestId: SETTINGS }, async ($, e, next) => {
    const result = await next(e)
    if (!result?.deny) await update($, focusAtom, () => e.element ?? null)
    return result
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
    if (!(await read($, toggleAtom)).isOn) return next(e)
    if ((await read($, phaseAtom)) !== 'armed') return next(e)
    // Re-read the file so an edit made since the session started applies.
    const state = await loadConfig($, options)
    if (state.error || !isConfigured(state.config)) return next(e)
    if (e.attachments?.length) {
      await update($, phaseAtom, () => 'skipped')
      return next(e)
    }
    await update($, phaseAtom, () => 'routing')
    // /model can't run inside a hook the turn waits on, so hold the prompt,
    // switch once the session is idle, then send the prompt as typed.
    const text = e.text
    $.clock.after(0, () => routeThenSubmit($, state.config, text))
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
 * from the old /config rows (or the defaults); a broken one is reported and
 * left alone.
 */
async function loadConfig($: Engine, options: PluginOptions): Promise<ConfigState> {
  const path = await configPath($)
  const text = await readText($, path)
  if (text === null || text.trim() === '') {
    const config = seedConfig({ ...(await legacyOptions($)), ...options })
    return saveConfig($, path, config)
  }
  const state = { ...parseConfig(text), path }
  await update($, configAtom, () => state)
  return state
}

async function reloadConfig($: Engine, options: PluginOptions) {
  const state = await loadConfig($, options)
  $.ui.toast(state.error ? `model-router: config error: ${state.error}` : 'model-router: config reloaded')
}

async function saveConfig($: Engine, path: string, config: Config): Promise<ConfigState> {
  await $.fs.write(path, `${JSON.stringify(config, null, 2)}\n`)
  const state = { config, error: null, path }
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

async function currentLabel($: Engine): Promise<string> {
  const state = await read($, configAtom)
  if (state?.error) return '[Auto] off — config error'
  return modeLabel(isConfigured(state?.config ?? DEFAULT_CONFIG), await read($, toggleAtom), await read($, phaseAtom), await read($, routeAtom))
}

/**
 * The settings list's rows, values as the person reads them and colored by
 * kind: on/off, an effort level, a number.
 */
export function settingsRows(config: Config, toggle: Toggle) {
  const effortColor: Record<string, string> = { keep: 'subtle', low: 'inactive', medium: 'warning', high: 'success', xhigh: 'claude', max: 'error' }
  return [
    { key: 'routing', label: 'Routing', value: toggle.isOn ? 'on' : `off${toggle.reason ? ` (${toggle.reason})` : ''}`, color: toggle.isOn ? 'success' : 'error' },
    ...Object.keys(config.models).map(alias => {
      const effort = effortFor(config, alias) ?? 'keep'
      return { key: `effort:${alias}`, label: `Effort for ${alias}`, value: effort, color: effortColor[effort] ?? 'subtle' }
    }),
    { key: 'minProbability', label: 'Minimum probability', value: String(config.minProbability), color: 'suggestion' },
    { key: 'timeoutMs', label: 'Timeout', value: `${config.timeoutMs} ms`, color: 'suggestion' },
  ]
}

/**
 * The value `step` places away from `current` in `cycle`, wrapping.
 */
export function stepIn<T>(cycle: readonly T[], current: unknown, step: 1 | -1): T {
  const at = cycle.indexOf(current as T)
  const from = at === -1 ? (step === 1 ? -1 : 0) : at
  return cycle[(from + step + cycle.length) % cycle.length] as T
}

/**
 * The config with the setting `key` names stepped, or null for a key that
 * isn't a config setting.
 */
export function steppedConfig(config: Config, key: string, step: 1 | -1): Config | null {
  if (key === 'minProbability') return { ...config, minProbability: stepIn(PROBABILITY_CYCLE, config.minProbability, step) }
  if (key === 'timeoutMs') return { ...config, timeoutMs: stepIn(TIMEOUT_CYCLE, config.timeoutMs, step) }
  if (!key.startsWith('effort:')) return null
  const alias = key.slice('effort:'.length)
  const entry = config.models[alias]
  if (!entry) return null
  return { ...config, models: { ...config.models, [alias]: { ...entry, effort: stepIn(EFFORT_CYCLE, entry.effort, step) } } }
}

async function stepSetting($: Engine, key: string, step: 1 | -1) {
  if (key === 'routing') {
    await update($, toggleAtom, current => (current.isOn ? { isOn: false, reason: 'turned off' } : ON))
    return
  }
  const state = await read($, configAtom)
  if (!state) return
  if (state.error) {
    $.ui.toast('model-router: fix the config file first; it does not parse')
    return
  }
  const next = steppedConfig(state.config, key, step)
  if (next) await saveConfig($, state.path, next)
}

async function turnOff($: Engine, reason: string) {
  await update($, toggleAtom, () => ({ isOn: false, reason }))
}

function isConfigured(config: Config): boolean {
  return config.endpoint !== '' && Object.keys(choicesOf(config)).length > 0
}

async function routeThenSubmit($: Engine, config: Config, text: string) {
  const startedAt = await $.clock.now()
  try {
    const decided = await decide($, config, text)
    const effort = decided.pick === null ? undefined : effortFor(config, decided.pick)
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

async function decide($: Engine, config: Config, text: string): Promise<Route> {
  const choices = choicesOf(config)
  const request = $.http
    .fetch(config.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(decisionRequest(text, choices, config.question)),
    })
    .then(response => response.ok
      ? readPick(JSON.parse(response.text), choices, config.minProbability)
      : { pick: null, reason: `endpoint answered ${response.status}` })
  const timeout = $.clock.sleep(config.timeoutMs).then((): Route => ({ pick: null, reason: `timed out after ${config.timeoutMs}ms` }))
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
    $.ui.log('model-router: settings.json changed beyond the model and effort while switching; left it as is')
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
