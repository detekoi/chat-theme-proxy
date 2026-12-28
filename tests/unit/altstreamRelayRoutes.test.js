const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createAltStreamRelayRouter, MAX_STREAMS_PER_IP } = require('../../routes/altstreamRelayRoutes');

const TOKEN = 'as_bot_' + 'a'.repeat(24);

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

// A local stand-in for AltStream that records what the relay sends to it.
async function startUpstream() {
  const app = express();
  const seen = { streamHeaders: [], stickerHits: 0, streamClosed: 0 };

  app.get('/api/v2/chat/stream', (req, res) => {
    seen.streamHeaders.push(req.headers);
    if (req.query.channel === 'gated') return res.status(401).json({ error: 'login' });
    if (req.query.channel === 'busy') return res.set('Retry-After', '7').status(429).end();
    res.set('Content-Type', 'text/event-stream');
    res.flushHeaders();
    res.write(': ping\n\n');
    res.write('id: 5\ndata: {"type":"message","id":"5"}\n\n');
    req.on('close', () => { seen.streamClosed += 1; });
  });
  app.get('/api/v1/channels/:channel/emotes', (req, res) => {
    if (req.params.channel === 'missing') return res.status(404).json({ error: 'not found' });
    res.json({ data: { channel: req.params.channel, emotes: [{ name: 'hype', url: '/stickers/hype.png' }] } });
  });
  app.get('/api/stickers', (req, res) => {
    seen.stickerHits += 1;
    res.json({ stickers: [{ name: 'wave', url: '/stickers/wave.png' }], emotesOnly: req.query.emotesOnly });
  });

  const server = await listen(app);
  return { server, seen, origin: `http://localhost:${server.address().port}` };
}

async function startRelay(origin) {
  const app = express();
  app.use('/api', createAltStreamRelayRouter({ origin }));
  const server = await listen(app);
  return { server, base: `http://localhost:${server.address().port}/api/altstream` };
}

async function withServers(fn) {
  const upstream = await startUpstream();
  const relay = await startRelay(upstream.origin);
  try {
    await fn({ upstream, base: relay.base });
  } finally {
    relay.server.closeAllConnections();
    upstream.server.closeAllConnections();
    relay.server.close();
    upstream.server.close();
  }
}

async function readUntil(response, text) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes(text)) {
    const { done, value } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  return { received, reader };
}

test('stream relay passes SSE bytes through and forwards the token and Last-Event-ID', async () => {
  await withServers(async ({ upstream, base }) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/chat/stream?channel=ParfaitFair`, {
      headers: { 'Authorization': `Bearer ${TOKEN}`, 'Last-Event-ID': '4', 'Cookie': 'session=secret' },
      signal: controller.signal
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);

    const { received } = await readUntil(res, '"id":"5"');
    assert.ok(received.includes(': ping'));
    assert.ok(received.includes('id: 5\ndata: {"type":"message","id":"5"}'));

    const sent = upstream.seen.streamHeaders[0];
    assert.strictEqual(sent.authorization, `Bearer ${TOKEN}`);
    assert.strictEqual(sent['last-event-id'], '4');
    assert.strictEqual(sent.cookie, undefined);

    // When the overlay disconnects, the relay must close the upstream stream.
    controller.abort();
    for (let i = 0; i < 50 && upstream.seen.streamClosed === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(upstream.seen.streamClosed, 1);
  });
});

test('stream relay drops a malformed Authorization header', async () => {
  await withServers(async ({ upstream, base }) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/chat/stream?channel=someone`, {
      headers: { 'Authorization': 'Bearer not-a-bot-token' },
      signal: controller.signal
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(upstream.seen.streamHeaders[0].authorization, undefined);
    controller.abort();
  });
});

test('stream relay rejects an invalid channel and mirrors upstream errors', async () => {
  await withServers(async ({ upstream, base }) => {
    const bad = await fetch(`${base}/chat/stream?channel=${encodeURIComponent('../admin')}`);
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(upstream.seen.streamHeaders.length, 0);

    const gated = await fetch(`${base}/chat/stream?channel=gated`);
    assert.strictEqual(gated.status, 401);

    const busy = await fetch(`${base}/chat/stream?channel=busy`);
    assert.strictEqual(busy.status, 429);
    assert.strictEqual(busy.headers.get('retry-after'), '7');
  });
});

test('stream relay limits open streams per client and frees the slot on close', async () => {
  await withServers(async ({ base }) => {
    const controllers = [];
    for (let i = 0; i < MAX_STREAMS_PER_IP; i++) {
      const controller = new AbortController();
      controllers.push(controller);
      const res = await fetch(`${base}/chat/stream?channel=someone`, { signal: controller.signal });
      assert.strictEqual(res.status, 200);
    }

    const over = await fetch(`${base}/chat/stream?channel=someone`);
    assert.strictEqual(over.status, 429);

    controllers[0].abort();
    let status = 429;
    for (let i = 0; i < 50 && status === 429; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const controller = new AbortController();
      const res = await fetch(`${base}/chat/stream?channel=someone`, { signal: controller.signal });
      status = res.status;
      if (status === 200) controllers.push(controller);
    }
    assert.strictEqual(status, 200);
    controllers.forEach((c) => c.abort());
  });
});

test('emotes relay returns the upstream JSON and status', async () => {
  await withServers(async ({ base }) => {
    const ok = await fetch(`${base}/channels/someone/emotes`);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await ok.json()).data.emotes[0].name, 'hype');

    const missing = await fetch(`${base}/channels/missing/emotes`);
    assert.strictEqual(missing.status, 404);

    const bad = await fetch(`${base}/channels/${encodeURIComponent('a b')}/emotes`);
    assert.strictEqual(bad.status, 400);
  });
});

test('stickers relay asks for emotes only and caches the answer', async () => {
  await withServers(async ({ upstream, base }) => {
    const first = await (await fetch(`${base}/stickers`)).json();
    const second = await (await fetch(`${base}/stickers`)).json();
    assert.strictEqual(first.emotesOnly, 'true');
    assert.deepStrictEqual(second, first);
    assert.strictEqual(upstream.seen.stickerHits, 1);
  });
});
