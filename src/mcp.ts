// The MCP side agents see: JSON-RPC answers for the report and summary tools, no transport.
import { BODY_MAX, KINDS, STATUSES, TITLE_MAX } from './model'

/** Versions this server speaks, newest first; a client asking for another gets the newest. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const

export const SERVER_INSTRUCTIONS =
  'Umlando is the work log the person reads to see what their agents did. When you finish a task, or stop partway, call `report` once with a one-line title, what changed and why, and where it stands.'

export const TOOLS = [
  {
    name: 'report',
    title: 'Report work',
    description:
      'Record what you did in the Umlando work log, which the person reads to keep track of their agents. Call it once when you finish a task or stop partway. Pass `cwd` (your working directory) so it lands under the right project.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: TITLE_MAX, description: 'One line: what was done, e.g. "Fix login redirect loop".' },
        body: { type: 'string', maxLength: BODY_MAX, description: 'Short markdown: what changed and why.' },
        kind: { type: 'string', enum: [...KINDS] },
        status: { type: 'string', enum: [...STATUSES], description: 'Where the work stands.' },
        next: { type: 'array', items: { type: 'string' }, description: 'What is left or what to do next.' },
        labels: { type: 'array', items: { type: 'string' } },
        links: { type: 'array', items: { type: 'string' }, description: 'Pull request or issue URLs.' },
        cwd: { type: 'string', description: 'Absolute path of the directory you work in.' },
        sessionId: { type: 'string', description: 'Agent session ID as Orca sees it, only if known.' },
        paneKey: { type: 'string', description: 'Orca pane key, only if known.' },
        runId: { type: 'string', description: 'Run ID, only when supplied by the host.' },
        reportId: { type: 'string', description: 'Unique ID for this report. Reuse it only for retries.' }
      },
      required: ['title']
    }
  },
  {
    name: 'summary',
    title: 'Write a summary',
    description:
      'Store a summary Umlando asked you to write: a résumé of the work, not a change list, with `## Overview` and then per project `### Achieved`, `### In progress`, `### Done` and `### To do`. Only use it when a prompt asks for it, with the scope and name it gives.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['day', 'week', 'project'] },
        name: { type: 'string' },
        text: { type: 'string', maxLength: BODY_MAX, description: 'The résumé in markdown: `## Overview`, then a `## <project>` section each with `### Achieved`, `### In progress`, `### Done`, `### To do` in that order, empty ones left out.' }
      },
      required: ['scope', 'name', 'text']
    }
  }
] as const

export type ToolName = (typeof TOOLS)[number]['name']

/** What a tool call does; throw an Error to send its message back as a tool error. */
export type ToolHandlers = Record<ToolName, (args: unknown, meta: Record<string, unknown>) => Promise<string>>

type Message = { jsonrpc: '2.0'; id: string | number | null } & ({ result: unknown } | { error: { code: number; message: string } })

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The reply to one JSON-RPC message, or null for a notification or a response, which get none.
 * `version` is this plugin's version, for `serverInfo`.
 */
export async function answer(message: unknown, tools: ToolHandlers, version: string): Promise<Message | null> {
  if (!isObject(message) || typeof message.method !== 'string') {
    return isObject(message) && ('result' in message || 'error' in message) ? null : { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }
  }
  const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null
  if (!('id' in message)) return null
  const params = isObject(message.params) ? message.params : {}
  const ok = (result: unknown): Message => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, text: string): Message => ({ jsonrpc: '2.0', id, error: { code, message: text } })

  switch (message.method) {
    case 'initialize': {
      const asked = params.protocolVersion
      const protocolVersion = PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0]
      return ok({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'umlando', title: 'Agent Report Umlando', version }, instructions: SERVER_INSTRUCTIONS })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name)
      if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`)
      try {
        const text = await tools[tool.name](params.arguments ?? {}, isObject(params._meta) ? params._meta : {})
        return ok({ content: [{ type: 'text', text }] })
      } catch (error) {
        return ok({ content: [{ type: 'text', text: error instanceof Error ? error.message : 'Failed' }], isError: true })
      }
    }
    default:
      return fail(-32601, `Method not found: ${message.method}`)
  }
}
