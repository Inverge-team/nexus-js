import type { io } from 'socket.io-client';

/** A signed-in user of YOUR app. `userHash` = HMAC-SHA256(identity secret, userId), computed on your server. */
export interface ChatIdentity {
  userId: string;
  userHash: string;
  name?: string;
  email?: string;
  phone?: string;
  avatarUrl?: string;
}

export interface ChatStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ChatOptions {
  /** Your Nexus API host, e.g. `https://services.inverge.net`. */
  baseUrl: string;
  /** Website / support chat: the widget's public key (`lcw_…`). */
  widgetKey?: string;
  /** Apps: your Nexus API key. Alone it only starts anonymous sessions — pass `identity` for signed-in users. */
  apiKey?: string;
  /** A session your server minted (`POST /partner/livechat/server/sessions`), or a function that fetches a fresh one. */
  sessionToken?: string | (() => Promise<string>);
  identity?: ChatIdentity | null;
  locale?: string;
  /** Live push over a socket (default on). Off = the client polls. */
  realtime?: boolean;
  /** Where the session and unsent messages are kept (default: localStorage, else memory). */
  storage?: ChatStorage;
  storageKey?: string;
  fetch?: typeof fetch;
  /** Pass `io` from socket.io-client when your bundler can't load it on demand. */
  io?: typeof io;
}

export type TeamStatus = 'online' | 'away' | 'offline';
export type ChatConnection = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'polling';

export interface ChatUser {
  id: string;
  externalId: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  avatarUrl: string | null;
  attributes: Record<string, unknown>;
  tags: string[];
}

export interface WidgetConfig {
  appearance: {
    color: string;
    position: 'right' | 'left';
    offsetX: number;
    offsetY: number;
    theme: 'auto' | 'light' | 'dark';
    title: string;
    subtitle: string;
    logoUrl: string | null;
    showAgentAvatars: boolean;
    launcherText: string;
  };
  greeting: { online: string; offline: string };
  attentionGrabber: { enabled: boolean; text: string; delaySec: number };
  prechat: {
    enabled: boolean;
    fields: Array<{ key: string; label: string; type: 'text' | 'email' | 'phone' | 'textarea' | 'select' | 'checkbox'; required: boolean; options: string[] }>;
    consentText: string;
  };
  offline: { askEmail: boolean; hideWidget: boolean };
  rating: { enabled: boolean; askComment: boolean };
  transcript: { enabled: boolean };
  fileSharing: boolean;
  /** Links in messages are clickable. Off unless the widget's settings turn it on (missing = off). */
  clickableLinks?: boolean;
  sound: boolean;
  sneakPeek: boolean;
  visibility: { mobile: boolean; desktop: boolean; hiddenPaths: string[] };
  locale: string;
  triggers: Array<{
    id: string;
    message: string;
    once: 'session' | 'visitor';
    when: { timeOnPageSec?: number; urlContains?: string; referrerContains?: string; returning?: boolean; countries?: string[]; minVisits?: number };
  }>;
}

export interface SessionInfo {
  token: string;
  expiresAt: string | null;
  user: ChatUser | null;
  widget: { key: string; name: string; config: WidgetConfig } | null;
  status: TeamStatus | null;
}

export interface ChatThread {
  id: string;
  kind: 'support' | 'direct' | 'group';
  subject: string | null;
  externalRef: string | null;
  status: 'open' | 'ended';
  seq: number;
  lastMessageAt: string | null;
  unread: number;
  lastReadSeq: number;
  /** support: `{ team: seq }` (what the team has seen); direct/group: per member id. */
  reads: Record<string, number>;
  members: Array<{ id: string; externalId: string | null; name: string | null; avatarUrl: string | null }>;
  rating: number | null;
  metadata: Record<string, unknown> | null;
}

export interface ChatFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'document';
  /** Relative to baseUrl; valid until `expiresAt` (reload the conversation for a fresh link). */
  url: string;
  expiresAt: string;
}

export interface ChatEvent {
  id: string;
  threadId: string;
  seq: number;
  type: 'message' | 'edit' | 'delete' | 'read' | 'system' | 'rating';
  /** `user` (an end user — `id` set), `agent` / `bot` / `system` (no id, display name only). */
  author: { kind: 'user' | 'agent' | 'bot' | 'system'; id: string | null; name: string | null };
  text: string | null;
  data: ({ files?: ChatFile[]; replyTo?: string; code?: string; rating?: number } & Record<string, unknown>) | null;
  clientId: string | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface PendingMessage {
  clientId: string;
  /** A conversation id, or `support`. */
  threadId: string;
  text: string | null;
  fileIds: string[];
  replyTo: string | null;
  createdAt: string;
  state: 'sending' | 'failed';
  error: string | null;
}

export interface UploadedFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: string;
}

export interface ChatEventMap {
  session: SessionInfo;
  connection: ChatConnection;
  status: TeamStatus | null;
  /** A new event in a conversation (message, system line, rating). */
  message: ChatEvent;
  /** A message was edited or deleted. */
  updated: ChatEvent;
  thread: ChatThread;
  history: { threadId: string; count: number };
  pending: PendingMessage;
  sent: { clientId: string; event: ChatEvent };
  failed: PendingMessage;
  discarded: { clientId: string };
  typing: { threadId: string; author: { kind: string; id: string | null; name: string | null }; typing: boolean };
  read: { threadId: string; userId?: string; team?: boolean; seq: number };
  synced: { threads: number };
  error: Error;
}
