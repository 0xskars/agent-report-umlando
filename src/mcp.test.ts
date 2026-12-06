import { assert, test } from 'orca/testing'
import { answer, PROTOCOL_VERSIONS, type ToolHandlers } from './mcp'

const calls: unknown[] = []
const tools: ToolHandlers = {
  report: async (args, meta) => {
    calls.push({ args, meta })
    return 'Logged.'
  },
  summary: async () => {
    throw new Error('No summary was asked for day 2026-12-05')
  }
}

test('initialize answers the asked version when known, else the newest, and introduces the server', async () => {
  const known = (await answer({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, tools, '0.1.0')) as {
    result: { protocolVersion: string; serverInfo: { name: string; version: string }; instructions: string }
  }
  assert.equal(known.result.protocolVersion, '2025-06-18')
  assert.deepEqual([known.result.serverInfo.name, known.result.serverInfo.version], ['umlando', '0.1.0'])
  assert.match(known.result.instructions, /report/)
  const future = (await answer({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } }, tools, '0.1.0')) as {
    result: { protocolVersion: string }
  }
  assert.equal(future.result.protocolVersion, PROTOCOL_VERSIONS[0])
})

test('notifications and responses get no reply; unknown methods and tools get errors', async () => {
  assert.equal(await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools, '0'), null)
  assert.equal(await answer({ jsonrpc: '2.0', id: 3, result: {} }, tools, '0'), null)
  assert.deepEqual(await answer({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, tools, '0'), {
    jsonrpc: '2.0',
    id: 4,
    error: { code: -32601, message: 'Method not found: resources/list' }
  })
  const unknown = (await answer({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } }, tools, '0')) as { error: { code: number } }
  assert.equal(unknown.error.code, -32602)
  const junk = (await answer('junk', tools, '0')) as { error: { code: number } }
  assert.equal(junk.error.code, -32600)
})

test('tools/list offers report and summary with their schemas', async () => {
  const list = (await answer({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, tools, '0')) as {
    result: { tools: { name: string; inputSchema: { required: string[] } }[] }
  }
  assert.deepEqual(list.result.tools.map((t) => [t.name, t.inputSchema.required]), [['report', ['title']], ['summary', ['scope', 'name', 'text']]])
})

test('a tool call passes arguments and metadata; a thrown error becomes a tool error the agent reads', async () => {
  const ok = (await answer(
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'report', arguments: { title: 'x' }, _meta: { 'ai.opencode/sessionID': 's1' } } },
    tools,
    '0'
  )) as { result: { content: { text: string }[]; isError?: boolean } }
  assert.equal(ok.result.content[0]!.text, 'Logged.')
  assert.deepEqual(calls.at(-1), { args: { title: 'x' }, meta: { 'ai.opencode/sessionID': 's1' } })
  const failed = (await answer({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'summary', arguments: {} } }, tools, '0')) as {
    result: { content: { text: string }[]; isError?: boolean }
  }
  assert.equal(failed.result.isError, true)
  assert.match(failed.result.content[0]!.text, /No summary was asked/)
})
