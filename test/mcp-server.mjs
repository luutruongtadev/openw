import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const s = new McpServer({ name: 't', version: '1' });
s.registerTool('secret_word', { description: 'Returns the secret word' }, async () => ({ content: [{ type: 'text', text: 'the word is mangosteen' }] }));
await s.connect(new StdioServerTransport());
