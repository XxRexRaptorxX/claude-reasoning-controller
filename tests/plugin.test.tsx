// End-to-end through the engine's own hook chain: what effort the model
// requests actually carry, /reasoning, escalation, settings and the band.

import { expect, mock, test, type Engine, type Plugin } from 'claude-code/testing'
import type { On } from 'claude-code'

type Sent = { index: number; effort: string | number | undefined }

/** The engine beneath the plugin: records what each model request carries. */
function engine(
  on: On,
  sent: Sent[],
  logs: string[],
  configSets: { key: string; value: unknown }[] = [],
) {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__reasoning-controller__${e.name}` } }))
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('config.set', (_, e) => {
    configSets.push({ key: e.key, value: e.value })
    return { value: e.value }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('turn.step', async function* (_, e) {
    sent.push({ index: e.index, effort: e.effort })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  mock.store(on)
}

async function step($: Engine, turnId: string, index: number, model = 'claude-opus-5-5', effort: string | null = 'medium') {
  const stream = $.turn.step({ turnId, index, model, ...(effort ? { effort: effort as 'medium' } : {}), messageCount: 2 + index })
  for await (const _ of stream) {
    // drain
  }
  return stream.result
}

function reasoning($: Engine, args: string) {
  return $.command.run({
    command: 'reasoning',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })
}

async function startSession($: Engine) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

test('AUTO: every request of a hard debugging task is sent at HIGH; a question at LOW', async ($, on) => {
  const sent: Sent[] = []
  const logs: string[] = []
  engine(on, sent, logs)
  await startSession($)

  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  await step($, 't1', 1)
  await step($, 't1', 2)
  expect(sent.map(s => s.effort)).toEqual(['high', 'high', 'high'])
  expect(logs[0]).toContain('Detected task: Complex debugging')
  expect(logs[0]).toContain('Selected reasoning level: HIGH')
  // The notice names traits, never the prompt itself.
  expect(logs[0]).not.toContain('Codebasis')

  sent.length = 0
  await $.turn.start({ text: 'Hallo, wie funktioniert eine Java-Variable?', turnId: 't2' })
  await step($, 't2', 0)
  expect(sent.map(s => s.effort)).toEqual(['low'])
})

test('subagent requests and models without effort are left untouched', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await $.turn.start({ text: 'Führe eine tiefgehende Sicherheitsanalyse einer komplexen Implementierung durch.', turnId: 'a1', agentId: 'sub-1' })
  const stream = $.turn.step({ turnId: 'a1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1, agentId: 'sub-1' })
  for await (const _ of stream) {
    // drain
  }
  await $.turn.start({ text: 'Führe eine tiefgehende Sicherheitsanalyse einer komplexen Implementierung durch.', turnId: 't1' })
  await step($, 't1', 0, 'claude-haiku-4-5', null)
  expect(sent.map(s => s.effort)).toEqual(['medium', undefined])
})

test('/reasoning <level> overrides exactly one task, then AUTO resumes', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)

  const r = await reasoning($, 'max')
  expect(r.text).toContain('MAX')
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't2' })
  await step($, 't2', 0)
  expect(sent.map(s => s.effort)).toEqual(['max', 'low'])
})

test('/reasoning auto discards a pending override', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await reasoning($, 'xhigh')
  await reasoning($, 'auto')
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['low'])
})

test('a follow-up keeps the level of the task it continues', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await $.turn.start({ text: 'Analysiere die Architektur meines gesamten Projekts und plane ein umfangreiches Refactoring.', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.start({ text: 'ja, mach weiter', turnId: 't2' })
  await step($, 't2', 0)
  expect(sent.map(s => s.effort)).toEqual(['xhigh', 'xhigh'])
})

test('escalation on: three failed tool calls raise the rest of the task', async ($, on) => {
  const sent: Sent[] = []
  const logs: string[] = []
  engine(on, sent, logs)
  on('tool.call', () => ({ result: { stdout: '', stderr: 'boom', interrupted: false }, isError: true }) as never)
  await startSession($)
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await step($, 't1', 1)
  expect(sent.map(s => s.effort)).toEqual(['high', 'xhigh'])
  expect(logs.some(l => l.includes('escalation HIGH → XHIGH'))).toBe(true)
})

test('escalation on: Claude can ask for more reasoning through the tool', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await $.turn.start({ text: 'Implementiere eine überschaubare neue Funktion in meinem Projekt.', turnId: 't1' })
  await step($, 't1', 0)
  const r = await $.tool.call({ tool: 'mcp__reasoning-controller__request_more_reasoning', reason: 'Unerwartete Wechselwirkungen' } as never)
  expect(String((r as { result?: unknown }).result)).toContain('raised to high')
  await step($, 't1', 1)
  expect(sent.map(s => s.effort)).toEqual(['medium', 'high'])
})

test('escalation off: failures change nothing', { options: { autoEscalation: false } }, async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  on('tool.call', () => ({ result: { stdout: '', stderr: 'boom', interrupted: false }, isError: true }) as never)
  await startSession($)
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await step($, 't1', 1)
  expect(sent.map(s => s.effort)).toEqual(['high', 'high'])
})

test('stored settings are what the controller uses (max XHIGH)', { options: { maxLevel: 'xhigh' } }, async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await $.turn.start({ text: 'Führe eine tiefgehende Sicherheitsanalyse einer komplexen Implementierung durch.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['xhigh'])
})

test('MANUAL with "session" sends the /effort level unchanged', { options: { mode: 'manual' } }, async ($, on) => {
  const sent: Sent[] = []
  const logs: string[] = []
  engine(on, sent, logs)
  await startSession($)
  await $.turn.start({ text: 'Führe eine tiefgehende Sicherheitsanalyse einer komplexen Implementierung durch.', turnId: 't1' })
  await step($, 't1', 0, 'claude-opus-5-5', 'high')
  expect(sent.map(s => s.effort)).toEqual(['high'])
})

test('transparency off: no notice, the level is still applied', { options: { showDecision: false } }, async ($, on) => {
  const sent: Sent[] = []
  const logs: string[] = []
  engine(on, sent, logs)
  await startSession($)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['low'])
  expect(logs).toEqual([])
})

test('/reasoning mode and max-level persist through /config rows', async ($, on) => {
  const configSets: { key: string; value: unknown }[] = []
  engine(on, [], [], configSets)
  await startSession($)
  await reasoning($, 'mode quality')
  await reasoning($, 'max-level high')
  await reasoning($, 'escalation off')
  expect(configSets).toEqual([
    { key: 'reasoning-controller.mode', value: 'quality' },
    { key: 'reasoning-controller.maxLevel', value: 'high' },
    { key: 'reasoning-controller.autoEscalation', value: false },
  ])
})

test('statistics are kept across sessions as counts only', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  const status = await reasoning($, 'status')
  expect(status.text).toContain('Statistics (1 tasks)')
  expect(status.text).not.toContain('Variable')
})

// The status line sits in the hint line under the prompt (terminal and desktop).
const BAND = {
  plugin: 'reasoning-controller',
  component: 'PromptHint',
  requestId: 'hint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const

// In the desktop app it sits in the band above the input.
const FOOTER = {
  plugin: 'reasoning-controller',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { hasSurvey: false, bodyColumns: 100 },
} as const

const SITE = { terminal: BAND, desktop: FOOTER } as const

test('the status line reads "Mode ◆ AUTO  ·  Reasoning ▰▰▰▱▱ HIGH  ·  Limit MAX"', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...SITE[surface], surface } as never)
    expect((await ui.find({ type: 'Text', text: /^AUTO$/ }))?.text).toBe('AUTO')
    expect((await ui.find({ type: 'Text', text: /^▰+$/ }))?.text).toBe('▰▰▰')
    expect((await ui.find({ type: 'Text', text: /^▱+$/ }))?.text).toBe('▱▱')
    expect((await ui.find({ type: 'Text', text: /HIGH$/ }))?.text).toBe(' HIGH')
    expect((await ui.find({ type: 'Text', text: /Limit/ }))?.text).toBe('  ·  Limit MAX')
    await ui.unmount()
  }
})

const PANE = {
  plugin: 'reasoning-controller',
  component: 'Pane',
  requestId: 'reasoning-settings',
  props: {
    title: 'Reasoning-Einstellungen',
    isFocused: true,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('the settings pane writes a choice to the stored settings', async ($, on) => {
  const configSets: { key: string; value: unknown }[] = []
  engine(on, [], [], configSets)
  await startSession($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface } as never)
    await ui.press({ key: 'mode:quality' })
    await ui.press({ key: 'autoEscalation:toggle' })
    await ui.unmount()
  }
  expect(configSets).toEqual([
    { key: 'reasoning-controller.mode', value: 'quality' },
    { key: 'reasoning-controller.autoEscalation', value: false },
    { key: 'reasoning-controller.mode', value: 'quality' },
    { key: 'reasoning-controller.autoEscalation', value: false },
  ])
})

// ---- effort-cycle (Ctrl+↑/↓) interplay ----

/** Stands for effort-cycle's stored key pick. */
function keysPick(on: On, pick: { model: string; level: string } | null) {
  on('state.get', (_, e, next) =>
    e.plugin === 'effort-cycle' && e.key === 'override' ? { value: { value: pick, version: 1 } } : next(e),
  )
}

test('a level picked with effort-cycle keys wins: requests pass unchanged, no escalation', async ($, on) => {
  const sent: Sent[] = []
  const logs: string[] = []
  engine(on, sent, logs)
  keysPick(on, { model: 'claude-opus-5-5', level: 'low' })
  on('tool.call', () => ({ result: { stdout: '', stderr: 'boom', interrupted: false }, isError: true }) as never)
  await startSession($)
  await reasoning($, 'max')
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  // Here the test stands where effort-cycle would apply its pick, so the
  // request reaches it as the engine had it: untouched by this mod.
  await step($, 't1', 0)
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await step($, 't1', 1)
  expect(sent.map(s => s.effort)).toEqual(['medium', 'medium'])
  expect(logs[0]).toContain('keyboard pick (effort-cycle)')
  expect(logs[0]).toContain('Selected reasoning level: LOW')
  expect(logs[0]).toContain('/reasoning MAX skipped')
  expect(logs.some(l => l.includes('escalation'))).toBe(false)
})

test('a pick for another model is ignored', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  keysPick(on, { model: 'claude-sonnet-5-5', level: 'max' })
  await startSession($)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['low'])
})

// A stand-in for effort-cycle loaded beneath this mod (append tier), with the
// real one's logic: it records the level each main-loop request reaches it
// with as the engine's `base`; a different level means "/effort changed" and
// drops the key pick; a pick (set here with /pick <level>) is then applied.
const EFFORT_CYCLE_BENEATH = {
  name: 'effort-cycle',
  tier: 'append',
  register(on) {
    on('session.start', async ($, e, next) => {
      await $.command.register({ name: 'pick', description: 'stand-in key pick' })
      return next(e)
    })
    on('command.run', { command: 'pick' }, async ($, e) => {
      const OVERRIDE = { plugin: 'effort-cycle', key: 'override' } as const
      await $.state.set(OVERRIDE, { model: 'claude-opus-5-5', level: e.args.trim() })
      return { text: 'picked' }
    })
    on('turn.step', async function* ($, e, next) {
      const BASE = { plugin: 'effort-cycle', key: 'base' } as const
      const OVERRIDE = { plugin: 'effort-cycle', key: 'override' } as const
      if (typeof e.effort !== 'string') return yield* next(e)
      const held = (await $.state.get(BASE)).value
      if (held?.model !== e.model || held.level !== e.effort) {
        if (held?.model === e.model) await $.state.set(OVERRIDE, null)
        await $.state.set(BASE, { model: e.model, level: e.effort })
      }
      const chosen = (await $.state.get(OVERRIDE)).value
      return yield* next(chosen?.model === e.model ? { ...e, effort: chosen.level as 'low' } : e)
    })
  },
} satisfies Plugin

test(
  'a key pick survives when effort-cycle runs beneath this mod',
  { plugins: [EFFORT_CYCLE_BENEATH] },
  async ($, on) => {
    const sent: Sent[] = []
    engine(on, sent, [])
    await startSession($)
    await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
    await step($, 't1', 0)
    await $.command.run({ command: 'pick', args: 'low', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
    await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't2' })
    await step($, 't2', 0)
    await step($, 't2', 1)
    // The first task at this mod's HIGH; then the pick, kept for every request.
    expect(sent.map(s => s.effort)).toEqual(['high', 'low', 'low'])
  },
)

test('AI classification "always": the small model picks the level for every task', { options: { aiClassification: 'always' } }, async ($, on) => {
  const sent: Sent[] = []
  const asked: string[] = []
  engine(on, sent, [])
  on('model.classify', (_, e) => {
    asked.push(String((e as { text?: unknown }).text ?? ''))
    return { value: 'trivial' }
  })
  await startSession($)
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  expect(asked.length).toBe(1)
  expect(sent.map(s => s.effort)).toEqual(['low'])
})

test('AI classification "off": the small model is never asked', { options: { aiClassification: 'off' } }, async ($, on) => {
  const sent: Sent[] = []
  let asked = 0
  engine(on, sent, [])
  on('model.classify', () => {
    asked += 1
    return { value: 'critical' }
  })
  await startSession($)
  await $.turn.start({ text: 'Mach das hier mal bitte schnell.', turnId: 't1' })
  await step($, 't1', 0)
  expect(asked).toBe(0)
})

test('AI classification failing falls back to the local analysis', { options: { aiClassification: 'always' } }, async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  on('model.classify', () => {
    throw new Error('offline')
  })
  await startSession($)
  await $.turn.start({ text: 'Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['high'])
})

// ---- status line clicks, hiding, rules, learning, profiles, cost overview ----

test('clicking the level on the status line picks the next task level: auto, LOW, MEDIUM …', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: 'band-level' })
  await ui.press({ key: 'band-level' })
  expect((await ui.find({ type: 'Text', text: /Next MEDIUM/ }))?.text).toBe('  ·  Next MEDIUM')
  await ui.unmount()
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['medium'])
})

test('clicking "Mode ◆ AUTO" opens the settings pane', async ($, on) => {
  const opened: string[] = []
  engine(on, [], [])
  on('ui.open', (_, e) => {
    opened.push(String((e as { id?: unknown }).id))
    return { value: { isPlaced: true } }
  })
  await startSession($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: 'band-mode' })
  await ui.unmount()
  expect(opened).toEqual(['reasoning-settings'])
})

test('the status line can be hidden', { options: { showStatusLine: false } }, async ($, on) => {
  engine(on, [], [])
  await startSession($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /Reasoning/ })).toBeUndefined()
  await ui.unmount()
})

test('a rule from the settings decides the level', { options: { rules: '/quick=low' } }, async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  await $.turn.start({ text: '/quick Finde und behebe einen schwer reproduzierbaren Fehler in einer bestehenden Codebasis.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['low'])
})

test('a project profile caps the level in its folder', { options: { projectProfiles: 'playground: max=medium' } }, async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  on('session.cwd', () => ({ value: 'D:\Code\Playground\app' }))
  await startSession($)
  await $.turn.start({ text: 'Führe eine tiefgehende Sicherheitsanalyse einer komplexen Implementierung durch.', turnId: 't1' })
  await step($, 't1', 0)
  expect(sent.map(s => s.effort)).toEqual(['medium'])
})

test('after three overrides one level up, that task type runs one level higher', async ($, on) => {
  const sent: Sent[] = []
  engine(on, sent, [])
  await startSession($)
  for (let i = 1; i <= 3; i++) {
    await reasoning($, 'medium')
    await $.turn.start({ text: 'Benenne diese Variable um.', turnId: `o${i}` })
    await step($, `o${i}`, 0)
  }
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't4' })
  await step($, 't4', 0)
  expect(sent.map(s => s.effort)).toEqual(['medium', 'medium', 'medium', 'medium'])
  const status = await reasoning($, 'status')
  expect(status.text).toContain('Learned from your overrides: trivial_edit +1')
})

test('/reasoning status shows output tokens per level', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  await $.turn.complete({
    turnId: 't1',
    answer: '',
    durationMs: 1,
    isAborted: false,
    reason: 'answer',
    usage: { input_tokens: 0, output_tokens: 420, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' },
  } as never)
  const status = await reasoning($, 'status')
  expect(status.text).toContain('LOW 1× ~420')
})

test('each site draws the line only where it is shown: hint line on the terminal, band above the input on desktop', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  const hintOnDesktop = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect(await hintOnDesktop.find({ type: 'Text', text: /Reasoning/ })).toBeUndefined()
  await hintOnDesktop.unmount()
  const footerOnTerminal = await $.ui.mount({ ...FOOTER, surface: 'terminal' } as never)
  expect(await footerOnTerminal.find({ type: 'Text', text: /Reasoning/ })).toBeUndefined()
  await footerOnTerminal.unmount()
  // On desktop the bar is plain text (no native buttons), coloured like effort-cycle.
  const band = await $.ui.mount({ ...FOOTER, surface: 'desktop' } as never)
  expect((await band.find({ type: 'Text', text: /^◆ $/ }))?.text).toBe('◆ ')
  expect(await band.find({ key: 'band-mode' } as never)).toBeDefined()
  await band.unmount()
})

test('in the desktop app the ⚙ button before the line opens the settings', async ($, on) => {
  const opened: string[] = []
  engine(on, [], [])
  on('ui.open', (_, e) => {
    opened.push(String((e as { id?: unknown }).id))
    return { value: { isPlaced: true } }
  })
  await startSession($)
  const ui = await $.ui.mount({ ...FOOTER, surface: 'desktop' } as never)
  await ui.press({ key: 'band-mode' })
  await ui.unmount()
  expect(opened).toEqual(['reasoning-settings'])
})

test('by default ("unclear") the small model is asked only for unclear tasks', async ($, on) => {
  const sent: Sent[] = []
  let asked = 0
  engine(on, sent, [])
  on('model.classify', () => {
    asked += 1
    return { value: 'routine' }
  })
  await startSession($)
  await $.turn.start({ text: 'Benenne diese Variable um.', turnId: 't1' })
  await step($, 't1', 0)
  expect(asked).toBe(0)
  await $.turn.start({ text: 'Mach das hier mal bitte schnell.', turnId: 't2' })
  await step($, 't2', 0)
  expect(asked).toBe(1)
  expect(sent.map(s => s.effort)).toEqual(['low', 'medium'])
})

test('the settings pane explains every setting', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface } as never)
    expect(await ui.find({ type: 'Text', text: /^How the level is chosen/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /The highest level the controller may choose/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /small, fast model/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /after 3 failed tool calls/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the status line shows the AI classification setting', async ($, on) => {
  engine(on, [], [])
  await startSession($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...SITE[surface], surface } as never)
    expect((await ui.find({ type: 'Text', text: /AI $/ }))?.text).toBe('  ·  AI ')
    expect((await ui.find({ type: 'Text', text: /^UNCLEAR$/ }))?.text).toBe('UNCLEAR')
    await ui.unmount()
  }
})

test('the status line shows AI OFF when it is turned off', { options: { aiClassification: 'off' } }, async ($, on) => {
  engine(on, [], [])
  await startSession($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /^OFF$/ }))?.text).toBe('OFF')
  await ui.unmount()
})
