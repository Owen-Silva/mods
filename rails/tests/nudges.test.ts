// Agent nudges (hooks/nudges.ts): the pure logic, then the tool.call plumbing through the engine
// (a subagent's call gets the nudge as context; the main loop, a denied call or a broken disk none).

import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  agentTranscript,
  briefOf,
  CEILING_TEXT,
  freshAgent,
  handoffText,
  isBuildAgent,
  isWriteCall,
  MAX_AGENTS,
  putAgent,
  readTail,
  step,
  writeText,
} from '../hooks/nudges'
import type { NudgeAgent, Reading } from '../hooks/nudges'

const turn = (input: number, write = 0, read = 0, output = 0): string =>
  JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output } } })
const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 130_000 } })
const userLine = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text } })

describe('readTail', () => {
  test('the latest turn: input + cache write + cache read + output', () => {
    expect(readTail([turn(1, 2, 3, 4), turn(10, 20_000, 100_000, 30), ''].join('\n'))).toEqual({ tokens: 120_040 })
  })
  test('a compact_boundary after the last turn means just compacted; a turn after it counts again', () => {
    expect(readTail([turn(1, 0, 140_000), boundary].join('\n'))).toEqual({ compacted: true })
    expect(readTail([turn(1, 0, 140_000), boundary, turn(5, 0, 40_000)].join('\n'))).toEqual({ tokens: 40_005 })
  })
  test('a cut first line, a user line quoting "usage" or a half-written last line are skipped', () => {
    const text = ['ge":{"input_tokens":999999}}}', turn(0, 0, 50_000), JSON.stringify({ type: 'user', message: { content: '"usage" 999999' } }), '{"type":"assist'].join('\n')
    expect(readTail(text)).toEqual({ tokens: 50_000 })
  })
  test('no turn in the tail is undefined', () => {
    expect(readTail(userLine('hi'))).toBeUndefined()
  })
})

describe('agent kind and writes', () => {
  test('read-only types and briefs that open read-only get no write nudge', () => {
    expect(isBuildAgent('opus-high', '[lane:x] build it')).toBe(true)
    expect(isBuildAgent(undefined, '[lane:x] build it')).toBe(true)
    for (const t of ['sonnet-high', 'Explore', 'Plan', 'web-fetch']) expect(isBuildAgent(t, 'build it')).toBe(false)
    expect(isBuildAgent('opus-high', '[lane:audit] Read-only audit of the parser.')).toBe(false)
    expect(isBuildAgent('opus-high', `[lane:x] build it. ${'x'.repeat(900)} skip any brief that says read-only`)).toBe(true)
  })
  test('the brief is the first user message', () => {
    expect(briefOf(['{"type":"system"}', userLine('[lane:a] do it'), userLine('later')].join('\n'))).toBe('[lane:a] do it')
    expect(briefOf(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'parts' }] } }))).toBe('parts')
  })
  test('edits and git commits write; reads and other git do not', () => {
    expect(isWriteCall('Edit', {})).toBe(true)
    expect(isWriteCall('Write', {})).toBe(true)
    expect(isWriteCall('NotebookEdit', {})).toBe(true)
    expect(isWriteCall('Bash', { command: 'git add -A && git commit -m wip' })).toBe(true)
    expect(isWriteCall('PowerShell', { command: 'git -C C:/x commit -am wip' })).toBe(true)
    expect(isWriteCall('Bash', { command: 'git status; echo commit' })).toBe(false)
    expect(isWriteCall('Read', { file_path: 'a' })).toBe(false)
  })
  test('agentTranscript sits beside the main transcript', () => {
    expect(agentTranscript('C:/p/sess.jsonl', 'a1b2')).toBe('C:/p/sess/subagents/agent-a1b2.jsonl')
    expect(agentTranscript('', 'a1')).toBeUndefined()
    expect(agentTranscript('C:/p/s.jsonl', '../x')).toBeUndefined()
  })
})

/** Runs `n` calls through step, returning every text with the call number it came on. */
function drive(n: number, o: { reading?: (i: number) => Reading; build?: boolean; writeAt?: number; deniedAt?: number[] } = {}) {
  let a: NudgeAgent = freshAgent(0)
  const out: [number, string][] = []
  for (let i = 1; i <= n; i++) {
    const r = step(a, { isWrite: i === o.writeAt, reading: o.reading?.(i), build: o.build ?? true, now: i, canSend: !(o.deniedAt ?? []).includes(i) })
    a = r.next
    for (const t of r.texts) out.push([i, t])
  }
  return { out, a }
}

describe('step', () => {
  test('handoff once at 120k, again only every 10 calls while over; 150k at once', () => {
    const tokens = (i: number) => (i < 3 ? 100_000 : i < 20 ? 125_000 : 151_000)
    const { out } = drive(32, { reading: i => ({ tokens: tokens(i) }), build: false })
    expect(out).toEqual([
      [3, handoffText(125_000)],
      [13, handoffText(125_000)],
      [20, CEILING_TEXT],
      [30, CEILING_TEXT],
    ])
    expect(handoffText(125_000)).toBe('Context at 125k, the 120k handoff line: finish the current step, then stop and report a handoff (done / left / files / test state).')
  })
  test('compacting (or dropping under) resets, so crossing again nudges at once', () => {
    const r = (i: number): Reading => (i === 4 ? { compacted: true } : { tokens: 130_000 })
    expect(drive(6, { reading: r, build: false }).out.map(x => x[0])).toEqual([1, 5])
  })
  test('an unreadable transcript changes nothing', () => {
    expect(drive(20, { build: false }).out).toEqual([])
  })
  test('write-early at 15 and 30 only, for a build agent with no write', () => {
    expect(drive(45).out).toEqual([
      [15, writeText(15)],
      [30, writeText(30)],
    ])
    expect(writeText(15)).toBe('15 tool calls and nothing written yet: start writing now, and commit or save work in progress after each step so a handoff keeps your work.')
    expect(drive(45, { writeAt: 20 }).out).toEqual([[15, writeText(15)]])
    expect(drive(45, { writeAt: 3 }).out).toEqual([])
    expect(drive(45, { build: false }).out).toEqual([])
  })
  test('a denied call keeps a due nudge for the next call', () => {
    expect(drive(16, { deniedAt: [15] }).out).toEqual([[16, writeText(15)]])
    expect(drive(3, { reading: () => ({ tokens: 155_000 }), build: false, deniedAt: [1] }).out).toEqual([[2, CEILING_TEXT]])
  })
  test('putAgent keeps the most recently seen agents', () => {
    let map: Record<string, NudgeAgent> = {}
    for (let i = 0; i < MAX_AGENTS + 5; i++) map = putAgent(map, `a${i}`, freshAgent(i))
    expect(Object.keys(map).length).toBe(MAX_AGENTS)
    expect(map.a0).toBeUndefined()
    expect(map[`a${MAX_AGENTS + 4}`]).toBeDefined()
  })
})

/* ------------------------------------------------------------- through the engine */

const MAIN = 'C:\\Users\\you\\.claude\\projects\\p\\sess.jsonl'
const AGENT = 'a1b2c3'
const FILE = 'C:\\Users\\you\\.claude\\projects\\p\\sess/subagents/agent-a1b2c3.jsonl'

type Disk = { text: string; type: string; broken?: boolean }

function world(on: On, disk: Disk) {
  mock.clock(on, { now: 1_800_000_000_000 })
  const enoent = (p: string): never => {
    throw Object.assign(new Error(`ENOENT: no such file or directory, ${p}`), { code: 'ENOENT' })
  }
  const bytes = () => new TextEncoder().encode(disk.text)
  // The engine hands paths over in Windows spelling.
  const isFile = (p: string) => p.replace(/\\/g, '/') === FILE.replace(/\\/g, '/')
  on('session.info', () => ({ value: { transcriptPath: MAIN } as never }))
  on('agent.list', () => ({ value: [{ id: AGENT, type: disk.type, description: 'x', status: 'running', kind: 'local_agent' } as never] }))
  on('fs.stat', (_$, e) => {
    if (disk.broken === true || !isFile(e.path)) return enoent(e.path)
    return { value: { kind: 'file', size: bytes().length, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', (_$, e) => {
    if (disk.broken === true || !isFile(e.path)) return enoent(e.path)
    const b = bytes()
    const start = e.offset ?? 0
    return { value: new TextDecoder().decode(b.slice(start, e.length === undefined ? undefined : start + e.length)) }
  })
  on('fs.exists', () => ({ value: false }))
  on('fs.list', (_$, e) => enoent(e.path))
  on('session.cwd', () => ({ value: 'C:\\Users\\you\\scratch' }))
  on('env.get', (_$, e) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\you' : undefined }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} as never }))
}

const glob = ($: Engine, agentId?: string) => $.tool.call({ tool: 'Glob', pattern: '*.md', ...(agentId === undefined ? {} : { agentId }) } as never)

describe('tool.call nudges', () => {
  test('a subagent over 120k gets the handoff nudge as context, once', async ($, on) => {
    world(on, { text: [userLine('[lane:t] build'), turn(2, 1_000, 124_000)].join('\n'), type: 'opus-high' })
    const first = await glob($, AGENT)
    expect(first.context).toEqual([handoffText(125_002)])
    expect((await glob($, AGENT)).context ?? []).toEqual([])
  })

  test('the main loop is never nudged', async ($, on) => {
    world(on, { text: turn(0, 0, 160_000), type: 'opus-high' })
    expect((await glob($)).context ?? []).toEqual([])
  })

  test('a build agent gets write-early at its 15th call; a read-only type does not', async ($, on) => {
    const disk: Disk = { text: [userLine('[lane:t] build'), turn(0, 0, 20_000)].join('\n'), type: 'opus-high' }
    world(on, disk)
    const got: string[][] = []
    for (let i = 1; i <= 15; i++) got.push([...((await glob($, AGENT)).context ?? [])])
    expect(got.slice(0, 14).flat()).toEqual([])
    expect(got[14]).toEqual([writeText(15)])
  })

  test('sonnet-high is never told to write', async ($, on) => {
    world(on, { text: [userLine('[lane:t] look around'), turn(0, 0, 20_000)].join('\n'), type: 'sonnet-high' })
    for (let i = 1; i <= 16; i++) expect((await glob($, AGENT)).context ?? []).toEqual([])
  })

  test('a broken disk fails open: the call still answers, with no nudge', async ($, on) => {
    world(on, { text: '', type: 'opus-high', broken: true })
    const r = await glob($, AGENT)
    expect(r.deny).toBeUndefined()
    expect(r.context ?? []).toEqual([])
  })
})
