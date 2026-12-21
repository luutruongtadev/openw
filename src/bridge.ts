import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolDef } from './types.js';

export type Bridge = { url: string; token: string; close: () => void };

/**
 * Exposes openw's tools to the `claude` process over a loopback MCP server, so
 * the subscription backend uses the same tools, skills, MCP servers and
 * permission prompts as every API backend.
 */
export async function startBridge(
  tools: ToolDef[],
  call: (name: string, input: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>,
): Promise<Bridge> {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (header = '') => {
    const got = Buffer.from(header);
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  const server = http.createServer(async (req, res) => {
    if (!authorized(req.headers.authorization)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const mcp = new Server({ name: 'openw', version: '0.1.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema as any })),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
      const out = await call(r.params.name, r.params.arguments ?? {});
      return { content: [{ type: 'text' as const, text: out.content || '(no output)' }], isError: !!out.isError };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => void mcp.close());
    try {
      await mcp.connect(transport as any);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    token,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
