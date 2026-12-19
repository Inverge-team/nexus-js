/**
 * Nexus Live Chat for your server (Node, Next.js route handlers / server
 * components, any Node runtime) — signed-in identities, the website widget,
 * conversations between your users, and webhooks.
 *
 * ```ts
 * import { NexusLiveChat, verifyWebhook } from '@inverge/nexus/livechat';
 *
 * const chat = new NexusLiveChat({
 *   apiKey: process.env.NEXUS_API_KEY!,                         // a server key
 *   identitySecret: process.env.NEXUS_LIVE_CHAT_IDENTITY_SECRET, // Live Chat → Security & apps
 * });
 *
 * // A signed-in user on your website (Next.js layout, Express view, …):
 * const html = chat.widgetScript('lcw_…', { identity: chat.identity(user.id, { name: user.name }) });
 *
 * // Your app, through your API: a verified identity, or a ready session.
 * const identity = chat.identity(`client:${user.id}`, { name: user.name });
 * const { token } = await chat.session(`client:${user.id}`, { name: user.name });
 *
 * // A conversation between two of your users (one per order).
 * const thread = await chat.createThread('group', [`client:${order.clientId}`, `pilot:${order.pilotId}`],
 *   { externalRef: `order:${order.id}`, subject: `Order #${order.id}` });
 * await chat.post(thread.id, 'Your order is on its way');
 * ```
 *
 * Server-only, and a separate entry for that reason: the identity secret and a
 * key with "Live Chat — server access" can act as any user, so they must never
 * reach a browser or app bundle. Browsers and React Native use
 * `@inverge/nexus/chat` with what this hands them (`identity`, `token`).
 * Needs `node:crypto` (Node runtime — not the Edge runtime).
 *
 * Server calls THROW (`LiveChatError`, `code` from the server). Switched off
 * (`NEXUS_LIVE_CHAT_ENABLED=false`) they make no call and return `null`.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { beginRequest, pausedFor, recordResponse, suspendedMessage, suspensionKey } from '../suspension';
import { resolveSwitches } from '../switches';

export class LiveChatError extends Error {
  constructor(
    message: string,
    /** Server code (`not_found`, `validation_failed`, `server_access_required`, `billing_suspended`, …) — or `network` / `timeout`. */
    readonly code: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'LiveChatError';
  }
}

export interface LiveChatOptions {
  /** Your server's API key. Server calls need the "Live Chat — server access" grant on it (or on `serverKey`). */
  apiKey: string;
  /** Signs user ids (Live Chat → Security & apps). Default: `NEXUS_LIVE_CHAT_IDENTITY_SECRET`. */
  identitySecret?: string;
  /** A separate key with Live Chat server access, when it isn't `apiKey`. Default: `NEXUS_LIVE_CHAT_SERVER_KEY`. */
  serverKey?: string;
  baseUrl?: string;
  /** Retries on a network error, 429 or 5xx (only for calls that are safe to repeat). Default 2. */
  maxRetries?: number;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Custom fetch (tests, proxies). */
  fetch?: typeof fetch;
}

/** A member: your user id, or the id with a profile. */
export type LiveChatMember = string | { userId: string; name?: string; email?: string; phone?: string; avatarUrl?: string };

/** A verified identity for the widget or an app SDK. */
export interface LiveChatIdentity {
  userId: string;
  userHash: string;
  name?: string;
  email?: string;
  phone?: string;
  avatarUrl?: string;
}

export interface LiveChatThread {
  id: string;
  kind: 'direct' | 'group' | 'support';
  externalRef: string | null;
  subject: string | null;
  status: string;
  seq: number;
  lastMessageAt: string | null;
  members: Array<{ id: string; userId: string | null; name: string | null; lastReadSeq: number }>;
  metadata: Record<string, unknown> | null;
}

/** Event types Live Chat sends besides the generic `message.*` ones. */
export const WEBHOOK_EVENTS = ['livechat.message', 'livechat.thread_created', 'livechat.rated', 'livechat.chat_ended', 'livechat.user_blocked'] as const;

const WIDGET_KEY = /^lcw_[0-9a-z]{20}$/;
const env = (name: string): string | undefined => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;

/** Hex HMAC-SHA256 of `userId` with the identity secret — what Live Chat checks. */
export function userHash(secret: string, userId: string): string {
  if (!userId || userId.length > 128) throw new Error('userId must be 1–128 characters.');
  if (!secret) throw new Error('Live Chat identity secret missing. Create it under Live Chat → Security & apps and set NEXUS_LIVE_CHAT_IDENTITY_SECRET.');
  return createHmac('sha256', secret).update(userId, 'utf8').digest('hex');
}

/**
 * The website widget's embed code (before `</body>`). With `identity` the
 * visitor is signed in; without it they chat anonymously. Every value is
 * escaped, so a user's name can't break out of the script — in React use
 * `dangerouslySetInnerHTML` only with this function's output.
 */
export function widgetScript(
  widgetKey: string,
  opts: { identity?: LiveChatIdentity | null; locale?: string; attributes?: Record<string, string | number | boolean | null>; hidden?: boolean; baseUrl?: string } = {},
): string {
  if (!WIDGET_KEY.test(widgetKey)) throw new Error('That is not a Live Chat widget key (lcw_ followed by 20 letters and digits).');
  const settings: Record<string, unknown> = {};
  if (opts.identity) settings.identity = opts.identity;
  if (opts.locale) settings.locale = opts.locale;
  if (opts.attributes) settings.attributes = opts.attributes;
  if (opts.hidden) settings.hidden = true;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const src = esc(`${(opts.baseUrl ?? 'https://services.inverge.net').replace(/\/+$/, '')}/lc/widget.js`);
  let html = '';
  if (Object.keys(settings).length) {
    // \u-escape < > & ' so no value can close the <script> element.
    const json = JSON.stringify(settings).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/'/g, '\\u0027').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    html += `<script>window.NexusChatSettings = ${json};</script>\n`;
  }
  return `${html}<script src="${src}" data-widget="${esc(widgetKey)}" async></script>`;
}

export class LiveChatWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveChatWebhookError';
  }
}

/**
 * Verify a Live Chat webhook and return its event (`{id, type, channel,
 * created_at, data}` — dedupe on `id`). HMAC-SHA256 (hex) of
 * `"{timestamp}.{nonce}.{raw body}"` with the endpoint's `whsec_…` secret, in
 * `x-nexus-signature` / `x-nexus-timestamp` / `x-nexus-nonce`. Pass the RAW
 * body (Next.js: `await req.text()`; Express: `express.raw()`).
 * `seenNonce(nonce)` returning true rejects a replay.
 *
 * @throws LiveChatWebhookError
 */
export function verifyWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined> | Headers,
  secret: string,
  opts: { toleranceSeconds?: number; seenNonce?: (nonce: string) => boolean; now?: number } = {},
): Record<string, unknown> {
  if (!secret) throw new LiveChatWebhookError('Live Chat webhook: no signing secret configured');
  const get = (name: string): string => {
    if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? '';
    const h = headers as Record<string, string | string[] | undefined>;
    const key = Object.keys(h).find((k) => k.toLowerCase() === name);
    const v = key ? h[key] : undefined;
    return (Array.isArray(v) ? v[0] : v) ?? '';
  };
  const sig = get('x-nexus-signature');
  const ts = get('x-nexus-timestamp');
  const nonce = get('x-nexus-nonce');
  if (!sig || !ts || !nonce) throw new LiveChatWebhookError('Live Chat webhook: missing x-nexus-signature / x-nexus-timestamp / x-nexus-nonce');
  const tolerance = opts.toleranceSeconds ?? 300;
  if (!/^\d+$/.test(ts) || Math.abs((opts.now ?? Date.now() / 1000) - Number(ts)) > tolerance) {
    throw new LiveChatWebhookError(`Live Chat webhook: timestamp outside the ${tolerance}s tolerance`);
  }
  const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}.${nonce}.${rawBody}`).digest('hex'));
  const given = Buffer.from(sig.toLowerCase());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new LiveChatWebhookError('Live Chat webhook: signature mismatch');
  if (opts.seenNonce?.(nonce)) throw new LiveChatWebhookError('Live Chat webhook: nonce already used (replay)');
  const payload = JSON.parse(rawBody) as unknown;
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

function member(m: LiveChatMember): Record<string, string> {
  const x = typeof m === 'string' ? { userId: m } : m;
  if (!x.userId || x.userId.length > 128) throw new Error('Every member needs a userId of 1–128 characters.');
  const out: Record<string, string> = { userId: x.userId };
  for (const k of ['name', 'email', 'phone', 'avatarUrl'] as const) if (x[k]) out[k] = x[k]!;
  return out;
}

export class NexusLiveChat {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly secret: string;
  private readonly key: string;
  private readonly on: boolean;

  constructor(private readonly opts: LiveChatOptions) {
    if (!opts.apiKey) throw new Error('NexusLiveChat: apiKey is required');
    this.base = (opts.baseUrl ?? 'https://services.inverge.net').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.secret = opts.identitySecret ?? env('NEXUS_LIVE_CHAT_IDENTITY_SECRET') ?? '';
    this.key = opts.serverKey ?? env('NEXUS_LIVE_CHAT_SERVER_KEY') ?? opts.apiKey;
    this.on = resolveSwitches(undefined, undefined).enabled.live_chat;
  }

  // ── identity verification ───────────────────────────────────────────────

  /** The proof that `userId` is who your server says. */
  userHash(userId: string): string {
    return userHash(this.secret, userId);
  }

  /** A verified identity for the website widget or an app SDK (`ChatIdentity` in `@inverge/nexus/chat`). */
  identity(userId: string, profile: { name?: string; email?: string; phone?: string; avatarUrl?: string } = {}): LiveChatIdentity {
    const out: LiveChatIdentity = { userId, userHash: this.userHash(userId) };
    for (const k of ['name', 'email', 'phone', 'avatarUrl'] as const) if (profile[k]) out[k] = profile[k];
    return out;
  }

  /** The widget embed code from this client's base URL (see {@link widgetScript}). */
  widgetScript(widgetKey: string, opts: { identity?: LiveChatIdentity | null; locale?: string; attributes?: Record<string, string | number | boolean | null>; hidden?: boolean } = {}): string {
    return widgetScript(widgetKey, { ...opts, baseUrl: this.base });
  }

  // ── server access ───────────────────────────────────────────────────────

  /** A chat session for a user your server vouches for: give `token` to the app. */
  session(userId: string, profile: { name?: string; email?: string; phone?: string; avatarUrl?: string } = {}) {
    return this.call<{ token: string; expiresAt: string; user: Record<string, unknown> }>('POST', '/sessions', member({ userId, ...profile }), true);
  }

  /** A `direct` (2 members) or `group` (2–50) conversation; with `externalRef` creating it again returns the same one. */
  createThread(kind: 'direct' | 'group', members: LiveChatMember[], opts: { externalRef?: string; subject?: string; metadata?: Record<string, string | number | boolean | null> } = {}) {
    if (kind !== 'direct' && kind !== 'group') throw new Error("kind must be 'direct' or 'group'.");
    const body: Record<string, unknown> = { kind, members: members.map(member) };
    if (opts.externalRef !== undefined) body.externalRef = opts.externalRef;
    if (opts.subject !== undefined) body.subject = opts.subject;
    if (opts.metadata !== undefined) body.metadata = opts.metadata;
    return this.call<LiveChatThread>('POST', '/threads', body, opts.externalRef !== undefined);
  }

  /** The conversation between exactly these two users (the same one every time). */
  direct(a: LiveChatMember, b: LiveChatMember, opts: { externalRef?: string; subject?: string } = {}) {
    return this.createThread('direct', [a, b], opts);
  }

  thread(threadId: string) {
    return this.call<LiveChatThread>('GET', `/threads/${seg(threadId)}`, undefined, true);
  }

  /** Events in order (gap-free `seq`): `after` = what's new since, `before` = history. */
  events(threadId: string, q: { after?: number; before?: number; limit?: number } = {}) {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
    return this.call<{ seq: number; events: Array<Record<string, unknown>>; hasMore: boolean }>('GET', `/threads/${seg(threadId)}/events${qs ? `?${qs}` : ''}`, undefined, true);
  }

  /** Add someone to a group conversation (they see its history). */
  addMember(threadId: string, m: LiveChatMember) {
    return this.call<LiveChatThread>('POST', `/threads/${seg(threadId)}/members`, member(m), true);
  }

  async removeMember(threadId: string, userId: string): Promise<boolean> {
    return (await this.call<{ ok: boolean }>('DELETE', `/threads/${seg(threadId)}/members/${seg(userId)}`, undefined, true))?.ok === true;
  }

  /** Post from your system (or as a member with `asUserId`). `clientId` makes a retry safe. */
  post(threadId: string, text: string, opts: { clientId?: string; asUserId?: string; data?: Record<string, string | number | boolean | null> } = {}) {
    if (!text) throw new Error('post() needs text.');
    const body: Record<string, unknown> = { text, clientId: opts.clientId ?? `srv_${randomBytes(16).toString('hex')}` };
    if (opts.asUserId) body.asUserId = opts.asUserId;
    if (opts.data) body.data = opts.data;
    return this.call<Record<string, unknown>>('POST', `/threads/${seg(threadId)}/messages`, body, true);
  }

  /** Sign the user out of chat on every device. */
  async logout(userId: string): Promise<boolean> {
    return (await this.call<{ ok: boolean }>('POST', `/users/${seg(userId)}/logout`, {}, true))?.ok === true;
  }

  /** Erase the user's chat data (a deletion request). Irreversible. */
  async erase(userId: string): Promise<boolean> {
    return (await this.call<{ ok: boolean }>('DELETE', `/users/${seg(userId)}`, undefined, true))?.ok === true;
  }

  // ── internals ───────────────────────────────────────────────────────────

  private async call<T>(method: string, path: string, body: unknown, retryable: boolean): Promise<T | null> {
    if (!this.on) return null;
    const suspension = suspensionKey(this.base, this.key);
    if (!beginRequest(suspension, '/partner/livechat')) throw new LiveChatError(suspendedMessage(pausedFor(suspension)), 'billing_suspended', 402);
    const retries = retryable ? (this.opts.maxRetries ?? 2) : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, path, body, suspension);
      } catch (e) {
        const err = e as LiveChatError;
        const again = err.code === 'network' || err.code === 'timeout' || err.status === 429 || err.status >= 500;
        if (!again || attempt >= retries) throw err;
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
      }
    }
  }

  private async once<T>(method: string, path: string, body: unknown, suspension: string): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 15_000);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/partner/livechat/server${path}`, {
        method,
        headers: { 'x-api-key': this.key, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new LiveChatError(ctrl.signal.aborted ? 'Request timed out' : String(e), ctrl.signal.aborted ? 'timeout' : 'network', 0);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON */
    }
    const failure = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    recordResponse(suspension, '/partner/livechat', res.status, failure?.code, failure?.details);
    if (!res.ok) throw new LiveChatError(failure?.message ?? `HTTP ${res.status}`, failure?.code ?? `http_${res.status}`, res.status, failure?.details);
    return json as T;
  }
}

function seg(v: string): string {
  if (!v) throw new Error('A conversation / user id is required.');
  return encodeURIComponent(v);
}
