// Checks the size of what Spread's MCP server tells Claude. Claude Code cuts a server's instructions
// and each tool's description when they run long, without saying so, and everything past the cut never
// reaches Claude. LIMIT stays under the shortest cut seen. Needs no running app.
//   node scripts/test-mcp.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const LIMIT = 2000;
const client = new Client({ name: 'test-mcp', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../mcp/server.mjs', import.meta.url).pathname] }));
const { tools } = await client.listTools();
const texts = [['instructions', client.getInstructions() ?? ''], ...tools.map((t) => [t.name, t.description ?? ''])];
const long = texts.filter(([, d]) => d.length > LIMIT);
for (const [name, d] of long) console.log(`TOO LONG  ${name}: ${d.length} characters (limit ${LIMIT}); cut after "${d.slice(LIMIT - 40, LIMIT)}"`);
const total = JSON.stringify(tools).length;
console.log(`${tools.length} tools, ${Math.round(total / 1000)} KB of definitions, instructions ${texts[0][1].length} characters`);
await client.close();
if (long.length) process.exit(1);
console.log('ok: nothing is cut');
