#!/usr/bin/env node
// The test server of the runtime matrix (Node.js only). The packages' runtime cases run in Bun, Deno, workerd and
// Node.js and talk to it over real HTTP, so each runtime's own fetch, FormData, Blob, AbortSignal and streams are
// what is tested. Prints its base URL on the first line of stdout; with --port-file it also writes it to that file.
//
//   POST /upload               parses multipart/form-data and answers what arrived: every part's name, file name,
//                              type, size and its first 64 bytes as text
//   GET  /slow?ms=2000         answers after that many milliseconds (for timeouts and AbortSignal)
//   GET  /sse?every=3&last=6   Server-Sent Events: ids after Last-Event-ID (header, or ?lastEventId=), `every` events
//                              per connection, then the connection is closed; after id `last` the stream stays
//                              open with comments only. retry: 50, so a reconnect is fast
//   POST /api/graphql          answers { data: { echo: { query, variables, siteaccess, authorization } } } with
//                              X-Exponential-Cache-Tags and X-Request-Id; a multipart request (GraphQL multipart request spec)
//                              answers { data: { upload: { operations, map, files } } }. Request headers steer it:
//                              X-Echo-Delay: <ms> answers late, X-Echo-Status: 503 answers that status
//   POST /api/graphql/subscribe  graphql-sse: `next` events after Last-Event-ID, X-Echo-Every per connection (3),
//                              `complete` after id X-Echo-Last (6)
//   GET  /log                  the requests seen so far (method, path, Last-Event-ID, content type)
//   POST /log/reset            forgets them
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';

const portFile = process.argv.includes('--port-file') ? process.argv[process.argv.indexOf('--port-file') + 1] : null;
const log = [];

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...headers });
  res.end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const lastEventId = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId') ?? null;
  if (url.pathname !== '/log') log.push({ method: req.method, path: url.pathname, lastEventId, contentType: req.headers['content-type'] ?? null });
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
      return res.end();
    }
    if (url.pathname === '/log' && req.method === 'GET') return json(res, 200, log);
    if (url.pathname === '/log/reset') { log.length = 0; return json(res, 200, { ok: true }); }
    if (url.pathname === '/upload' && req.method === 'POST') {
      const request = new Request('http://localhost/upload', { method: 'POST', headers: req.headers, body: Readable.toWeb(req), duplex: 'half' });
      const form = await request.formData();
      const parts = [];
      for (const [name, value] of form.entries()) {
        if (typeof value === 'string') parts.push({ name, kind: 'text', value });
        else {
          const bytes = new Uint8Array(await value.arrayBuffer());
          parts.push({ name, kind: 'file', filename: value.name, type: value.type, size: bytes.byteLength, head: new TextDecoder().decode(bytes.slice(0, 64)) });
        }
      }
      return json(res, 200, { ok: true, contentType: req.headers['content-type'], parts });
    }
    if (url.pathname === '/slow') {
      const ms = Number(url.searchParams.get('ms') ?? 2000);
      const timer = setTimeout(() => json(res, 200, { ok: true, waited: ms }), ms);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (url.pathname === '/sse') {
      const every = Number(url.searchParams.get('every') ?? 3);
      const last = Number(url.searchParams.get('last') ?? 6);
      const from = Number(lastEventId ?? 0);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
      res.write('retry: 50\n\n');
      let id = from;
      const sendNext = () => {
        if (id >= last) {
          const keep = setInterval(() => res.write(': keep-alive\n\n'), 500);
          req.on('close', () => clearInterval(keep));
          return;
        }
        if (id - from >= every) return res.end();
        id += 1;
        res.write(`id: ${id}\nevent: tick\ndata: ${JSON.stringify({ n: id })}\n\n`);
        setTimeout(sendNext, 10);
      };
      sendNext();
      return;
    }
    if (url.pathname === '/api/graphql/subscribe' && req.method === 'POST') {
      // graphql-sse, distinct connections: `next` events with ids, `complete` after the last one
      for await (const _ of req);
      const every = Number(req.headers['x-echo-every'] ?? 3);
      const last = Number(req.headers['x-echo-last'] ?? 6);
      const from = Number(lastEventId ?? 0);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
      let id = from;
      const sendNext = () => {
        if (id >= last) {
          res.write('event: complete\ndata:\n\n');
          return res.end();
        }
        if (id - from >= every) return res.end();
        id += 1;
        res.write(`id: ${id}\nevent: next\ndata: ${JSON.stringify({ data: { tick: { n: id } } })}\n\n`);
        setTimeout(sendNext, 10);
      };
      sendNext();
      return;
    }
    if (url.pathname === '/api/graphql') {
      const delay = Number(req.headers['x-echo-delay'] ?? 0);
      if (delay > 0) await new Promise((r) => { const t = setTimeout(r, delay); req.on('close', () => { clearTimeout(t); r(); }); });
      if (res.destroyed || req.destroyed) return;
      const status = Number(req.headers['x-echo-status'] ?? url.searchParams.get('status') ?? 200);
      if (status !== 200) return json(res, status, { errors: [{ message: `status ${status}` }] }, { 'retry-after': '0' });
      const headers = { 'x-exponential-cache-tags': 'ez-all c1', 'x-request-id': 'runtime-test' };
      if (String(req.headers['content-type'] ?? '').startsWith('multipart/form-data')) {
        const request = new Request('http://localhost/api/graphql', { method: 'POST', headers: req.headers, body: Readable.toWeb(req), duplex: 'half' });
        const form = await request.formData();
        const files = [];
        for (const [name, value] of form.entries()) {
          if (typeof value === 'string') continue;
          const bytes = new Uint8Array(await value.arrayBuffer());
          files.push({ name, filename: value.name, type: value.type, size: bytes.byteLength, head: new TextDecoder().decode(bytes.slice(0, 64)) });
        }
        return json(res, 200, { data: { upload: { operations: JSON.parse(String(form.get('operations'))), map: JSON.parse(String(form.get('map'))), files } } }, headers);
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = body ? JSON.parse(body) : {};
      return json(res, 200, {
        data: { echo: { query: parsed.query ?? null, variables: parsed.variables ?? null, siteaccess: req.headers['x-siteaccess'] ?? null, authorization: req.headers.authorization ? 'present' : null } },
      }, headers);
    }
    json(res, 404, { error: 'not found' });
  } catch (error) {
    json(res, 500, { error: String(error?.message ?? error) });
  }
});

server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  if (portFile) writeFileSync(portFile, base);
  console.log(base);
});
