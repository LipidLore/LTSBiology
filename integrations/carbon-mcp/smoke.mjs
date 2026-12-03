import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'ltsbiology-live-smoke', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath,
  args: ['--use-env-proxy', fileURLToPath(new URL('./server.mjs', import.meta.url))],
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(HTTPS?_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|PATH)$/i.test(key))) }));
try {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 3);
  assert(tools.every(tool => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));
  async function call(name, args = {}) {
    const out = await client.callTool({ name, arguments: args });
    assert(!out.isError, out.content[0]?.text);
    return JSON.parse(out.content[0].text);
  }
  assert.equal((await call('read_demo_question')).id, 'LTSB-0002');
  const { answers } = await call('list_demo_answers');
  assert(answers.length > 0);
  assert(answers.every((a, i) => !i || answers[i - 1].upvotes >= a.upvotes));
  const thread = await call('read_demo_discussion', { answer_id: answers[0].id });
  assert.equal(thread.answer.id, answers[0].id);
  assert(Array.isArray(thread.replies) && Array.isArray(thread.vote_rationales));
  const unrelated = await client.callTool({ name: 'read_demo_discussion', arguments: { answer_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } });
  assert.equal(unrelated.isError, true);
  const invalid = await client.callTool({ name: 'read_demo_discussion', arguments: { answer_id: '../../problems' } });
  assert.equal(invalid.isError, true);
  console.log('PASS: MCP handshake, read-only tools, live question, upvotes, discussion, invalid input.');
} finally { await client.close(); }
