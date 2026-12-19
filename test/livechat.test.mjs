import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { NexusLiveChat, LiveChatError, LiveChatWebhookError, WEBHOOK_EVENTS, userHash, verifyWebhook, widgetScript } from '../dist/livechat/index.js';
import { NexusChat, chatNotificationKey, isAudio, isChatNotification, parseChatNotification, wav } from '../dist/chat/index.js';

const KEY = 'lcw_abcdefghij0123456789';
const res = (status, body) => ({ ok: status < 400, status, async text() { return body === undefined ? '' : JSON.stringify(body); } });

function recorder(replies = []) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r ?? res(200, { ok: true });
  };
  return { calls, fetch };
}

const settingsOf = (html) => (html.includes('NexusChatSettings') ? JSON.parse(html.split('window.NexusChatSettings = ')[1].split(';</script>')[0]) : {});

// ── server entry ──────────────────────────────────────────────────────────

test('userHash matches the server; identity carries the profile', () => {
  assert.equal(userHash('s3cret', 'client:7'), '54a8d0ea0edc9a32c29975c61fda1dbcf65ea76911f7bcfae2b27602fe3dcefb');
  const chat = new NexusLiveChat({ apiKey: 'nxs_k', identitySecret: 's3cret' });
  assert.deepEqual(chat.identity('client:7', { name: 'Ada', email: '' }), { userId: 'client:7', userHash: userHash('s3cret', 'client:7'), name: 'Ada' });
  assert.throws(() => new NexusLiveChat({ apiKey: 'k', identitySecret: '' }).userHash('u'), /NEXUS_LIVE_CHAT_IDENTITY_SECRET/);
  assert.throws(() => userHash('s', 'x'.repeat(129)));
});

test('widgetScript escapes every value and refuses non-keys', () => {
  assert.equal(new NexusLiveChat({ apiKey: 'k', baseUrl: 'https://api.test/' }).widgetScript(KEY), `<script src="https://api.test/lc/widget.js" data-widget="${KEY}" async></script>`);
  const evil = '</script><script>alert(1)</script>';
  const html = widgetScript(KEY, { identity: { userId: 'u', userHash: 'h', name: evil }, locale: 'ar', attributes: { plan: `pro' "x" & <b>` } });
  assert.ok(!html.includes('</script><script>alert'));
  assert.equal(html.split('</script>').length - 1, 2);
  const s = settingsOf(html);
  assert.equal(s.identity.name, evil);
  assert.equal(s.attributes.plan, `pro' "x" & <b>`);
  assert.throws(() => widgetScript('nxs_x"><script>'));
});

test('server calls: field names, server key, retries only what is safe', async () => {
  const r = recorder([res(200, { token: 'lcs_x', expiresAt: '2027-01-01' }), new Error('down'), res(200, { id: 'lct_1' }), res(200, { seq: 9, events: [], hasMore: false }), res(200, { ok: true }), res(201, { id: 'lce_1' }), res(200, { ok: true }), res(200, { ok: true })]);
  const chat = new NexusLiveChat({ apiKey: 'nxs_app', serverKey: 'nxs_server', baseUrl: 'https://api.test', fetch: r.fetch, maxRetries: 1 });
  assert.equal((await chat.session('client:7', { name: 'Ada' })).token, 'lcs_x');
  assert.equal(r.calls[0].url, 'https://api.test/partner/livechat/server/sessions');
  assert.equal(r.calls[0].headers['x-api-key'], 'nxs_server');
  assert.deepEqual(JSON.parse(r.calls[0].body), { userId: 'client:7', name: 'Ada' });
  // A thread with an externalRef is retried after a network error (same one comes back).
  await chat.createThread('group', ['client:7', { userId: 'pilot:3', name: 'Sam' }], { externalRef: 'order:91', subject: 'Order #91' });
  assert.equal(r.calls.length, 3);
  assert.deepEqual(JSON.parse(r.calls[2].body), { kind: 'group', members: [{ userId: 'client:7' }, { userId: 'pilot:3', name: 'Sam' }], externalRef: 'order:91', subject: 'Order #91' });
  assert.equal((await chat.events('lct/../x', { after: 4, limit: 20 })).seq, 9);
  assert.equal(r.calls[3].url, 'https://api.test/partner/livechat/server/threads/lct%2F..%2Fx/events?after=4&limit=20');
  assert.equal(await chat.removeMember('lct_1', 'pilot:3'), true);
  assert.equal(r.calls[4].url.endsWith('/threads/lct_1/members/pilot%3A3'), true);
  await chat.post('lct_1', 'On its way', { data: { link: 'app://orders/91' } });
  assert.match(JSON.parse(r.calls[5].body).clientId, /^srv_[0-9a-f]{32}$/);
  assert.equal(await chat.logout('client:7'), true);
  assert.equal(await chat.erase('client:7'), true);
  assert.equal(r.calls[7].method, 'DELETE');
});

test('a thread without externalRef is never retried; errors carry the server code', async () => {
  const r = recorder([new Error('down')]);
  const chat = new NexusLiveChat({ apiKey: 'k', fetch: r.fetch });
  await assert.rejects(chat.direct('a', 'b'), (e) => e instanceof LiveChatError && e.code === 'network');
  assert.equal(r.calls.length, 1);
  const r2 = recorder([res(404, { error: { code: 'not_found', message: 'Conversation not found.' } })]);
  await assert.rejects(new NexusLiveChat({ apiKey: 'k', fetch: r2.fetch }).thread('lct_x'), (e) => e.code === 'not_found' && e.status === 404);
  assert.throws(() => new NexusLiveChat({ apiKey: 'k' }).createThread('support', ['a', 'b']));
  assert.throws(() => new NexusLiveChat({ apiKey: 'k' }).post('lct_1', ''));
});

test('switched off: no request, null', async () => {
  process.env.NEXUS_LIVE_CHAT_ENABLED = 'false';
  try {
    const r = recorder();
    const chat = new NexusLiveChat({ apiKey: 'k', fetch: r.fetch });
    assert.equal(await chat.session('u'), null);
    assert.equal(await chat.erase('u'), false);
    assert.equal(r.calls.length, 0);
  } finally {
    delete process.env.NEXUS_LIVE_CHAT_ENABLED;
  }
});

test('verifyWebhook: valid, tampered, wrong secret, stale, replay; plain headers and fetch Headers', () => {
  const body = '{"id":"evt_1","type":"livechat.message","channel":"livechat","data":{}}';
  const sign = (b, secret = 'whsec_test', nonce = 'n1', ts = Math.floor(Date.now() / 1000)) => ({
    'X-Nexus-Signature': createHmac('sha256', secret).update(`${ts}.${nonce}.${b}`).digest('hex'), 'X-Nexus-Timestamp': String(ts), 'X-Nexus-Nonce': nonce,
  });
  assert.ok(WEBHOOK_EVENTS.includes(verifyWebhook(body, sign(body), 'whsec_test').type));
  assert.equal(verifyWebhook(body, new Headers(sign(body)), 'whsec_test').id, 'evt_1');
  for (const bad of [
    () => verifyWebhook(body.replace('evt_1', 'evt_2'), sign(body), 'whsec_test'),
    () => verifyWebhook(body, sign(body), 'whsec_other'),
    () => verifyWebhook(body, sign(body, 'whsec_test', 'n1', Math.floor(Date.now() / 1000) - 301), 'whsec_test'),
    () => verifyWebhook(body, {}, 'whsec_test'),
    () => verifyWebhook(body, sign(body), ''),
  ]) assert.throws(bad, LiveChatWebhookError);
  const seen = new Set();
  const once = (n) => (seen.has(n) ? true : (seen.add(n), false));
  verifyWebhook(body, sign(body, 'whsec_test', 'r1'), 'whsec_test', { seenNonce: once });
  assert.throws(() => verifyWebhook(body, sign(body, 'whsec_test', 'r1'), 'whsec_test', { seenNonce: once }), /replay/);
});

// ── client: voice, devices, notifications ───────────────────────────────────

function chatServer() {
  const calls = [];
  let fresh = 0;
  const fetch = async (url, init) => {
    const path = url.replace(/^.*\/partner\/livechat\/v1/, '');
    calls.push({ path, method: init.method, headers: init.headers, body: init.body });
    if (path === '/sync') return res(200, { threads: [{ id: 'lct_1', kind: 'group', seq: 1, unread: 0, lastReadSeq: 0, reads: {}, members: [], status: 'open' }], status: null });
    if (path.startsWith('/uploads')) return res(200, { id: 'lcf_9', name: 'voice.m4a', mime: 'audio/mp4', size: 4, kind: 'audio' });
    if (/\/threads\/lct_1\/events/.test(path)) {
      fresh++;
      const file = { id: 'lcf_1', name: 'voice.m4a', mime: 'audio/mp4', size: 4, kind: 'audio', url: `/partner/livechat/v1/files/lcf_1/${fresh}/sig/voice.m4a`, expiresAt: '2027-01-01T00:00:00Z' };
      return res(200, { seq: 1, events: [{ id: 'lce_1', threadId: 'lct_1', seq: 1, type: 'message', author: { kind: 'user', id: 'lcu_x', name: 'Sam' }, text: null, data: { files: [file] }, clientId: null, createdAt: new Date().toISOString(), editedAt: null, deletedAt: null }], hasMore: false });
    }
    if (init.method === 'POST' && path.endsWith('/messages')) return res(201, { id: 'lce_2', threadId: 'lct_1', seq: 2, type: 'message', author: { kind: 'user', id: 'lcu_me' }, text: null, data: null, clientId: JSON.parse(init.body).clientId, createdAt: new Date().toISOString() });
    return res(200, { ok: true });
  };
  const chat = new NexusChat({ baseUrl: 'https://api.test', sessionToken: async () => 'lcs_t', fetch, realtime: false, storage: new Map() });
  return { chat, calls };
}

test('sendVoice uploads bytes (React Native style) then sends the file', async () => {
  const { chat, calls } = chatServer();
  await chat.start();
  const p = await chat.sendVoice('lct_1', new Uint8Array([1, 2, 3, 4]));
  const up = calls.find((c) => c.path.startsWith('/uploads'));
  assert.equal(up.path, '/uploads?filename=voice.m4a');
  assert.equal(up.headers['content-type'], 'audio/mp4');
  assert.deepEqual([...up.body], [1, 2, 3, 4]);
  assert.deepEqual(p.fileIds, ['lcf_9']);
  chat.stop();
});

test('refreshFile renews an expired link; fileUrl is absolute; isAudio', async () => {
  const { chat } = chatServer();
  await chat.start();
  const [ev] = chat.messages('lct_1');
  const f = ev.data.files[0];
  assert.ok(isAudio(f));
  assert.equal(chat.fileUrl(f), `https://api.test${f.url}`);
  const renewed = await chat.refreshFile('lct_1', 'lce_1', 'lcf_1');
  assert.notEqual(renewed.url, f.url);
  assert.equal(await chat.refreshFile('lct_1', 'lce_nope', 'lcf_1'), null);
  chat.stop();
});

test('devices: register, unregister, and the API-key sign-out unlink', async () => {
  const { chat, calls } = chatServer();
  await chat.start();
  await chat.registerDevice({ token: 'fcm_tok_0123456789abcdef', platform: 'android' });
  assert.deepEqual(JSON.parse(calls.at(-1).body), { provider: 'fcm', platform: 'android', token: 'fcm_tok_0123456789abcdef' });
  assert.equal(calls.at(-1).path, '/me/devices');
  assert.equal(calls.at(-1).headers.authorization, 'Bearer lcs_t');
  await chat.unregisterDevice('fcm_tok_0123456789abcdef');
  assert.equal(calls.at(-1).path, '/me/devices/remove');
  // logout() unlinks a linked phone before signing out.
  await chat.registerDevice({ token: 'fcm_tok_second_0123456789', platform: 'ios' });
  const before = calls.length;
  await chat.logout();
  const after = calls.slice(before).map((c) => c.path);
  assert.deepEqual(after.slice(0, 2), ['/me/devices/remove', '/logout']);
  assert.equal(JSON.parse(calls[before].body).token, 'fcm_tok_second_0123456789');
  chat.stop();

  const r = recorder();
  await NexusChat.forgetDevice({ baseUrl: 'https://api.test/', apiKey: 'nxs_app', token: 'fcm_tok', fetch: r.fetch });
  assert.equal(r.calls[0].url, 'https://api.test/partner/livechat/v1/devices/remove');
  assert.equal(r.calls[0].headers['x-api-key'], 'nxs_app');
});

test('parseChatNotification turns a tapped push into the conversation to open', () => {
  const data = { type: 'livechat_message', thread_id: 'lct_1', kind: 'group', external_ref: 'order:91', event_id: 'lce_9', title: 'Order #91', body: 'Sara: On my way', cid: 'lc_lct_1' };
  const open = parseChatNotification(data);
  assert.equal(open.threadId, 'lct_1');
  assert.equal(open.externalRef, 'order:91');
  assert.equal(open.isSupport, false);
  assert.equal(chatNotificationKey('lct_1'), data.cid);
  assert.equal(parseChatNotification({ type: 'livechat_read', thread_id: 'lct_1' }).type, 'livechat_read');
  assert.equal(parseChatNotification({ nexus_campaign_id: 'c1' }), null);
  assert.equal(isChatNotification(undefined), false);
});

test('wav writes a valid 16-bit mono header', () => {
  const buf = wav(new Float32Array([0, 1, -1]), 16000);
  const v = new DataView(buf);
  assert.equal(String.fromCharCode(...new Uint8Array(buf, 0, 4)), 'RIFF');
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(buf.byteLength, 44 + 6);
  assert.equal(v.getInt16(46, true), 0x7fff);
});
