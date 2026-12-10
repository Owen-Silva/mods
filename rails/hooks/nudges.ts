// Agent nudges: two habits made automatic for subagents, as context added after a tool call
// (never a block). Pure logic here; register.ts reads the transcript tail and keeps the counters.
//
// 1. Handoff: at 120k context, then 150k, tell the agent to stop and report a handoff.
//    Measured as ~/.claude/tools/agent-context.js does: the latest assistant turn's usage
//    (input + cache write + cache read + output); a compact_boundary after it means "just compacted".
// 2. Write early (build agents only): 15 tool calls and nothing written yet, then once more at 30.

export const HANDOFF_TOKENS = 120_000
export const CEILING_TOKENS = 150_000
/** While still over a line, repeat its nudge at most once per this many calls. */
export const REPEAT_EVERY = 10
export const WRITE_NUDGE_AT: readonly number[] = [15, 30]
/** Bytes read off the end of the transcript; a second, bigger read when no turn is in the first. */
export const TAIL_BYTES = 256 * 1024
export const TAIL_BYTES_MAX = 2 * 1024 * 1024
/** Agents kept in state; the least recently seen goes first. */
export const MAX_AGENTS = 64

export const handoffText = (tokens: number): string =>
  `Context at ${Math.round(tokens / 1000)}k, the 120k handoff line: finish the current step, then stop and report a handoff (done / left / files / test state).`
export const CEILING_TEXT = 'Over the 150k ceiling: stop now and report a handoff.'
export const writeText = (calls: number): string =>
  `${calls} tool calls and nothing written yet: start writing now, and commit or save work in progress after each step so a handoff keeps your work.`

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

/**
 * One tool call of an agent: the next state and the nudges to add as context. `reading` is the
 * context measure (undefined when it could not be read: no handoff change). `canSend` false (the
 * call was denied, so there is nowhere to put context) keeps a due nudge for the next call.
 */
export function step(
  prev: NudgeAgent,
  call: { isWrite: boolean; reading: Reading; build: boolean | undefined; now: number; canSend: boolean },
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
