import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NexusChat } from '../dist/chat/index.js';

/** A tiny in-memory Live Chat server: one support thread, gap-free seq, idempotent by clientId. */
function fakeServer({ failFirst = 0 } = {}) {
  const events = [];
  let fails = failFirst;
  const posts = [];
  const json = (status, body) => ({ ok: status < 400, status, async text() { return JSON.stringify(body); } });
  const fetch = async (url, init) => {
    const path = url.replace(/^.*\/partner\/livechat\/v1/, '');
    const method = init.method;
    if (path === '/session') return json(200, { token: 'lcs_t.s', expiresAt: new Date(Date.now() + 30 * 864e5).toISOString(), user: { id: 'lcu_me' }, widget: null, status: 'online' });
    if (path === '/sync') {
      const threads = events.length ? [{ id: 'lct_1', kind: 'support', seq: events.length, unread: 0, lastReadSeq: 0, reads: {}, members: [], status: 'open' }] : [];
      return json(200, { threads, status: 'online' });
    }
    if (method === 'POST' && path.endsWith('/messages')) {
      if (fails > 0) {
        fails--;
        throw new Error('network down');
      }
      const body = JSON.parse(init.body);
      posts.push(body.clientId);
      const existing = events.find((e) => e.clientId === body.clientId);
      if (existing) return json(201, existing);
      const ev = { id: `lce_${events.length + 1}`, threadId: 'lct_1', seq: events.length + 1, type: 'message', author: { kind: 'user', id: 'lcu_me', name: null }, text: body.text, data: null, clientId: body.clientId, createdAt: new Date().toISOString(), editedAt: null, deletedAt: null };
      events.push(ev);
      return json(201, ev);
    }
    const m = /\/threads\/lct_1\/events\?(.*)$/.exec(path);
    if (m) {
      const q = new URLSearchParams(m[1]);
      const after = q.has('after') ? Number(q.get('after')) : null;
      const list = after === null ? events.slice(-50) : events.filter((e) => e.seq > after);
      return json(200, { seq: events.length, events: list, hasMore: false });
    }
    return json(404, { error: { code: 'not_found', message: path } });
  };
  return { fetch, events, posts };
}

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};
const until = async (f, ms = 3000) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (f()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};

test('messages queued while a send is in flight are all delivered, in order', async () => {
  const srv = fakeServer();
  const chat = new NexusChat({ baseUrl: 'https://x.test', widgetKey: 'lcw_aaaaaaaaaaaaaaaaaaaa', fetch: srv.fetch, realtime: false, storage: memory() });
  await chat.start();
  chat.send('support', { text: 'one' });
  chat.send('support', { text: 'two' });
  chat.send('support', { text: 'three' });
  assert.ok(await until(() => srv.events.length === 3));
  assert.deepEqual(srv.events.map((e) => e.text), ['one', 'two', 'three']);
  assert.ok(await until(() => chat.messages('lct_1').every((m) => m.seq)));
  chat.stop();
});

test('a send that fails on the network is retried and stored exactly once', async () => {
  const srv = fakeServer({ failFirst: 2 });
  const chat = new NexusChat({ baseUrl: 'https://x.test', widgetKey: 'lcw_aaaaaaaaaaaaaaaaaaaa', fetch: srv.fetch, realtime: false, storage: memory() });
  await chat.start();
  const p = chat.send('support', { text: 'hello' });
  assert.equal(chat.messages('support').length >= 0, true);
  assert.ok(await until(() => srv.events.length === 1, 8000));
  assert.equal(srv.events.filter((e) => e.clientId === p.clientId).length, 1);
  chat.stop();
});

test('unsent messages survive a restart (persisted outbox)', async () => {
  const storage = memory();
  const down = fakeServer({ failFirst: 1000 });
  const a = new NexusChat({ baseUrl: 'https://x.test', widgetKey: 'lcw_aaaaaaaaaaaaaaaaaaaa', fetch: down.fetch, realtime: false, storage });
  await a.start();
  const p = a.send('support', { text: 'later' });
  await new Promise((r) => setTimeout(r, 50));
  a.stop();
  const up = fakeServer();
  const b = new NexusChat({ baseUrl: 'https://x.test', widgetKey: 'lcw_aaaaaaaaaaaaaaaaaaaa', fetch: up.fetch, realtime: false, storage });
  await b.start();
  assert.ok(await until(() => up.events.some((e) => e.clientId === p.clientId)));
  b.stop();
});

test('requires a widget key, API key or session token', () => {
  assert.throws(() => new NexusChat({ baseUrl: 'https://x.test' }));
});
