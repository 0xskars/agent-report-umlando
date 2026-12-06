// The MCP endpoint on loopback: Streamable HTTP with JSON replies, refusing browsers and other hosts.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/** The manifest's `mcpServers` URL names this port. */
export const PORT = 41917
export const PATH = '/mcp'
const MAX_BODY = 512 * 1024

export type Endpoint = {
  /** The port it listens on (the one asked, or a free one for 0). */
  port: number
  close(): Promise<void>
}

/** Host headers a loopback client sends; anything else is a rebinding attempt. */
const allowedHost = (host: string | undefined, port: number): boolean =>
  host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`

/**
 * Serves `handle` (one JSON-RPC message in, its reply or null out) at http://127.0.0.1:port/mcp.
 * Rejects when the port is taken.
 */
export function serve(port: number, handle: (message: unknown) => Promise<unknown>): Promise<Endpoint> {
  const reply = (response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void => {
    if (body === undefined) response.writeHead(status, headers).end()
    else response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  }

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const listening = server.address()
    const actual = typeof listening === 'object' && listening ? listening.port : port
    if (request.headers.origin || !allowedHost(String(request.headers.host ?? ''), actual)) return reply(response, 403)
    if ((request.url ?? '').split('?')[0] !== PATH) return reply(response, 404)
    if (request.method !== 'POST') return reply(response, 405, undefined, { allow: 'POST' })
    let body = ''
    let tooLarge = false
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      if (tooLarge) return
      body += chunk
      if (body.length > MAX_BODY) tooLarge = true
    })
    request.on('end', () => {
      if (tooLarge) return reply(response, 413)
      let message: unknown
      try {
        message = JSON.parse(body)
      } catch {
        return reply(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      }
      handle(message).then(
        (answer) => (answer === null ? reply(response, 202) : reply(response, 200, answer)),
        () => reply(response, 500)
      )
    })
    request.on('error', () => reply(response, 400))
  })

  // Orca's typings target a lib without Promise.withResolvers.
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        close: () => new Promise<void>((done) => server.close(() => done()))
      })
    })
  })
}
