# Changelog

## 1.16.0
- **Live Chat links** — `chatLinkParts(text)` from `@inverge/nexus/chat` splits
  message text into plain runs and links (`https://…`, `www.…`, bare domains,
  emails → `mailto:`; only http/https/mailto, no credentials, trailing
  punctuation left out) — the rule the website widget and the Flutter SDK use.
  `WidgetConfig.clickableLinks` (off unless the widget's settings turn it on).

## 1.15.0
- **Live Chat on the server** — new entry `@inverge/nexus/livechat` (Node,
  Next.js server code): `NexusLiveChat` with `identity()` / `userHash()` for
  signed-in users, `widgetScript()` (every value escaped), and — with an API
  key granted Live Chat server access — `session`, `createThread` / `direct`,
  `thread`, `events`, `addMember` / `removeMember`, `post`, `logout`, `erase`;
  `verifyWebhook()` (plain or fetch `Headers`, replay check). Server-only by
  design: the identity secret never reaches a browser bundle.
- **Voice messages** (`@inverge/nexus/chat`): `chat.sendVoice(threadId, audio)`
  (a Blob, or bytes from React Native), `chat.refreshFile()` for expired links,
  `chat.fileUrl()`, `isAudio()`, and `recordVoice()` for browsers (records
  audio every phone can play: MP4/AAC or WAV, never Ogg/WebM).
- **Phone notifications**: `chat.registerDevice({ token, platform })` /
  `unregisterDevice()`, `NexusChat.forgetDevice()` on app sign-out,
  `chat.viewing(threadId)` (no notifications for the conversation on screen),
  and `parseChatNotification(data)` / `chatNotificationKey()` to show and route
  them.
- `chat.upload()` takes bytes (`Uint8Array` / `ArrayBuffer`) as well as Blobs.
- `NEXUS_LIVE_CHAT_ENABLED` switch.

## 1.14.0

- **Live Chat** — `nexus.chat()` (or `NexusChat` from `@inverge/nexus/chat`):
  support chat with your team and conversations between your users, for your
  own chat UI. Sends survive reloads and lost connections (persisted outbox,
  each message sent exactly once), conversations sync without gaps, updates
  arrive live, and the session renews itself. Pass `identity` with the
  `userHash` from your server for a signed-in user; without it the chat is
  anonymous.

## 1.13.0

- **Messaging forwards your end user's IP** for the per-IP rate limit, on
  `verifications.start()` and on `send({ messageClass: 'otp' })` (other sends
  never carry it by themselves). Bind it per request with `clientIpMiddleware()`
  (Express) or `runWithClientIp(req.ip, next)` (Fastify, Koa). For queued work,
  carry `currentClientIp()` with the job and wrap the work in `runWithClientIp()`.
  Private and proxy addresses are never sent. `clientIp` on `StartVerification`
  overrides it; `forwardClientIp: false` or `NEXUS_FORWARD_CLIENT_IP=false`
  turns it off.

## 1.12.0

- **Live Activities are delivered asynchronously.** `start` / `update` / `end`
  are accepted at once (HTTP 202) and Nexus delivers them in the background —
  with per-push timeouts, retries and strict order per activity — so a call
  never waits on Apple or Google (and no longer times out when they're slow).
  They now return `{ accepted, jobId, activityId, status }` instead of the device
  counts; the new `liveActivities.job(jobId)` returns the outcome (`status`,
  `attempts`, `result: { ios, android, … }`, `lastError`). New types
  `LiveActivityJob`, `LiveActivityDelivery`, `LiveActivityJobStatus`.
- A repeated `start` for an activity a user already has now updates it instead
  of starting a second one, so retrying a start is safe.

## 1.11.0

- **Billing suspension stops all calls.** After one `402 billing_suspended`, the
  SDK sends nothing for the pause the API asks for (`details.retryAfterSeconds`,
  default 5 minutes): telemetry is dropped and calls return `null` (DocStore and
  Push Auth throw a `billing_suspended` error) without a request. When the pause
  ends one probe goes out; a refusal starts a new pause, success resumes. The
  pause is shared by every client in the process and, in a browser, across page
  loads (localStorage). The realtime socket stops reconnecting and retries when
  the pause ends. `resetBillingSuspension()` lifts it at once.
- A `402 insufficient_balance` (empty Messaging wallet) is not a suspension, and
  Messaging is never paused.

## 1.9.0

- **Scheduled push**: `sendAt(at)` on the push builder (a `Date`, epoch ms or an
  ISO-8601 string with an offset; `null` clears it), `schedule(at)` shorthand,
  `name(label)`, and `push.schedule(ids, message, at)`. `push.scheduled(id)` and
  `push.cancelScheduled(id)` check on or cancel one. New type `PushScheduledSend`.
- **`when()` / `unless()`** on the push builder (Laravel-style) to branch without
  leaving the chain; a function value is evaluated lazily.
- `image()` / `body()` / `data()` accept `null` (left unset), and empty ids in
  `toUsers()` / `toSegments()` are ignored.
- `toJSON()` returns the assembled payload without sending.
- **Per-language push**: `title()` / `body()` (and `push.send()`'s `title` / `body`)
  take `{ en: '…', ar: '…' }`; each device gets its language's, empty translations
  fall back to the default language, set with `defaultLanguage(lang)` (else `en`,
  else the first given). New type `PushTranslations`.

## 1.8.1

- `verifications.start({ channels, whatsappTemplate, whatsappLanguage })`: codes now go
  out on the cheaper of WhatsApp and Telegram for the number first (the API's
  new default); `channels` sets the order.

## 1.8.0

- **Messaging** (Node only) — a separate entry `@inverge/nexus/messaging`, kept
  out of the browser bundle because sending spends the project's wallet.
  - `new NexusMessaging({ apiKey })` → `send({ channel, to, body | template |
    content, … })`, `get(id)`, `events(id)`, `uploadMedia()` (WhatsApp) and
    `uploadTelegramFile()`; OTP codes over Telegram with SMS fallback via
    `verifications.start/check/get/cancel`.
  - Every send carries an `Idempotency-Key` (generated, or `idempotencyKey`), so
    it is retried safely on a network error, 429 or 5xx; verification
    start/check are never retried.
  - Throws `MessagingError` (`code`, `status`, `details`) — a failed send must
    not look like a sent one. New switch `NEXUS_MESSAGING_ENABLED`.

## 1.7.0

- **Nexus DocStore** — the document database, as a separate tree-shakeable entry
  `@inverge/nexus/docstore` (also `nexus.docstore({ getToken })`).
  - `createDocStore({ apiKey, getToken })` — `getToken` returns the signed-in
    user's JWT from your identity provider; security rules see it as `auth`.
    Server-side only: `serviceKey` bypasses rules.
  - Refs & queries: `collection().doc().get/set/update/delete`, `add()`,
    `where(field, op, value)`, `or()/and()/not()/whereRelated()`, `orderBy`,
    `limit`, keyset `startAfter(cursor)`, `select`, `expand` (relations),
    `search` (full-text), `asOf(date)` (time travel), `withCount()`,
    `all()` async iterator, `count()`, `aggregate({ n: count(), total: sum('x') }, { groupBy })`.
  - Field values: `increment`, `multiply`, `minimum/maximum`, `arrayUnion`,
    `arrayRemove`, `arrayPush(…, { keepLast })`, `serverTimestamp`,
    `deleteField`, `mergeField` — applied atomically on the server.
  - `batch()` (atomic, ≤500 writes) and `runTransaction(fn)` — optimistic:
    reads record versions, writes carry them, a race retries `fn`.
  - `ifVersion` preconditions, `history()` / `restore(version)` per document.
  - Live: `query.onSnapshot`, `doc.onSnapshot`, `query.onAggregate` (live
    count/sum/avg with group-by) over one shared socket (`socket.io-client`
    peer); the end-user token is refreshed in place before it expires.
  - **Offline / local-first:** `db.offline({ collections, storage })` — reads
    and writes hit the local cache (IndexedDB in browsers, `memoryStorage()` or
    your own `OfflineStorage`), an outbox syncs in the background with a
    hybrid logical clock per field, so concurrent offline edits to different
    fields both survive. Local queries evaluate with the server's semantics.
    `onConflict` reports writes the server rejected, parked or refused.
  - Errors are thrown as `DocStoreError` (`code`, `status`, `details`,
    `isPreconditionFailed`) — unlike telemetry services, a database must say
    why a call failed. Switched off (`NEXUS_DOCSTORE_ENABLED=false` /
    `services.docstore`) calls throw `service_disabled` without a request.

## 1.6.0

- **Telescope: ignore response statuses.** `ignoreStatuses: ['200', '3xx',
  '401-403']` (or `NEXUS_TELESCOPE_IGNORE_STATUSES=200,304`): a request
  answered with a matching status is never sent, together with every entry it
  recorded. Merged with the list set in the console (Telescope → Settings),
  which the SDK now also applies before sending. `recorder.ignoresStatus(s)`.

## 1.5.0

- **Nexus Shield** — app & device integrity.
  - **Browser:** `Nexus.init({ ..., shield: { app: 'web:checkout' } })` obtains a
    device-bound token: a NON-EXTRACTABLE WebCrypto P-256 key (kept in
    IndexedDB) plus Cloudflare Turnstile (bound through `cData`), reCAPTCHA v3
    or proof-of-work — whichever the app is configured for in the console.
    `nexus.shield.fetch(input, init)` is `fetch` with `X-Nexus-Shield` + a
    single-use `DPoP` proof (RFC 9449) added; `headers({ method, url, body })`
    for other clients (a string body is bound to the proof). Tokens refresh
    before expiry; `token()`, `current`, `onToken`, `onRefused`, `reset()`.
    `debugToken` for local development.
  - **Server:** `nexus.shield.verify({ token, proof, method, url, resource,
    bodyHash })` → `{ valid, decision, mode, reason, token: { score, level,
    … } }` — replay protection, blocked devices and the resource's policy are
    applied by Nexus. Use a server-side key.
  - New switch `NEXUS_SHIELD_ENABLED` / `services: { shield: false }`.

## 1.4.0

- **Nexus Telescope (Node)** — new entry point `@inverge/nexus/telescope`
  (Node-only, so browser bundles are unaffected). `NexusTelescope.init()` records
  every request (hooks `http.Server`, so Express, Fastify, Koa, NestJS, Hapi and
  Next.js all work), outgoing `fetch` / `http` / axios / got calls with a W3C
  `traceparent` (downstream services join the trace), `console` output, and
  `pg` / `mysql2` / `ioredis` queries; `telescope.prisma()` for Prisma. Framework
  helpers `express()` / `expressErrors()` / `fastify()` / `koa()`, units of work
  `job()` / `command()` / `schedule()` + `inject()` to carry a trace into a queue,
  spans, tail sampling (failed / slow / monitored journeys always kept), and
  settings from the console. Switch off with `NEXUS_TELESCOPE_ENABLED=false`.

## 1.3.0

- **Switch services off without removing code** — `NEXUS_<SERVICE>_ENABLED=false`
  (Node) or `services: { liveActivities: false }` / `enabled: false` in the config
  (browser). A switched-off service makes no request and never throws, events/logs
  aren't buffered, and the socket / replay recorder / error handlers don't start.
  Off wins over the config. `nexus.enabled(service)`, exported `SERVICE_ENV`.

## 1.2.0

- **Live Activity templates.** `liveActivities.template(key, activityId)` starts an
  activity from a template designed in the Nexus console (or an inline design) and
  sends only data; the mobile SDKs render it on iOS + Android in each device's
  language. New data setters `step`, `etaAt`, `eta`, `value`/`values`, `canceled`,
  `done`, `data`, plus `lang` and `alert` for the start. Updates/ends send partial
  `data` that the server merges. Plain forms: `startTemplate`, `updateData`,
  `end(id, { data })`. `LiveActivityResult` gains `iosTargets` / `iosWarning`.
  The plain `activity(type, id)` contentState path is unchanged.

## 1.1.0

- **Realtime is now safe to wire from any framework without duplicating.** Fixes
  repeated init / repeated room joins / multiplying event callbacks — the classic
  symptoms of calling into the SDK from component mounts, SSR + client, or HMR.
  - `Nexus.init()` is **idempotent**: if an instance already exists it is returned
    unchanged instead of disposing and reconnecting the live socket. Pass
    `Nexus.init(config, { force: true })` to deliberately re-init (e.g. new API key).
  - `realtime.join(room)` is **idempotent** — a room already joined this session is
    not re-emitted (the reconnect handler still re-joins it automatically).
  - `realtime.on(event, handler)` now **returns an unsubscribe function**, supports
    **multiple handlers per event**, and **never stacks a duplicate** for the same
    handler. Reconnects no longer re-bind (and thus multiply) listeners.
    `off(event, handler?)` removes one handler or all for the event.
  - `realtime.connect()` is safe under **concurrent callers** — overlapping calls
    share a single connection attempt instead of opening two sockets.

## 1.0.0

- Initial release. Isomorphic JavaScript/TypeScript SDK for the Inverge Nexus
  platform: sessions, events, logs, errors, feature flags, remote config,
  links, realtime, surveys, and browser session replay (rrweb). Works in every browser framework and in
  Node/Express. Ships ESM + CJS + TypeScript types, plus a `/react` adapter.
