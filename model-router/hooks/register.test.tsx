import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { DEFAULT_CONFIG, decisionLine, decisionRequest, effortFor, isSameModel, modeLabel, onlySessionKeysDiffer, parseChoices, parseConfig, readPick, seedConfig } from './register'
import type { Config } from '../types'

const CONFIG: Config = {
  endpoint: 'https://decider.example/v1/systemone',
  question: 'Which model?',
  models: { haiku: 'quick questions', sonnet: 'everyday coding', opus: 'hard problems' },
}

/** The /config rows, at the manifest's defaults. */
const OPTIONS = { effortHaiku: 'high', effortSonnet: 'high', effortOpus: 'medium', effortFable: 'high', minProbability: 0.4, timeoutMs: 2500 }

const CONFIG_PATH = '/home/u/.config/claude-mods/model-router.json'

const ON = { isOn: true, reason: null }

const SETTINGS = JSON.stringify({ model: 'opus', effortLevel: 'high' }, null, 2)

describe('helpers', () => {
  test('parses choices, skipping malformed entries', () => {
    expect(parseChoices('haiku: quick; bad entry; : empty; opus: hard: really')).toEqual({ haiku: 'quick', opus: 'hard: really' })
    expect(parseChoices(undefined)).toEqual({})
  })

  test('parseChoices trims whitespace and splits on the first colon only', () => {
    expect(parseChoices('  haiku :  quick  ;opus:hard : really  ')).toEqual({ haiku: 'quick', opus: 'hard : really' })
  })

  test('parseChoices skips entries with an empty description', () => {
    expect(parseChoices('haiku:; sonnet: everyday')).toEqual({ sonnet: 'everyday' })
  })

  test('parseChoices returns an empty object for empty and non-string input', () => {
    for (const raw of ['', ' ; ;', null, 42, ['a: b'], {}]) expect(parseChoices(raw)).toEqual({})
  })

  test('parseChoices keeps the last description for a repeated alias', () => {
    expect(parseChoices('opus: first; opus: second')).toEqual({ opus: 'second' })
  })

  test('builds a System One choice question over the head of the prompt', () => {
    const body = decisionRequest('x'.repeat(5000), { haiku: 'quick' }, 'Which?')
    expect(body.state.request.length).toBe(1500)
    expect(body.questions.model).toEqual({ type: 'choice', instructions: 'Which?', criteria: { haiku: 'quick' } })
  })

  test('takes a pick only at or above the threshold and among the choices', () => {
    const choices = { haiku: 'a', opus: 'b' }
    const answer = (choice: string, p: number) => ({ answers: { model: { choice, probabilities: { [choice]: p } } } })
    expect(readPick(answer('opus', 0.6), choices, 0.4).pick).toBe('opus')
    expect(readPick(answer('opus', 0.3), choices, 0.4).pick).toBeNull()
    expect(readPick(answer('gpt', 0.9), choices, 0.4).pick).toBeNull()
    expect(readPick({ error: { code: 'x' } }, choices, 0.4).pick).toBeNull()
  })

  test('matches aliases against full model ids', () => {
    expect(isSameModel('opus', 'claude-opus-5-5')).toBe(true)
    expect(isSameModel('sonnet', 'claude-opus-5-5')).toBe(false)
    expect(isSameModel('claude-opus-5-5', 'claude-opus-5-5')).toBe(true)
  })

  test('labels each phase in the [Auto] shape', () => {
    expect(modeLabel(true, { isOn: false, reason: 'manual /model' }, 'armed', null)).toBe('[Auto] off — manual /model')
    expect(modeLabel(false, ON, 'armed', null)).toBe('[Auto] off')
    expect(modeLabel(true, ON, 'armed', null)).toBe('[Auto] armed')
    expect(modeLabel(true, ON, 'routing', null)).toBe('[Auto] routing…')
    expect(modeLabel(true, ON, 'skipped', null)).toBe('[Auto] skipped')
    expect(modeLabel(true, ON, 'done', { pick: 'sonnet', reason: 'p=0.71' })).toBe('[Auto] sonnet · p=0.71')
    expect(modeLabel(true, ON, 'done', { pick: null, reason: 'timed out after 2500ms' })).toBe('[Auto] kept — timed out after 2500ms')
    expect(decisionLine({ pick: 'sonnet', reason: 'p=0.71', latencyMs: 142.4 }, 'claude-sonnet-5-5')).toBe(
      '[Auto] claude-sonnet-5-5 — p=0.71 · 142 ms · defaults unchanged',
    )
  })

  test('reads the effort for an alias, with keep and unknown values leaving it alone', () => {
    const options = { effortOpus: 'medium', effortHaiku: 'keep', effortSonnet: 'turbo' }
    expect(effortFor(options, 'opus')).toBe('medium')
    expect(effortFor(options, 'haiku')).toBeUndefined()
    expect(effortFor(options, 'sonnet')).toBeUndefined()
    expect(effortFor(options, 'custom')).toBeUndefined()
    expect(modeLabel(true, ON, 'done', { pick: 'opus', effort: 'medium', reason: 'p=0.60' })).toBe('[Auto] opus · medium · p=0.60')
  })

  test('the config file fills missing fields from the defaults and drops models without a description', () => {
    const { config, error } = parseConfig(JSON.stringify({ endpoint: ' https://x/v1/systemone ', models: { opus: 'hard', fable: '', sonnet: { when: 'old shape' } } }))
    expect(error).toBeNull()
    expect(config.endpoint).toBe('https://x/v1/systemone')
    expect(config.question).toBe(DEFAULT_CONFIG.question)
    expect(config.models).toEqual({ opus: 'hard', sonnet: 'old shape' })
  })

  test('a config file that does not parse is an error', () => {
    expect(parseConfig('{ nope').error).toMatch(/not valid JSON/)
    expect(parseConfig('[1]').error).toBe('not a JSON object')
  })

  test('a first config file keeps the endpoint, choices and question from older /config rows', () => {
    const config = seedConfig({ endpoint: 'https://x', choices: 'haiku: quick; opus: hard', instructions: 'Which?' })
    expect(config).toEqual({ endpoint: 'https://x', question: 'Which?', models: { haiku: 'quick', opus: 'hard' } })
    expect(seedConfig({})).toEqual(DEFAULT_CONFIG)
  })

  test('restores only when nothing but the model changed', () => {
    expect(onlySessionKeysDiffer(SETTINGS, JSON.stringify({ model: 'sonnet', effortLevel: 'high' }))).toBe(true)
    expect(onlySessionKeysDiffer(SETTINGS, JSON.stringify({ model: 'sonnet', effortLevel: 'low' }))).toBe(true)
    expect(onlySessionKeysDiffer(SETTINGS, JSON.stringify({ model: 'sonnet', effortLevel: 'high', theme: 'x' }))).toBe(false)
    expect(onlySessionKeysDiffer(SETTINGS, 'not json')).toBe(false)
  })
})

/**
 * The engine beneath the router: a settings file /model rewrites, a decision
 * endpoint answering `pick`, and the prompts and commands the router sends.
 */
function world(on: On, pick: { choice: string; p: number } | 'hang', config: Config | string = CONFIG) {
  const clock = mock.clock(on, { now: 0 })
  mock.env(on, { HOME: '/home/u' })
  const files: Record<string, string> = {
    '/home/u/.claude/settings.json': SETTINGS,
    [CONFIG_PATH]: typeof config === 'string' ? config : JSON.stringify(config),
  }
  const versions: Record<string, number> = {}
  const sent = { prompts: [] as string[], commands: [] as string[], writes: [] as string[] }
  let model = 'claude-opus-5-5'
  let turns = 0
  let answered = false
  on('session.start', (_, e) => ({ cwd: e.cwd }) as never)
  on('command.register', () => ({ value: { command: 'model-router' } }) as never)
  on('session.end', (_, e) => ({ sessionId: (e as { sessionId: string }).sessionId }) as never)
  on('session.model', () => ({ value: model }))
  on('session.turns', () => ({ value: turns }))
  on('session.messages', () => ({ value: answered ? [{ role: 'user', text: 'x', toolUses: [] }, { role: 'assistant', text: 'y', toolUses: [] }] : [] }) as never)
  on('fs.read', (_, e) => ({ value: files[e.path] ?? '' }) as never)
  on('fs.stat', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: versions[e.path] ?? 0, isLink: false } } as never
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    versions[e.path] = (versions[e.path] ?? 0) + 1
    sent.writes.push(e.path)
    return { value: undefined } as never
  })
  on('http.fetch', () => {
    if (pick === 'hang') return new Promise(() => {}) as never
    const body = { answers: { model: { choice: pick.choice, probabilities: { [pick.choice]: pick.p } } } }
    return { value: { status: 200, ok: true, text: JSON.stringify(body), headers: {} } } as never
  })
  on('command.run', (_, e) => {
    sent.commands.push(`/${e.command} ${e.args}`)
    if (e.command === 'effort') {
      const current = JSON.parse(files['/home/u/.claude/settings.json'] ?? '{}')
      files['/home/u/.claude/settings.json'] = JSON.stringify({ ...current, effortLevel: e.args ?? '' }, null, 2)
    }
    if (e.command === 'model') {
      model = `claude-${e.args ?? ''}-5-5`
      const current = JSON.parse(files['/home/u/.claude/settings.json'] ?? '{}')
      files['/home/u/.claude/settings.json'] = JSON.stringify({ ...current, model: e.args ?? '' }, null, 2)
    }
    return {}
  })
  let draft = ''
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }) as never)
  on('prompt.fill', (_, e) => {
    draft = (e as { text: string }).text
    return { isFilled: true } as never
  })
  on('prompt.submit', (_, e) => {
    sent.prompts.push(e.text)
    return { text: e.text }
  })
  /** Saves the file as an editor would: new text, a new modification time. */
  const save = (path: string, text: string) => {
    files[path] = text
    versions[path] = (versions[path] ?? 0) + 1
  }
  return { save, clock, files, sent, model: () => model, draft: () => draft, setDraft: (t: string) => { draft = t }, setTurns: (n: number) => { turns = n }, setAnswered: (b: boolean) => { answered = b } }
}

/** Starts the session, which reads the config file. */
const start = ($: { session: { start: (e: never) => Promise<unknown> } }) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)

const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } }) as never

test('the first prompt switches the session model, keeps the saved default and is sent as typed', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)

  w.setDraft('add a test for parseDate')
  const held = await $.prompt.submit(typed('add a test for parseDate'))
  expect(held).toEqual({ drop: 'model-router: picking a model for this session…' })
  await w.clock.advance(1)

  expect(w.sent.commands).toEqual(['/model sonnet', '/effort high'])
  expect(w.model()).toBe('claude-sonnet-5-5')
  expect(w.files['/home/u/.claude/settings.json']).toBe(SETTINGS)
  expect(w.sent.prompts).toEqual(['add a test for parseDate'])
  expect(w.draft()).toBe('')
})

test('a new draft typed while routing is kept', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)

  await $.prompt.submit(typed('first'))
  w.setDraft('something else')
  await w.clock.advance(1)

  expect(w.draft()).toBe('something else')
})

test('a timeout keeps the current model and still sends the prompt', { options: OPTIONS }, async ($, on) => {
  const w = world(on, 'hang')
  await start($)

  await $.prompt.submit(typed('hello'))
  await w.clock.advance(3000)

  expect(w.sent.commands).toEqual([])
  expect(w.sent.prompts).toEqual(['hello'])
})

test('a pick of the model already running only sets its effort, keeping the saved default', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'opus', p: 0.9 })
  await start($)

  await $.prompt.submit(typed('plan a migration'))
  await w.clock.advance(1)

  expect(w.sent.commands).toEqual(['/effort medium'])
  expect(w.files['/home/u/.claude/settings.json']).toBe(SETTINGS)
  expect(w.sent.prompts).toEqual(['plan a migration'])
})

test('with effort set to keep, a pick of the running model changes nothing', { options: { ...OPTIONS, effortOpus: 'keep' } }, async ($, on) => {
  const w = world(on, { choice: 'opus', p: 0.9 })
  await start($)

  await $.prompt.submit(typed('plan a migration'))
  await w.clock.advance(1)

  expect(w.sent.commands).toEqual([])
  expect(w.sent.writes).toEqual([])
})

test('only the first prompt is routed', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)

  await $.prompt.submit(typed('first'))
  await w.clock.advance(1)
  const second = await $.prompt.submit(typed('second'))

  expect(second).toEqual({ text: 'second' })
  expect(w.sent.commands).toEqual(['/model sonnet', '/effort high'])
})

test('the footer shows armed, then the decision, beside other labels', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  const mode = { plugin: 'model-router', component: 'SessionMode', surface: 'terminal', props: { modes: ['⏱ 4:12'] } } as never
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{(e.props as { modes: string[] }).modes.join(' · ')}</Text>
  })
  await start($)

  const before = await $.ui.mount(mode)
  expect((await before.find({ type: 'Text' }))?.text).toBe('⏱ 4:12 · [Auto] armed')
  await before.unmount()

  await $.prompt.submit(typed('add a test'))
  await w.clock.advance(1)

  const after = await $.ui.mount(mode)
  expect((await after.find({ type: 'Text' }))?.text).toBe('⏱ 4:12 · [Auto] sonnet · high · p=0.70')
  await after.unmount()
})

test('after /clear the first typed prompt is routed, even though turns() counts the /clear row', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })

  await start($)
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  w.setTurns(1)

  expect(await $.prompt.submit(typed('ping'))).toEqual({ drop: 'model-router: picking a model for this session…' })
  await w.clock.advance(1)
  expect(w.sent.commands).toEqual(['/model sonnet', '/effort high'])
})

test('a plugin reload after slash commands keeps the router armed', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  w.setTurns(3)

  await start($)

  expect(await $.prompt.submit(typed('hi'))).toEqual({ drop: 'model-router: picking a model for this session…' })
})

test('a resumed session is skipped', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  w.setTurns(4)
  w.setAnswered(true)

  await start($)

  expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
  expect(w.sent.commands).toEqual([])
})

test('typing /model yourself turns routing off; /model-router session on turns it back on', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)
  const person = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const

  await $.command.run({ command: 'model', args: 'opus', ...person } as never)
  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })

  await $.command.run({ command: 'model-router', args: 'session on', ...person } as never)
  expect(await $.prompt.submit(typed('hello'))).toEqual({ drop: 'model-router: picking a model for this session…' })
  await w.clock.advance(1)
  expect(w.sent.commands).toContain('/model sonnet')
})

test('choosing in the model picker turns routing off', { options: OPTIONS }, async ($, on) => {
  world(on, { choice: 'sonnet', p: 0.7 })
  on('classic.PostModelSwitch', () => ({}) as never)
  await start($)

  await $.classic.PostModelSwitch({ source: 'picker', from_model: 'claude-opus-5-5', to_model: 'claude-haiku-5-5', requested_model: 'haiku', context_tokens: 0 } as never)

  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })
})

test('with no config file, one is written from the old /config rows', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 }, '')
  w.files['/home/u/.claude/settings.json'] = JSON.stringify({
    model: 'opus',
    pluginConfigs: { 'model-router@claude-mods': { options: { endpoint: 'https://old/v1/systemone', choices: 'opus: hard' } } },
  })

  await start($)

  const saved = JSON.parse(w.files[CONFIG_PATH] ?? '{}') as Config
  expect(saved.endpoint).toBe('https://old/v1/systemone')
  expect(saved.models).toEqual({ opus: 'hard' })
})

test('a broken config file turns routing off without overwriting it', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 }, '{ "endpoint": ')
  await start($)

  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })
  expect(w.files[CONFIG_PATH]).toBe('{ "endpoint": ')
  expect(w.sent.commands).toEqual([])
})

test('/model-router reload picks up an edit to the config file', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 }, { ...CONFIG, endpoint: '' })
  await start($)
  const person = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const

  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })
  w.files[CONFIG_PATH] = JSON.stringify(CONFIG)
  const reloaded = await $.command.run({ command: 'model-router', args: 'reload', ...person } as never)
  expect((reloaded as { text: string }).text).toBe(`reloaded ${CONFIG_PATH} · endpoint ${CONFIG.endpoint} · offers haiku, sonnet, opus`)
})

test('global off keeps routing off; session on overrides it for this session', { options: { ...OPTIONS, enabled: false } }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)
  const person = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const

  const status = await $.command.run({ command: 'model-router', args: '', ...person } as never)
  expect((status as { text: string }).text).toBe('[Auto] off — global off · session model claude-opus-5-5')
  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })

  await $.command.run({ command: 'model-router', args: 'session on', ...person } as never)
  expect(await $.prompt.submit(typed('hello'))).toEqual({ drop: 'model-router: picking a model for this session…' })
  await w.clock.advance(1)
  expect(w.sent.commands).toContain('/model sonnet')
})

test('global off saves the /config row and turns this session off too', { options: OPTIONS }, async ($, on) => {
  world(on, { choice: 'sonnet', p: 0.7 })
  const written: [string, unknown][] = []
  on('config.set', (_, e) => {
    written.push([e.key, e.value])
    return { value: e.value }
  })
  await start($)
  const person = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const

  await $.command.run({ command: 'model-router', args: 'session off', ...person } as never)
  const result = await $.command.run({ command: 'model-router', args: 'global on', ...person } as never)

  expect(written).toEqual([['model-router.enabled', true]])
  expect((result as { text: string }).text).toBe('routing on for new sessions and this one')
  expect(await $.prompt.submit(typed('hi'))).toEqual({ drop: 'model-router: picking a model for this session…' })
})

test('unknown arguments print the usage', { options: OPTIONS }, async ($, on) => {
  world(on, { choice: 'sonnet', p: 0.7 })
  await start($)
  const person = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const
  for (const args of ['on', 'session maybe', 'global on now', 'reload on']) {
    const result = await $.command.run({ command: 'model-router', args, ...person } as never)
    expect((result as { text: string }).text).toBe('usage: /model-router session [on|off] | global [on|off] | reload | status')
  }
})

test('a saved edit to the config file is picked up without a reload', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 }, { ...CONFIG, endpoint: '' })
  const logged: string[] = []
  on('ui.log', (_, e) => {
    logged.push(e.text)
    return { value: undefined } as never
  })
  await start($)
  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })

  w.save(CONFIG_PATH, JSON.stringify(CONFIG))
  await w.clock.advance(2000)

  expect(logged).toContain(`reloaded ${CONFIG_PATH}`)
  expect(await $.prompt.submit(typed('hello'))).toEqual({ drop: 'model-router: picking a model for this session…' })
})

test('a file missing mid-save is waited out, not re-created', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 })
  await start($)
  delete w.files[CONFIG_PATH]
  await w.clock.advance(2000)
  expect(w.files[CONFIG_PATH]).toBeUndefined()
})

test('with no endpoint the prompt passes untouched', { options: OPTIONS }, async ($, on) => {
  const w = world(on, { choice: 'sonnet', p: 0.7 }, { ...CONFIG, endpoint: '' })
  await start($)

  expect(await $.prompt.submit(typed('hi'))).toEqual({ text: 'hi' })
  expect(w.sent.commands).toEqual([])
})
