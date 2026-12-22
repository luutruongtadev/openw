import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const s = new McpServer({ name: 't', version: '1' });
s.registerTool('secret_word', { description: 'Returns the secret word' }, async () => ({ content: [{ type: 'text', text: 'the word is mangosteen' }] }));
// Bulky enough that openw must not send these definitions with every request.
for (let i = 0; i < +(process.env.BULK ?? 0); i++) s.registerTool(`bulk_${i}`, { description: `Tool number ${i} ${'x'.repeat(1000)}` }, async () => ({ content: [{ type: 'text', text: `bulk ${i} ran` }] }));
await s.connect(new StdioServerTransport());
