// routes/altstreamRelayRoutes.js
//
// Relay for the public AltStream read endpoints that the chat overlay uses.
// AltStream stopped sending Access-Control-Allow-Origin on 2026-12-28, so a
// browser cannot read these endpoints directly. This service adds its own
// CORS headers (see index.js), so the overlay reads them through here.
const express = require('express');

const DEFAULT_ORIGIN = 'https://altstream.online';
const CHANNEL_PATTERN = /^[a-z0-9_-]{1,64}$/;
const BEARER_PATTERN = /^Bearer as_bot_[A-Za-z0-9]{16,128}$/;
const EVENT_ID_PATTERN = /^[\w.:-]{1,128}$/;

const MAX_STREAMS_PER_IP = 10;
// AltStream sends a keepalive ping about every 15 to 20 seconds.
const STREAM_STALL_MS = 60 * 1000;
const JSON_TIMEOUT_MS = 10 * 1000;
const STICKERS_TTL_MS = 10 * 60 * 1000;
const USER_AGENT = 'chat-overlay-relay/1.0';

function parseChannel(value) {
  if (typeof value !== 'string') return null;
  const channel = value.trim().toLowerCase();
  return CHANNEL_PATTERN.test(channel) ? channel : null;
}

function createAltStreamRelayRouter({ origin = DEFAULT_ORIGIN, fetchImpl = (...args) => fetch(...args) } = {}) {
  const router = express.Router();
  const streamsByIp = new Map();
  let stickersCache = null;

  function releaseStream(ip) {
    const count = (streamsByIp.get(ip) || 1) - 1;
    if (count <= 0) streamsByIp.delete(ip);
    else streamsByIp.set(ip, count);
  }

  // GET /api/altstream/chat/stream?channel=<name>
  router.get('/altstream/chat/stream', async (req, res) => {
    const channel = parseChannel(req.query.channel);
    if (!channel) {
      return res.status(400).json({ error: 'Invalid channel.' });
    }

    const ip = req.ip || 'unknown';
    const open = streamsByIp.get(ip) || 0;
    if (open >= MAX_STREAMS_PER_IP) {
      res.set('Retry-After', '30');
      return res.status(429).json({ error: 'Too many open streams.' });
    }
    streamsByIp.set(ip, open + 1);

    const headers = { 'Accept': 'text/event-stream', 'User-Agent': USER_AGENT };
    // Forward only a well-formed bot token. The token is never logged.
    const authorization = req.get('Authorization');
    if (authorization && BEARER_PATTERN.test(authorization)) {
      headers['Authorization'] = authorization;
    }
    const lastEventId = req.get('Last-Event-ID');
    if (lastEventId && EVENT_ID_PATTERN.test(lastEventId)) {
      headers['Last-Event-ID'] = lastEventId;
    }

    const controller = new AbortController();
    let released = false;
    let stallTimer = null;
    const cleanup = () => {
      if (released) return;
      released = true;
      clearTimeout(stallTimer);
      releaseStream(ip);
      controller.abort();
    };
    const resetStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(), STREAM_STALL_MS);
    };
    res.on('close', cleanup);
    resetStall();

    try {
      const upstream = await fetchImpl(
        `${origin}/api/v2/chat/stream?channel=${encodeURIComponent(channel)}`,
        { headers, signal: controller.signal }
      );

      if (!upstream.ok || !upstream.body) {
        const retryAfter = upstream.headers.get('Retry-After');
        if (retryAfter && /^\d{1,5}$/.test(retryAfter)) res.set('Retry-After', retryAfter);
        const status = upstream.ok ? 502 : upstream.status;
        controller.abort();
        return res.status(status).json({ error: `AltStream returned ${upstream.status}.` });
      }

      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders();

      for await (const chunk of upstream.body) {
        if (released) break;
        resetStall();
        res.write(chunk);
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({ error: 'AltStream stream is not available.' });
      } else {
        res.end();
      }
      if (err?.name !== 'AbortError') {
        console.warn('[altstream-relay] stream error:', err?.message || err);
      }
    } finally {
      cleanup();
    }
  });

  async function relayJson(res, upstreamUrl, maxAgeSeconds) {
    const upstream = await fetchImpl(upstreamUrl, {
      headers: { 'Accept': 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const body = await upstream.text();
    if (upstream.ok) {
      res.set('Cache-Control', `public, max-age=${maxAgeSeconds}`);
    } else {
      const retryAfter = upstream.headers.get('Retry-After');
      if (retryAfter && /^\d{1,5}$/.test(retryAfter)) res.set('Retry-After', retryAfter);
    }
    res.status(upstream.status).type('application/json').send(body);
    return { ok: upstream.ok, body };
  }

  // GET /api/altstream/channels/:channel/emotes
  router.get('/altstream/channels/:channel/emotes', async (req, res) => {
    const channel = parseChannel(req.params.channel);
    if (!channel) {
      return res.status(400).json({ error: 'Invalid channel.' });
    }
    try {
      await relayJson(res, `${origin}/api/v1/channels/${encodeURIComponent(channel)}/emotes`, 300);
    } catch (err) {
      console.warn('[altstream-relay] emotes error:', err?.message || err);
      if (!res.headersSent) res.status(502).json({ error: 'AltStream emotes are not available.' });
    }
  });

  // GET /api/altstream/stickers
  // The global emote list is the same for every channel, so it is cached here.
  router.get('/altstream/stickers', async (req, res) => {
    if (stickersCache && (Date.now() - stickersCache.at) < STICKERS_TTL_MS) {
      res.set('Cache-Control', 'public, max-age=600');
      return res.status(200).type('application/json').send(stickersCache.body);
    }
    try {
      const result = await relayJson(res, `${origin}/api/stickers?emotesOnly=true`, 600);
      if (result.ok) stickersCache = { at: Date.now(), body: result.body };
    } catch (err) {
      console.warn('[altstream-relay] stickers error:', err?.message || err);
      if (!res.headersSent) res.status(502).json({ error: 'AltStream stickers are not available.' });
    }
  });

  return router;
}

module.exports = createAltStreamRelayRouter();
module.exports.createAltStreamRelayRouter = createAltStreamRelayRouter;
module.exports.MAX_STREAMS_PER_IP = MAX_STREAMS_PER_IP;
