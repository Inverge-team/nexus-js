/**
 * Nexus Live Chat client — framework-free, browser + Node.
 *
 * Built to stay correct for months in an open tab:
 *   - every message you send goes through a persisted OUTBOX with a
 *     client-generated id; it is retried with backoff until the server has it,
 *     and the server dedupes by that id, so nothing is lost or sent twice
 *   - the socket is only a doorbell. On every (re)connect, when the tab
 *     becomes visible, when the network comes back and once a minute, the
 *     client re-syncs from the server's per-conversation sequence numbers and
 *     fills any gap — a dropped packet or a laptop asleep for a week can't
 *     lose a message
 *   - an expired or revoked session is renewed silently (same visitor, same
 *     history) without the user doing anything
 *
 * ```ts
 * const chat = new NexusChat({ baseUrl: 'https://services.inverge.net', widgetKey: 'lcw_…' });
 * chat.on('message', (m) => render(m));
 * await chat.start();
 * await chat.send('support', { text: 'Hi!' });
 * ```
 */

import type { Socket } from 'socket.io-client';

import type {
  ChatConnection,
  ChatEvent,
  ChatEventMap,
  ChatFile,
  ChatIdentity,
  ChatOptions,
  ChatStorage,
  ChatThread,
  ChatUser,
  PendingMessage,
  SessionInfo,
  TeamStatus,
  UploadedFile,
} from './types';

export class ChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'ChatError';
  }
  /** Network trouble, a server hiccup or a rate limit: trying again later can work. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

interface ThreadState {
  view: ChatThread;
  events: Map<string, ChatEvent>;
  lastSeq: number;
  hasOlder: boolean;
  /** The server's `unread` already counts every event up to this seq. */
  countedTo: number;
}

const RESYNC_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const RENEW_BELOW_MS = 20 * 86_400_000;

export class NexusChat {
  private readonly opts: Required<Pick<ChatOptions, 'baseUrl'>> & ChatOptions;
  private readonly storage: ChatStorage;
  private readonly storageKey: string;
  private readonly fetchFn: typeof fetch;

  private token: string | null = null;
  private identity: ChatIdentity | null;
  private session: SessionInfo | null = null;
  private socket: Socket | null = null;
  private readonly threads = new Map<string, ThreadState>();
  private outbox: PendingMessage[] = [];
  private flushing = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 1000;
  private syncing: Promise<void> | null = null;
  private resyncTimer: ReturnType<typeof setInterval> | null = null;
  private booting: Promise<void> | null = null;
  private connection: ChatConnection = 'idle';
  private stopped = false;
  private readonly listeners = new Map<keyof ChatEventMap, Set<(arg: never) => void>>();
  private readonly cleanups: Array<() => void> = [];

  constructor(opts: ChatOptions) {
    if (!opts.widgetKey && !opts.apiKey && !opts.sessionToken) {
      throw new Error('NexusChat: pass widgetKey (website), apiKey (app) or sessionToken (minted by your server).');
    }
    this.opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, '') };
    this.identity = opts.identity ?? null;
    this.storage = opts.storage ?? defaultStorage();
    this.storageKey = opts.storageKey ?? `nexus.chat.${opts.widgetKey ?? 'app'}`;
    const f = opts.fetch ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!f) throw new Error('NexusChat: no fetch available — pass opts.fetch.');
    this.fetchFn = f;
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /** Sign in (or resume), connect, and load conversations. Safe to call again. */
  async start(): Promise<SessionInfo> {
    this.stopped = false;
    this.restore();
    await this.boot();
    if (this.opts.realtime !== false) void this.connectSocket();
    this.watchEnvironment();
    await this.sync().catch((e: unknown) => this.emit('error', e as Error));
    void this.flush();
    return this.session!;
  }

  /** Disconnect and stop background work. Pending messages stay in storage. */
  stop(): void {
    if (this.viewingId !== null) this.viewing(null);
    this.stopped = true;
    this.socket?.close();
    this.socket = null;
    if (this.resyncTimer) clearInterval(this.resyncTimer);
    this.resyncTimer = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const c of this.cleanups.splice(0)) c();
    this.setConnection('idle');
  }

  /** Switch to a verified user (secure mode: userHash from your server). Their history loads. */
  async identify(identity: ChatIdentity): Promise<SessionInfo> {
    this.identity = identity;
    await this.boot(true);
    this.reconnectSocket();
    this.threads.clear();
    await this.sync();
    return this.session!;
  }

  /** Sign out everywhere: the token dies on the server; a fresh anonymous session starts. */
  async logout(): Promise<void> {
    // This phone stops getting the user's messages.
    if (this.linkedToken) await this.unregisterDevice(this.linkedToken).catch(() => undefined);
    await this.request('POST', '/logout').catch(() => undefined);
    this.identity = null;
    this.token = null;
    this.outbox = [];
    this.threads.clear();
    this.persist();
    await this.boot(true);
    this.reconnectSocket();
    await this.sync();
  }

  get user(): ChatUser | null {
    return this.session?.user ?? null;
  }
  get widget() {
    return this.session?.widget ?? null;
  }
  get status(): TeamStatus | null {
    return this.session?.status ?? null;
  }
  get connectionState(): ChatConnection {
    return this.connection;
  }

  // ── events ────────────────────────────────────────────────────────────────

  on<K extends keyof ChatEventMap>(event: K, cb: (arg: ChatEventMap[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(cb as (arg: never) => void);
    return () => set!.delete(cb as (arg: never) => void);
  }

  private emit<K extends keyof ChatEventMap>(event: K, arg: ChatEventMap[K]): void {
    for (const cb of this.listeners.get(event) ?? []) {
      try {
        (cb as (a: ChatEventMap[K]) => void)(arg);
      } catch (e) {
        if (event !== 'error') this.emit('error', e as Error);
      }
    }
  }

  // ── reading ───────────────────────────────────────────────────────────────

  /** Conversations, newest first. */
  get conversations(): ChatThread[] {
    return [...this.threads.values()].map((t) => t.view).sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''));
  }

  /** The visitor's conversation with the team, once it exists. */
  get supportThread(): ChatThread | null {
    return this.conversations.find((t) => t.kind === 'support') ?? null;
  }

  /** Loaded messages of a conversation in order, plus messages still being sent. */
  messages(threadId: string): Array<ChatEvent | PendingMessage> {
    const t = this.threads.get(threadId);
    const done = t ? [...t.events.values()].filter((e) => e.type === 'message' || e.type === 'system' || e.type === 'rating').sort((a, b) => a.seq - b.seq) : [];
    const pending = this.outbox.filter((p) => p.threadId === threadId || (threadId === this.supportThread?.id && p.threadId === 'support'));
    return [...done, ...pending];
  }

  hasOlder(threadId: string): boolean {
    return this.threads.get(threadId)?.hasOlder ?? false;
  }

  /** Load the page before the oldest loaded message. */
  async loadOlder(threadId: string, limit = 50): Promise<number> {
    const t = this.threads.get(threadId);
    if (!t) return 0;
    const oldest = Math.min(...[...t.events.values()].map((e) => e.seq), t.lastSeq + 1);
    const r = await this.request<{ events: ChatEvent[]; hasMore: boolean }>('GET', `/threads/${enc(threadId)}/events?before=${oldest}&limit=${limit}`);
    for (const e of r.events) t.events.set(e.id, e);
    t.hasOlder = r.hasMore;
    this.emit('history', { threadId, count: r.events.length });
    return r.events.length;
  }

  // ── writing ───────────────────────────────────────────────────────────────

  /**
   * Send a message. Returns at once with the pending message; delivery is
   * retried in the background until the server confirms it (`message` event).
   * `threadId` = a conversation id, or `'support'` to write to the team.
   */
  send(threadId: string, input: { text?: string; fileIds?: string[]; replyTo?: string }): PendingMessage {
    const text = input.text?.trim() || undefined;
    if (!text && !input.fileIds?.length) throw new Error('NexusChat.send: text or fileIds is required.');
    const p: PendingMessage = {
      clientId: newClientId(),
      threadId,
      text: text ?? null,
      fileIds: input.fileIds ?? [],
      replyTo: input.replyTo ?? null,
      createdAt: new Date().toISOString(),
      state: 'sending',
      error: null,
    };
    this.outbox.push(p);
    this.persist();
    this.emit('pending', p);
    void this.flush();
    return p;
  }

  /** Try a failed message again. */
  retry(clientId: string): void {
    const p = this.outbox.find((x) => x.clientId === clientId);
    if (!p) return;
    p.state = 'sending';
    p.error = null;
    this.backoff = 1000;
    this.persist();
    this.emit('pending', p);
    void this.flush();
  }

  /** Drop a message that could not be sent. */
  discard(clientId: string): void {
    this.outbox = this.outbox.filter((x) => x.clientId !== clientId);
    this.persist();
    this.emit('discarded', { clientId });
  }

  /** Upload a file (≤ 10 MB); send its id with `send(…, { fileIds })`. */
  /** Upload a file (a Blob, or bytes in React Native / Node); send its `id` in `fileIds`. */
  async upload(file: Blob | Uint8Array | ArrayBuffer, name: string, contentType?: string): Promise<UploadedFile> {
    const type = contentType ?? ((file as Blob).type || 'application/octet-stream');
    return this.request<UploadedFile>('POST', `/uploads?filename=${encodeURIComponent(name)}`, file, type);
  }

  /**
   * Send a voice message: uploaded now (this throws if that fails), then
   * delivered like any message. AAC `.m4a` plays everywhere — iOS, Android,
   * browsers and the team's inbox; {@link recordVoice} records a playable one
   * in a browser. React Native: pass the bytes your recorder wrote.
   */
  async sendVoice(threadId: string, audio: Blob | Uint8Array | ArrayBuffer, opts: { fileName?: string; contentType?: string } = {}): Promise<PendingMessage> {
    const fileName = opts.fileName ?? 'voice.m4a';
    const contentType = opts.contentType ?? ((audio as Blob).type || 'audio/mp4');
    const uploaded = await this.upload(audio, fileName, contentType);
    return this.send(threadId, { fileIds: [uploaded.id] });
  }

  /** The full URL of a file in a message (signed, valid until `file.expiresAt`). */
  fileUrl(file: ChatFile): string {
    return `${this.opts.baseUrl}${file.url}`;
  }

  /**
   * The file of message `eventId` with a freshly signed link — links expire
   * about an hour after they were issued. Null if the message or file is gone.
   */
  async refreshFile(threadId: string, eventId: string, fileId: string): Promise<ChatFile | null> {
    const t = this.threads.get(threadId);
    const ev = t?.events.get(eventId);
    if (!t || !ev) return null;
    const r = await this.request<{ events: ChatEvent[] }>('GET', `/threads/${encodeURIComponent(threadId)}/events?after=${ev.seq - 1}&limit=1`);
    for (const fresh of r.events) {
      t.events.set(fresh.id, fresh);
      if (fresh.id === eventId) return fresh.data?.files?.find((f) => f.id === fileId) ?? null;
    }
    return null;
  }

  // ── notifications (React Native / mobile) ─────────────────────────────────

  private viewingId: string | null = null;

  /**
   * The conversation on screen (`null`: none, or the app/tab is in the
   * background). Its messages don't notify this user's phones while it's
   * open. Call it when a chat screen appears and disappears; it is repeated
   * for you while connected.
   */
  viewing(threadId: string | null): void {
    this.viewingId = threadId;
    this.emitViewing();
  }

  private emitViewing(): void {
    if (this.socket?.connected) this.socket.emit('view', { threadId: this.viewingId });
  }

  /**
   * Message notifications on this phone: link its push token to the signed-in
   * chat user (call again when the token changes — e.g. `messaging().onTokenRefresh`).
   * One token belongs to one chat user: the last one linked on that phone.
   */
  async registerDevice(device: { token: string; platform: 'android' | 'ios'; provider?: 'fcm' | 'apns' | 'hms' }): Promise<void> {
    await this.request('POST', '/me/devices', { provider: device.provider ?? 'fcm', platform: device.platform, token: device.token });
    this.linkedToken = device.token;
  }

  /** Stop this phone's notifications for the signed-in chat user. */
  async unregisterDevice(token: string): Promise<void> {
    await this.request('POST', '/me/devices/remove', { token });
    if (this.linkedToken === token) this.linkedToken = null;
  }

  private linkedToken: string | null = null;

  /**
   * The app signed its user out: this phone stops getting anyone's chat
   * notifications — no chat session needed, just the app's API key.
   */
  static async forgetDevice(opts: { baseUrl: string; apiKey: string; token: string; fetch?: typeof fetch }): Promise<void> {
    const f = opts.fetch ?? fetch.bind(globalThis);
    const res = await f(`${opts.baseUrl.replace(/\/+$/, '')}/partner/livechat/v1/devices/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': opts.apiKey },
      body: JSON.stringify({ token: opts.token }),
    });
    if (!res.ok) throw new ChatError(`HTTP ${res.status}`, res.status, null);
  }

  async markRead(threadId: string): Promise<void> {
    const t = this.threads.get(threadId);
    if (!t || t.view.lastReadSeq >= t.lastSeq) return;
    const seq = t.lastSeq;
    t.view = { ...t.view, lastReadSeq: seq, unread: 0 };
    this.emit('thread', t.view);
    await this.request('POST', `/threads/${enc(threadId)}/read`, { seq }).catch(() => undefined);
  }

  /** Typing indicator (call on input; it is throttled here). `draft` only reaches agents if sneak peek is on. */
  typing(threadId: string, typing: boolean, draft?: string): void {
    const now = Date.now();
    if (typing && now - (this.lastTyping.get(threadId) ?? 0) < 2500 && draft === undefined) return;
    this.lastTyping.set(threadId, typing ? now : 0);
    if (this.socket?.connected) this.socket.emit('typing', { threadId, typing, draft });
    else void this.request('POST', `/threads/${enc(threadId)}/typing`, { typing, draft }).catch(() => undefined);
  }
  private readonly lastTyping = new Map<string, number>();

  async edit(threadId: string, eventId: string, text: string): Promise<void> {
    await this.request('PATCH', `/threads/${enc(threadId)}/messages/${enc(eventId)}`, { text });
  }

  async delete(threadId: string, eventId: string): Promise<void> {
    await this.request('DELETE', `/threads/${enc(threadId)}/messages/${enc(eventId)}`);
  }

  async rate(threadId: string, rating: 1 | 2 | 3 | 4 | 5, comment?: string): Promise<void> {
    await this.request('POST', `/threads/${enc(threadId)}/rating`, { rating, comment });
  }

  async endChat(threadId: string): Promise<void> {
    await this.request('POST', `/threads/${enc(threadId)}/end`);
  }

  async emailTranscript(threadId: string, email?: string): Promise<void> {
    await this.request('POST', `/threads/${enc(threadId)}/transcript`, email ? { email } : {});
  }

  /** Start (or open) a direct conversation with another signed-in user of your app. */
  async openDirect(userId: string): Promise<ChatThread> {
    const view = await this.request<ChatThread>('POST', '/threads/direct', { userId });
    this.upsertThread(view);
    await this.catchUp(view.id);
    return this.threads.get(view.id)!.view;
  }

  async block(userId: string, blocked = true): Promise<void> {
    await this.request(blocked ? 'POST' : 'DELETE', `/users/${enc(userId)}/block`);
  }

  async mute(threadId: string, muted = true): Promise<void> {
    await this.request('POST', `/threads/${enc(threadId)}/mute`, { muted });
  }

  async leave(threadId: string): Promise<void> {
    await this.request('POST', `/threads/${enc(threadId)}/leave`);
    this.threads.delete(threadId);
  }

  /** Name/email/phone (anonymous visitors), custom attributes and tags. */
  async updateProfile(patch: { name?: string; email?: string; phone?: string; attributes?: Record<string, string | number | boolean | null>; tags?: string[] }): Promise<ChatUser> {
    const u = await this.request<ChatUser>('PATCH', '/me', patch);
    if (this.session) this.session = { ...this.session, user: u };
    return u;
  }

  /** A custom event shown to agents on the visitor's conversation. */
  async track(name: string, metadata?: Record<string, string | number | boolean>): Promise<void> {
    await this.request('POST', '/me/events', { name, metadata });
  }

  /** Tell agents which page the visitor is on (the widget does this for you). */
  pageview(page: { url: string; title?: string; referrer?: string }): void {
    if (this.socket?.connected) this.socket.emit('page', page);
    else void this.request('POST', '/me/pageview', page).catch(() => undefined);
  }

  /** Ask the server to post a configured trigger message (widget triggers). */
  async fireTrigger(triggerId: string): Promise<void> {
    await this.request('POST', '/support/trigger', { triggerId });
  }

  /** Erase this user's chat data on the server (right to erasure). */
  async eraseMyData(): Promise<void> {
    await this.request('DELETE', '/me');
    this.token = null;
    this.outbox = [];
    this.threads.clear();
    this.persist();
    this.stop();
  }

  // ── session ───────────────────────────────────────────────────────────────

  private boot(_force = false): Promise<void> {
    if (this.booting) return this.booting;
    this.booting = (async () => {
      try {
        if (this.opts.sessionToken) {
          const t = typeof this.opts.sessionToken === 'function' ? await this.opts.sessionToken() : this.opts.sessionToken;
          this.token = t;
          const s = await this.rawRequest<{ user: ChatUser; threads: ChatThread[]; status: TeamStatus | null }>('GET', '/sync', undefined, undefined, t);
          this.session = { token: t, expiresAt: null, user: s.user ?? this.session?.user ?? null, widget: null, status: s.status };
        } else {
          // The stored token is always offered: the server keeps the same visitor, or
          // (with a verified identity) lets an anonymous visitor adopt their chat.
          const body = { widgetKey: this.opts.widgetKey, token: this.token ?? undefined, identity: this.identity ?? undefined, locale: this.opts.locale };
          const path = this.opts.apiKey ? '/app-session' : '/session';
          const s = await this.rawRequest<SessionInfo>('POST', path, stripUndefined(body), undefined, null);
          this.session = s;
          this.token = s.token;
        }
        this.persist();
        this.emit('session', this.session!);
      } finally {
        this.booting = null;
      }
    })();
    return this.booting;
  }

  // ── sync ──────────────────────────────────────────────────────────────────

  /** Bring every conversation up to date. Concurrent calls share one run. */
  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      try {
        const s = await this.request<{ user?: ChatUser; threads: ChatThread[]; status: TeamStatus | null }>('GET', '/sync');
        if (s.user && this.session) this.session = { ...this.session, user: s.user };
        if (this.session && s.status !== this.session.status) {
          this.session = { ...this.session, status: s.status };
          this.emit('status', s.status);
        }
        for (const view of s.threads) {
          const known = this.threads.get(view.id);
          this.upsertThread(view);
          if (!known) await this.loadLatest(view.id);
          else if (view.seq > known.lastSeq) await this.catchUp(view.id);
        }
        this.emit('synced', { threads: s.threads.length });
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private upsertThread(view: ChatThread): void {
    const t = this.threads.get(view.id);
    if (t) {
      // Keep our own lastSeq: the view's seq may be ahead until catch-up runs.
      t.view = view;
      t.countedTo = view.seq;
    } else {
      this.threads.set(view.id, { view, events: new Map(), lastSeq: 0, hasOlder: false, countedTo: view.seq });
    }
    this.emit('thread', view);
  }

  private async loadLatest(threadId: string): Promise<void> {
    const t = this.threads.get(threadId)!;
    const r = await this.request<{ seq: number; events: ChatEvent[]; hasMore: boolean }>('GET', `/threads/${enc(threadId)}/events?limit=50`);
    for (const e of r.events) t.events.set(e.id, e);
    t.hasOlder = r.hasMore;
    t.lastSeq = Math.max(t.lastSeq, ...r.events.map((e) => e.seq), r.events.length ? 0 : r.seq);
    // Anything appended after the page was read is fetched by catch-up.
    if (r.seq > t.lastSeq) await this.catchUp(threadId);
    this.emit('history', { threadId, count: r.events.length });
  }

  /** Fetch every event after our last one, in pages, in order. */
  private async catchUp(threadId: string): Promise<void> {
    const t = this.threads.get(threadId);
    if (!t) return;
    for (let guard = 0; guard < 100; guard++) {
      const r = await this.request<{ seq: number; events: ChatEvent[]; hasMore: boolean }>('GET', `/threads/${enc(threadId)}/events?after=${t.lastSeq}&limit=200`);
      for (const e of r.events) this.apply(t, e);
      if (!r.hasMore || !r.events.length) break;
    }
  }

  /** Apply one log event in order. Duplicates are ignored; edits/deletes rewrite their target. */
  private apply(t: ThreadState, e: ChatEvent): void {
    if (e.seq <= t.lastSeq && t.events.has(e.id)) return;
    t.lastSeq = Math.max(t.lastSeq, e.seq);
    const target = (e.data as { target?: string } | null)?.target;
    if (e.type === 'edit' && target) {
      const m = t.events.get(target);
      if (m) {
        const edited = { ...m, text: e.text, editedAt: e.createdAt };
        t.events.set(target, edited);
        this.emit('updated', edited);
      }
      return;
    }
    if (e.type === 'delete' && target) {
      const m = t.events.get(target);
      if (m) {
        const gone = { ...m, text: null, data: null, deletedAt: e.createdAt };
        t.events.set(target, gone);
        this.emit('updated', gone);
      }
      return;
    }
    t.events.set(e.id, e);
    // Our own message came back: it is no longer pending.
    if (e.clientId && e.author.kind === 'user' && e.author.id === this.user?.id) {
      const before = this.outbox.length;
      this.outbox = this.outbox.filter((p) => p.clientId !== e.clientId);
      if (this.outbox.length !== before) this.persist();
    }
    const mine = e.author.kind === 'user' && e.author.id === this.user?.id;
    // Count it unless the server's figure (from the last sync) already includes it.
    if (e.type === 'message' && !mine) t.view = { ...t.view, unread: t.view.unread + (e.seq > t.countedTo ? 1 : 0), lastMessageAt: e.createdAt, seq: Math.max(t.view.seq, e.seq) };
    else t.view = { ...t.view, lastMessageAt: e.type === 'message' ? e.createdAt : t.view.lastMessageAt, seq: Math.max(t.view.seq, e.seq) };
    if (e.type === 'system' && (e.data as { code?: string } | null)?.code === 'chat_ended') t.view = { ...t.view, status: 'ended' };
    this.emit('message', e);
    this.emit('thread', t.view);
  }

  // ── outbox ────────────────────────────────────────────────────────────────

  private async flush(): Promise<void> {
    if (this.flushing || this.stopped) return;
    this.flushing = true;
    const done = new Set<string>();
    try {
      // One at a time, oldest first — and keep going until nothing is waiting,
      // including messages queued while this loop was running.
      for (;;) {
        const p = this.outbox.find((x) => x.state === 'sending' && !done.has(x.clientId));
        if (!p) break;
        done.add(p.clientId);
        try {
          const ev = await this.request<ChatEvent>('POST', `/threads/${enc(p.threadId)}/messages`, stripUndefined({ text: p.text ?? undefined, fileIds: p.fileIds.length ? p.fileIds : undefined, clientId: p.clientId, replyTo: p.replyTo ?? undefined }));
          this.outbox = this.outbox.filter((x) => x.clientId !== p.clientId);
          this.persist();
          let t = this.threads.get(ev.threadId);
          if (!t) {
            await this.sync().catch(() => undefined);
            t = this.threads.get(ev.threadId);
          }
          if (t) {
            if (ev.seq === t.lastSeq + 1) this.apply(t, ev);
            else await this.catchUp(ev.threadId).catch(() => undefined);
          }
          this.emit('sent', { clientId: p.clientId, event: ev });
          this.backoff = 1000;
        } catch (e) {
          const err = e as ChatError;
          if (err.retryable) {
            this.scheduleFlush(err.retryAfter ? err.retryAfter * 1000 : this.backoff);
            this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
            return;
          }
          p.state = 'failed';
          p.error = err.message;
          this.persist();
          this.emit('failed', p);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private scheduleFlush(ms: number): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, ms);
  }

  // ── socket ────────────────────────────────────────────────────────────────

  private async connectSocket(): Promise<void> {
    let io: typeof import('socket.io-client').io;
    try {
      io = this.opts.io ?? (await import('socket.io-client')).io;
    } catch {
      // Without socket.io-client the client still works: it polls (see watchEnvironment).
      this.setConnection('polling');
      return;
    }
    if (this.stopped || this.socket) return;
    this.setConnection('connecting');
    const socket = io(`${this.opts.baseUrl}/livechat`, {
      auth: (cb) => cb({ token: this.token }),
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15_000,
      randomizationFactor: 0.5,
      timeout: 20_000,
    });
    this.socket = socket;
    socket.on('ready', () => {
      this.setConnection('connected');
      this.emitViewing();
      void this.sync().catch(() => undefined);
      void this.flush();
    });
    socket.on('disconnect', (reason) => {
      this.setConnection('reconnecting');
      // A server-side disconnect is not retried by socket.io itself.
      if (reason === 'io server disconnect' && !this.stopped) void this.renewAndReconnect();
    });
    socket.on('connect_error', (err: Error & { data?: unknown }) => {
      this.setConnection('reconnecting');
      if (/token|revoked|widget_gone|unauthorized/.test(err.message)) void this.renewAndReconnect();
    });
    socket.on('revoked', () => void this.renewAndReconnect());
    socket.on('event', (e: ChatEvent) => {
      const t = this.threads.get(e.threadId);
      if (!t) return void this.sync().catch(() => undefined);
      if (e.seq === t.lastSeq + 1) this.apply(t, e);
      else if (e.seq > t.lastSeq + 1) void this.catchUp(e.threadId).catch(() => undefined);
    });
    socket.on('thread', () => {
      socket.emit('rejoin');
      void this.sync().catch(() => undefined);
    });
    socket.on('typing', (p: ChatEventMap['typing']) => this.emit('typing', p));
    socket.on('read', (p: ChatEventMap['read']) => {
      const t = this.threads.get(p.threadId);
      if (t && t.view.kind === 'support' && p.team) t.view = { ...t.view, reads: { team: p.seq } };
      else if (t && p.userId) t.view = { ...t.view, reads: { ...t.view.reads, [p.userId]: p.seq } };
      if (t) this.emit('thread', t.view);
      this.emit('read', p);
    });
  }

  private renewing: Promise<void> | null = null;
  private renewAndReconnect(): Promise<void> {
    if (this.renewing) return this.renewing;
    this.renewing = (async () => {
      try {
        await this.boot();
        this.reconnectSocket();
      } catch (e) {
        this.emit('error', e as Error);
        // Try again later — never give up on an open tab.
        setTimeout(() => void this.renewAndReconnect(), 15_000);
      } finally {
        this.renewing = null;
      }
    })();
    return this.renewing;
  }

  /**
   * Sessions last 30 days and the server re-issues one when < 20 days remain,
   * so asking now and then keeps a tab that stays open for months on the SAME
   * visitor — it never falls off the end and comes back as a stranger.
   */
  private renewIfAging(): void {
    const exp = this.session?.expiresAt ? Date.parse(this.session.expiresAt) : NaN;
    if (this.opts.sessionToken || Number.isNaN(exp) || exp - Date.now() > RENEW_BELOW_MS || this.booting) return;
    void this.boot().catch((e: unknown) => this.emit('error', e as Error));
  }

  private reconnectSocket(): void {
    if (!this.socket) return;
    this.socket.disconnect();
    this.socket.connect();
  }

  private setConnection(c: ChatConnection): void {
    if (c === this.connection) return;
    this.connection = c;
    this.emit('connection', c);
  }

  /** Re-sync on visibility, on network return, and every minute as a safety net. */
  private watchEnvironment(): void {
    if (this.resyncTimer) return;
    this.resyncTimer = setInterval(() => {
      this.renewIfAging();
      // The server forgets what's on screen after two minutes: repeat it.
      this.emitViewing();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void this.sync().catch(() => undefined);
      void this.flush();
    }, this.connection === 'polling' ? 10_000 : RESYNC_MS);
    if (typeof window !== 'undefined') {
      const wake = () => {
        this.renewIfAging();
        void this.sync().catch(() => undefined);
        this.backoff = 1000;
        void this.flush();
        if (this.socket && !this.socket.connected) this.socket.connect();
      };
      const onVis = () => document.visibilityState === 'visible' && wake();
      window.addEventListener('online', wake);
      document.addEventListener('visibilitychange', onVis);
      this.cleanups.push(() => window.removeEventListener('online', wake), () => document.removeEventListener('visibilitychange', onVis));
    }
  }

  // ── transport ─────────────────────────────────────────────────────────────

  /** Authenticated request; renews the session once on an expired/revoked token. */
  private async request<T = unknown>(method: string, path: string, body?: unknown, contentType?: string): Promise<T> {
    if (!this.token) await this.boot();
    try {
      return await this.rawRequest<T>(method, path, body, contentType, this.token);
    } catch (e) {
      const err = e as ChatError;
      if (err.status === 401 && !this.opts.sessionToken) {
        await this.boot();
        return this.rawRequest<T>(method, path, body, contentType, this.token);
      }
      if (err.status === 401 && typeof this.opts.sessionToken === 'function') {
        await this.boot();
        return this.rawRequest<T>(method, path, body, contentType, this.token);
      }
      throw err;
    }
  }

  private async rawRequest<T>(method: string, path: string, body: unknown, contentType: string | undefined, token: string | null): Promise<T> {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (this.opts.apiKey && (path === '/app-session')) headers['x-api-key'] = this.opts.apiKey;
    let payload: BodyInit | undefined;
    if ((typeof Blob !== 'undefined' && body instanceof Blob) || body instanceof Uint8Array || body instanceof ArrayBuffer) {
      // Raw bytes (uploads): a browser Blob, or a Uint8Array / ArrayBuffer (React Native, Node).
      payload = body as BodyInit;
      headers['content-type'] = contentType ?? ((body as Blob).type || 'application/octet-stream');
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    let res: Response;
    try {
      res = await this.fetchFn(`${this.opts.baseUrl}/partner/livechat/v1${path}`, { method, headers, body: payload });
    } catch (e) {
      throw new ChatError(`Network error: ${(e as Error).message}`, 0, 'network');
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const err = (json as { error?: { message?: string; code?: string; details?: { retryAfter?: number } }; message?: string } | null) ?? null;
      throw new ChatError(err?.error?.message ?? err?.message ?? `HTTP ${res.status}`, res.status, err?.error?.code ?? null, err?.error?.details?.retryAfter ?? null);
    }
    return json as T;
  }

  // ── storage ───────────────────────────────────────────────────────────────

  private restore(): void {
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const s = JSON.parse(raw) as { token?: string; outbox?: PendingMessage[] };
      if (!this.opts.sessionToken && typeof s.token === 'string') this.token = s.token;
      if (Array.isArray(s.outbox)) this.outbox = s.outbox.filter((p) => p && typeof p.clientId === 'string').map((p) => ({ ...p, state: 'sending' as const }));
    } catch {
      /* corrupt or blocked storage: start clean */
    }
  }

  private persist(): void {
    try {
      this.storage.setItem(this.storageKey, JSON.stringify({ token: this.opts.sessionToken ? undefined : this.token, outbox: this.outbox.slice(-100) }));
    } catch {
      /* storage full or blocked: the in-memory copy still works */
    }
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function newClientId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, '');
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function stripUndefined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function defaultStorage(): ChatStorage {
  try {
    if (typeof localStorage !== 'undefined') {
      const k = '__nexus_chat_probe';
      localStorage.setItem(k, '1');
      localStorage.removeItem(k);
      return localStorage;
    }
  } catch {
    /* blocked (private mode, sandbox) */
  }
  const mem = new Map<string, string>();
  return { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
}
