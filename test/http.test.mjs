/** Drives the built HTTP server: single calls, small batches and the batch limit. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverPath = fileURLToPath(new URL('../dist/http.js', import.meta.url));
let child;
let base;

const freePort = async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
};

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', POSTHOG_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(child.stdout, 'data');
});

after(() => child.kill('SIGKILL'));

const chordCall = (id, format = 'text') => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'get_chord_chart_by_name', arguments: { name: 'Am', format } },
});

const post = async (body) => {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

test('a single call works', async () => {
  const { status, body } = await post(chordCall(1));
  assert.equal(status, 200);
  assert.equal(body.id, 1);
  assert.ok(body.result.content[0].text.includes('E  A  D  G  B  E'));
});

test('a batch at the limit answers every message', async () => {
  const { status, body } = await post(Array.from({ length: 10 }, (_, i) => chordCall(i + 1)));
  assert.equal(status, 200);
  assert.deepEqual(body.map((m) => m.id).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('a batch over the limit gets a JSON-RPC error', async () => {
  const { status, body } = await post(Array.from({ length: 11 }, (_, i) => chordCall(i + 1)));
  assert.equal(status, 400);
  assert.equal(body.error.code, -32600);
  assert.equal(body.id, null);
});

test('images requested together all arrive', async () => {
  const results = await Promise.all(
    ['Am', 'C', 'G', 'Am'].map((name, i) => {
      const call = chordCall(i + 1, 'image');
      call.params.arguments.name = name;
      return post(call);
    }),
  );
  for (const { status, body } of results) {
    assert.equal(status, 200);
    assert.equal(body.result.content[0].type, 'image');
  }
  assert.equal(results[0].body.result.content[0].data, results[3].body.result.content[0].data);
  assert.notEqual(results[0].body.result.content[0].data, results[1].body.result.content[0].data);
});

test('limits apply however the content type is written', async () => {
  const body = JSON.stringify(Array.from({ length: 11 }, (_, i) => chordCall(i + 1)));
  for (const type of ['text/plain', 'Application/JSON; charset=utf-8']) {
    const status = await new Promise((resolve, reject) => {
      const req = request(
        `${base}/mcp`,
        { method: 'POST', headers: { 'Content-Type': type, Accept: 'application/json, text/event-stream' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(status, 400, type);
  }
});

test('a body over the size limit is refused', async () => {
  const { status } = await post({ ...chordCall(1), padding: 'x'.repeat(40_000) });
  assert.equal(status, 413);
});

test('an empty request is refused', async () => {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  });
  assert.equal(response.status, 400);
});

test('charts still render after a busy spell', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      post(
        Array.from({ length: 10 }, (_, i) => ({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: { name: 'get_chord_chart_by_id', arguments: { id: 1000 + n * 10 + i, format: 'image' } },
        })),
      ),
    ),
  );
  for (const { status, body } of results) {
    assert.equal(status, 200);
  }
  // Text stands in for an image that couldn't be rendered in time.
  const types = results.flatMap(({ body }) => body.map((message) => message.result.content[0].type));
  assert.ok(types.includes('image'));
  assert.ok(types.includes('text'));
  const after = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_chord_chart_by_name', arguments: { name: 'Bm', format: 'image' } },
  });
  assert.equal(after.body.result.content[0].type, 'image');
});
