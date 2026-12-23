// Agent nudges: two habits made automatic for subagents, as context added after a tool call
// (never a block). Pure logic here; register.ts reads the transcript tail and keeps the counters.
//
// 1. Handoff: at 120k context, then 150k, tell the agent to stop and report a handoff.
//    Measured as ~/.claude/tools/agent-context.js does: the latest assistant turn's usage
//    (input + cache write + cache read + output); a compact_boundary after it means "just compacted".
// 2. Write early (build agents only): 15 tool calls and nothing written yet, then once more at 30.
// 3. Batch reads (every subagent type): the last BATCH_K finished steps each made one read call and
//    this call reads too (Read/Grep/Glob, or shell reads: grep, sed -n, ls, cat, git status/diff/log/show...).
//    At most once per BATCH_EVERY calls, BATCH_MAX times per agent.

import { gitCall } from './rules'
import { commands } from './shell'
import type { Shell } from './shell'

export const HANDOFF_TOKENS = 120_000
export const CEILING_TOKENS = 150_000
/** While still over a line, repeat its nudge at most once per this many calls. */
export const REPEAT_EVERY = 10
export const WRITE_NUDGE_AT: readonly number[] = [15, 30]
/** Bytes read off the end of the transcript; a second, bigger read when no turn is in the first. */
export const TAIL_BYTES = 256 * 1024
export const TAIL_BYTES_MAX = 2 * 1024 * 1024
/**
 * Batching: finished single-read steps in a row before the nudge. Measured 2026-12-10 over the 327
 * subagent transcripts since 12-09 08:00: K = 4 fires 1.28 times per agent (3: 1.52, 5: 1.07). Runs
 * of 2 are mostly dependent reads (grep, then read the hit), so never fewer than 3.
 * 2026-12-16 batching audit: K 4 -> 3, EVERY 20 -> 8, MAX 3 -> 8. With the old cap, 145 of 446
 * agents used all 3 nudges and the next turn was still single-call 89% of the time.
 */
export const BATCH_K = 3
export const BATCH_EVERY = 8
export const BATCH_MAX = 8
/** Agents kept in state; the least recently seen goes first. */
export const MAX_AGENTS = 64

export const handoffText = (tokens: number): string =>
  `Context at ${Math.round(tokens / 1000)}k, the 120k handoff line: finish the current step, then stop and report a handoff (done / left / files / test state).`
export const CEILING_TEXT = 'Over the 150k ceiling: stop now and report a handoff.'
export const writeText = (calls: number): string =>
  `${calls} tool calls and nothing written yet: start writing now, and commit or save work in progress after each step so a handoff keeps your work.`

export const batchText = (k: number): string =>
  `Your last ${k} steps were single read calls. Put the next searches and line ranges in ONE message as several Grep and Read tool calls (not bash grep/sed), and join git reads in one Bash call with \`;\`.`

/** Agent types that never write: no write-early nudge. Lower case. */
const READ_ONLY_TYPES = new Set(['sonnet-high', 'explore', 'plan', 'web-fetch'])
/** How far into the brief a "read-only" counts as the brief's own framing, not a quoted rule. */
const BRIEF_HEAD = 800

/** What one agent's nudges have done so far (stored per agent id in `$.state`). */
export type NudgeAgent = {
  /** Tool calls seen in this agent's loop. */
  calls: number
  /** An Edit, Write, NotebookEdit or `git commit` was seen. */
  wrote: boolean
  /** Write-early nudges sent (0, 1 or 2). */
  writeSent: number
  /** 0 below 120k (or just compacted), 1 nudged at 120k, 2 nudged at 150k. */
  level: number
  /** `calls` when the last handoff nudge went out. */
  levelAt: number
  /** Build agent (write-early applies); undefined until known. */
  build?: boolean
  /** Last seen, ms since the epoch: pruning order. */
  seen: number
  /** Batching nudges sent; absent in state stored before them. */
  batchSent?: number
  /** `calls` when the last batching nudge went out. */
  batchAt?: number
}

export const freshAgent = (now: number): NudgeAgent => ({ calls: 0, wrote: false, writeSent: 0, level: 0, levelAt: 0, seen: now })

/** The context reading off a transcript tail: tokens of the latest turn, or `compacted`. */
export type Reading = { tokens: number } | { compacted: true } | undefined

/**
 * The latest turn's context size from the tail of a JSONL transcript. Walks back from the end:
 * a compact_boundary met before any turn means the agent just compacted. Undefined when the
 * tail holds neither (the caller may read a bigger tail).
 */
export function readTail(text: string): Reading {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    const isBoundary = line.includes('"compact_boundary"')
    if (!isBoundary && !line.includes('"usage"')) continue
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      continue // the cut first line of the tail, or a half-written last one
    }
    if (isBoundary && j?.type === 'system' && j.subtype === 'compact_boundary') return { compacted: true }
    const u = j?.type === 'assistant' ? j.message?.usage : undefined
    if (u == null || typeof u !== 'object') continue
    const n = (k: string): number => (typeof u[k] === 'number' ? u[k] : 0)
    return { tokens: n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens') }
  }
  return undefined
}

/** The brief: the first user message's text, from the head of the transcript. */
export function briefOf(head: string): string {
  for (const line of head.split('\n')) {
    if (!line.includes('"type":"user"')) continue
    try {
      const c = JSON.parse(line)?.message?.content
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        const t = c.find((p: any) => p?.type === 'text')
        if (typeof t?.text === 'string') return t.text
      }
    } catch {
      return ''
    }
  }
  return ''
}

/** A build agent: not a read-only type, and a brief that does not open by saying read-only. */
export function isBuildAgent(type: string | undefined, brief: string): boolean {
  if (type !== undefined && READ_ONLY_TYPES.has(type.toLowerCase())) return false
  return !/\bread[- ]only\b/i.test(brief.slice(0, BRIEF_HEAD))
}

/** The call writes work down: an edit tool, or a shell `git commit`. */
export function isWriteCall(tool: string, input: Record<string, unknown>): boolean {
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit' || tool === 'MultiEdit') return true
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = input.command
    return typeof cmd === 'string' && /\bgit\b[^;&|\n]*\bcommit\b/.test(cmd)
  }
  return false
}

/* ------------------------------------------------------------ read-only calls */

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob'])
/** Programs that only read (or only move the shell, or print), whatever their arguments; sed, find, sort and git are checked below. */
const READ_PROGRAMS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'wc', 'cd', 'pwd', 'echo', 'cut', 'tr', 'nl', 'file', 'stat', 'du',
  'basename', 'dirname', 'realpath', 'which', 'jq', 'true',
  // PowerShell, lower case
  'get-content', 'gc', 'type', 'select-string', 'sls', 'get-childitem', 'gci', 'dir', 'select-object', 'select', 'measure-object',
  'measure', 'get-item', 'gi', 'test-path', 'resolve-path', 'get-location', 'set-location', 'sl', 'chdir', 'pushd', 'push-location',
  'format-table', 'ft', 'format-list', 'fl', 'out-string', 'sort-object',
])
const GIT_READS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame'])
const FIND_ACTIONS = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/

/** A `>` that writes a file: any redirect except to another descriptor or the null device. Quotes are data. */
function hasWriteRedirect(raw: string): boolean {
  const bare = raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''")
  for (const m of bare.matchAll(/>+\|?\s*([^\s;|&<>)]*)/g)) {
    const target = m[1] ?? ''
    if (/^&[\d-]?$/.test(target) || (target === '' && bare[(m.index ?? 0) + m[0].length] === '&')) continue
    if (/^(?:\/dev\/null|\$null|nul)$/i.test(target)) continue
    return true
  }
  return false
}

/** One simple command that only reads. */
function isReadCommand(name: string, args: readonly string[]): boolean {
  if (READ_PROGRAMS.has(name)) return true
  if (name === 'sed') {
    const inPlace = args.some(a => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))
    const quiet = args.some(a => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a) || a === '--quiet' || a === '--silent')
    return quiet && !inPlace
  }
  if (name === 'find') return !args.some(a => FIND_ACTIONS.test(a))
  if (name === 'sort' || name === 'sort-object') return !args.some(a => /^-[a-zA-Z]*o/.test(a) || a.startsWith('--output'))
  if (name === 'git') {
    const g = gitCall(args)
    return g !== undefined && GIT_READS.has(g.sub) && !g.args.some(a => a.startsWith('--output'))
  }
  return false
}

/**
 * The call only reads: Read, Grep or Glob, or a shell command line whose every command is a plain
 * read with no file redirect and no command substitution. Anything unsure is not a read.
 */
export function isReadCall(tool: string, input: Record<string, unknown>): boolean {
  if (READ_TOOLS.has(tool)) return true
  if (tool !== 'Bash' && tool !== 'PowerShell') return false
  const cmd = input.command
  if (typeof cmd !== 'string' || cmd.trim() === '') return false
  if (/\$\(|`/.test(cmd.replace(/'[^']*'/g, "''"))) return false // a substitution runs code we cannot see
  const shell: Shell = tool === 'Bash' ? 'bash' : 'ps'
  let cmds: ReturnType<typeof commands>
  try {
    cmds = commands(cmd, shell)
  } catch {
    return false
  }
  if (cmds.length === 0) return false
  return cmds.every(c => isReadCommand(c.name, c.args) && !hasWriteRedirect(c.raw))
}

/**
 * Finished single-read steps in a row at the end of a transcript tail: assistant messages (one per
 * message.id; the transcript writes a line per content block) whose every tool call has its result,
 * each with exactly one call, a read. `current` (the call being made, by tool_use id): it and anything
 * after it are dropped, and every message before it counts as finished even when its result is not on
 * disk yet (live, the transcript can lag a step behind the hook). Without it, a trailing message still
 * waiting on a result is taken as the current step and skipped. `isCut`: the tail starts mid-file, so
 * its first line is partial and skipped, and an assistant message on the first whole line may have
 * lost earlier blocks, so it never counts. (A cut inside some other line drops nothing more: live
 * transcripts carry big request lines, and dropping the oldest message there cost a whole step.)
 */
export function readRun(text: string, isCut: boolean, cap = 16, current?: string): number {
  type Msg = { calls: { id: string; tool: string; input: Record<string, unknown> }[] }
  const msgs = new Map<string, Msg>()
  const done = new Set<string>()
  const lines = text.split('\n')
  if (isCut) lines.shift() // the partial first line
  let firstLine = isCut // the first whole line of a cut tail: an assistant one may have lost earlier blocks
  let suspect: string | undefined
  for (const line of lines) {
    const wasFirst = firstLine
    if (line.trim() !== '') firstLine = false
    if (line.includes('"type":"user"')) {
      if (!line.includes('"tool_result"')) continue
      for (const m of line.matchAll(/"tool_use_id":"([^"\\]+)"/g)) done.add(m[1] as string)
      continue
    }
    if (!line.includes('"type":"assistant"')) continue
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    if (j?.type !== 'assistant' || typeof j.message?.id !== 'string') continue
    if (wasFirst) suspect = j.message.id
    let msg = msgs.get(j.message.id)
    if (msg === undefined) msgs.set(j.message.id, (msg = { calls: [] }))
    const content = Array.isArray(j.message.content) ? j.message.content : []
    for (const b of content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') msg.calls.push({ id: b.id, tool: String(b.name ?? ''), input: b.input ?? {} })
    }
  }
  if (suspect !== undefined) msgs.delete(suspect)
  let list = [...msgs.values()]
  let i = list.length - 1
  if (current !== undefined && current !== '') {
    const at = list.findIndex(m => m.calls.some(c => c.id === current))
    if (at >= 0) list = list.slice(0, at)
    i = list.length - 1
  } else {
    while (i >= 0 && list[i]!.calls.some(c => !done.has(c.id))) i--
  }
  let run = 0
  for (; i >= 0 && run < cap; i--) {
    const calls = list[i]!.calls
    if (calls.length !== 1 || !isReadCall(calls[0]!.tool, calls[0]!.input)) break
    run++
  }
  return run
}

/**
 * One tool call of an agent: the next state and the nudges to add as context. `reading` is the
 * context measure (undefined when it could not be read: no handoff change). `canSend` false (the
 * call was denied, so there is nowhere to put context) keeps a due nudge for the next call.
 */
export function step(
  prev: NudgeAgent,
  call: {
    isWrite: boolean
    reading: Reading
    build: boolean | undefined
    now: number
    canSend: boolean
    /** This call only reads (Read, Grep, Glob, a read-only shell line). */
    isRead?: boolean
    /** Finished single-read steps just before this one; undefined when unknown (no batching nudge). */
    readRun?: number | undefined
  },
): { next: NudgeAgent; texts: string[] } {
  const a: NudgeAgent = { ...prev, calls: prev.calls + 1, seen: call.now, build: call.build ?? prev.build, wrote: prev.wrote || call.isWrite }
  const texts: string[] = []

  const r = call.reading
  if (r !== undefined) {
    if ('compacted' in r || r.tokens < HANDOFF_TOKENS) {
      a.level = 0 // just compacted, or back under: crossing again nudges again
    } else {
      const want = r.tokens >= CEILING_TOKENS ? 2 : 1
      const isDue = want > a.level || a.calls - a.levelAt >= REPEAT_EVERY
      if (isDue && call.canSend) {
        texts.push(want === 2 ? CEILING_TEXT : handoffText(r.tokens))
        a.level = want
        a.levelAt = a.calls
      }
    }
  }

  const at = WRITE_NUDGE_AT[a.writeSent]
  if (a.build === true && !a.wrote && at !== undefined && a.calls >= at && call.canSend) {
    texts.push(writeText(at))
    a.writeSent += 1
  }

  const sent = a.batchSent ?? 0
  const run = call.readRun
  if (call.isRead === true && run !== undefined && run >= BATCH_K && sent < BATCH_MAX && call.canSend) {
    if (sent === 0 || a.calls - (a.batchAt ?? 0) >= BATCH_EVERY) {
      texts.push(batchText(BATCH_K))
      a.batchSent = sent + 1
      a.batchAt = a.calls
    }
  }
  return { next: a, texts }
}

/** The agent map with `id` set, pruned to MAX_AGENTS by last seen. */
export function putAgent(map: Record<string, NudgeAgent>, id: string, a: NudgeAgent): Record<string, NudgeAgent> {
  const out: Record<string, NudgeAgent> = { ...map, [id]: a }
  const ids = Object.keys(out)
  if (ids.length <= MAX_AGENTS) return out
  ids.sort((x, y) => (out[x]?.seen ?? 0) - (out[y]?.seen ?? 0))
  for (const old of ids.slice(0, ids.length - MAX_AGENTS)) if (old !== id) delete out[old]
  return out
}

/** A subagent's transcript, beside the main one: `<main without .jsonl>/subagents/agent-<id>.jsonl`. */
export function agentTranscript(mainTranscript: string, agentId: string): string | undefined {
  if (!/\.jsonl$/i.test(mainTranscript) || !/^[\w-]+$/.test(agentId)) return undefined
  return `${mainTranscript.replace(/\.jsonl$/i, '')}/subagents/agent-${agentId}.jsonl`
}
