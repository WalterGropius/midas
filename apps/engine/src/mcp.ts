// MCP server: lets Claude (or any MCP client) operate MIDAS as tools.
// A thin stdio wrapper over the engine's authenticated control API, so it runs
// anywhere and inherits the same permissions and audit trail. An agent may pull
// the emergency brake but not release it: there is no tool for that, and the
// control token this server holds is refused if it asks the API directly.
//
//   claude mcp add midas -e MIDAS_ENGINE_URL=https://… -e MIDAS_CONTROL_TOKEN=… \
//     -- npx tsx apps/engine/src/mcp.ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const ENGINE = (process.env.MIDAS_ENGINE_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
const TOKEN = process.env.MIDAS_CONTROL_TOKEN ?? '';

type Call = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<string>;

const callEngine: Call = async (method, path, body) => {
  if (!TOKEN) throw new Error('MIDAS_CONTROL_TOKEN is not set: this server can neither read nor write');
  const res = await fetch(`${ENGINE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return text;
};

const asText = (text: string) => ({ content: [{ type: 'text' as const, text }] });

export function buildServer(call: Call = callEngine): McpServer {
  const server = new McpServer({ name: 'midas', version: '0.1.0' });

  server.registerTool(
    'midas_status',
    {
      title: 'MIDAS status',
      description: 'Sessions (equity, PnL, status), task queue, LLM spend today, System-1 provider, global halt, and live-trading readiness.',
      annotations: { readOnlyHint: true },
    },
    async () => asText(await call('GET', '/api/status'))
  );

  server.registerTool(
    'midas_push_news',
    {
      title: 'Push a headline',
      description: 'Inject a news item into the pipeline (triage → reflexes → swarm → decisions). Duplicates are ignored.',
      inputSchema: {
        title: z.string().min(4).max(480).describe('headline'),
        summary: z.string().optional().describe('one-paragraph summary or body'),
        url: z.string().optional(),
        source: z.string().optional().describe('who reported it'),
      },
    },
    async args => asText(await call('POST', '/api/news', args))
  );

  server.registerTool(
    'midas_set_session_status',
    {
      title: 'Change a session status',
      description: 'Pause, resume, stop (close positions) or kill a trading session.',
      inputSchema: {
        sessionId: z.string().regex(/^\d{1,20}$/),
        status: z.enum(['running', 'paused', 'stopped', 'killed']),
        reason: z.string().max(500).optional(),
      },
      annotations: { destructiveHint: true },
    },
    async ({ sessionId, status, reason }) =>
      asText(await call('POST', `/api/sessions/${sessionId}/status`, { status, reason: reason ?? 'via MCP' }))
  );

  server.registerTool(
    'midas_halt',
    {
      title: 'Engage the global halt',
      description:
        'Emergency brake: stop every order in every session, immediately. This tool can only ENGAGE the halt. Releasing it needs an authenticated admin (the Command page in the UI); it is refused here and with the token this server holds.',
      // a literal, so that asking for {on: false} is an error and never read as "engage"
      inputSchema: { on: z.literal(true).default(true).describe('always true: a halt cannot be released from here') },
      annotations: { destructiveHint: true },
    },
    async () => asText(await call('POST', '/api/halt', { on: true, via: 'MCP' }))
  );
  return server;
}

// started as a program (not imported by a test)
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildServer().connect(new StdioServerTransport());
}
