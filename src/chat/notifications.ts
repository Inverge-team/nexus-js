/**
 * Live Chat message notifications in your app (React Native, or any app that
 * receives FCM / APNs data).
 *
 * Live Chat pushes a notification to every phone a member is signed in on
 * when a message arrives and they aren't looking at that conversation. Link
 * the phone with `chat.registerDevice({ token, platform })` once the chat has
 * started, report the conversation on screen with `chat.viewing(threadId)`,
 * and route a tap with {@link parseChatNotification}:
 *
 * ```ts
 * import messaging from '@react-native-firebase/messaging';
 * import { parseChatNotification } from '@inverge/nexus/chat';
 *
 * messaging().onNotificationOpenedApp((m) => {
 *   const open = parseChatNotification(m.data);
 *   if (open?.isSupport) navigation.navigate('Support');
 *   else if (open?.externalRef?.startsWith('order:')) navigation.navigate('OrderChat', { id: open.externalRef.slice(6) });
 * });
 * ```
 *
 * On Android the payload is data-only (show it with your notification
 * library: `title` / `body` are in the data; one per conversation — use
 * {@link chatNotificationKey} as its id or tag); iOS shows the alert itself.
 * A `livechat_read` message means the conversation was read on another phone:
 * remove its notification.
 */

export const CHAT_MESSAGE = 'livechat_message';
export const CHAT_READ = 'livechat_read';

/** A tapped (or received) Live Chat notification. */
export interface NexusChatOpen {
  /** `livechat_message`, or `livechat_read` (read elsewhere — remove the notification). */
  type: typeof CHAT_MESSAGE | typeof CHAT_READ;
  /** The conversation (`lct_…`). */
  threadId: string;
  /** `support` (with your team), `direct` or `group`. */
  kind: string;
  /** Your own id for the conversation, when your server set one (e.g. `order:91`). */
  externalRef: string | null;
  /** The message that was notified. */
  eventId: string | null;
  title: string | null;
  body: string | null;
  isSupport: boolean;
  /** The whole payload. */
  data: Record<string, string>;
}

/** Whether a push payload (`data`) is a Live Chat one. */
export function isChatNotification(data: Record<string, unknown> | null | undefined): boolean {
  return !!data && (data.type === CHAT_MESSAGE || data.type === CHAT_READ) && typeof data.thread_id === 'string';
}

/** A Live Chat push payload, or `null` for anything else. */
export function parseChatNotification(data: Record<string, unknown> | null | undefined): NexusChatOpen | null {
  if (!data || !isChatNotification(data)) return null;
  const s = (k: string) => (typeof data[k] === 'string' && data[k] !== '' ? (data[k] as string) : null);
  const kind = s('kind') ?? '';
  return {
    type: data.type as NexusChatOpen['type'],
    threadId: data.thread_id as string,
    kind,
    externalRef: s('external_ref'),
    eventId: s('event_id'),
    title: s('title'),
    body: s('body'),
    isSupport: kind === 'support',
    data: Object.fromEntries(Object.entries(data).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
  };
}

/**
 * One notification per conversation: use this as the notification id / tag
 * (and to remove it). Equals the payload's `cid` and the iOS collapse id.
 */
export function chatNotificationKey(threadId: string): string {
  return `lc_${threadId}`;
}

/** A voice message or other audio — play it in place. */
export function isAudio(file: { kind?: string; mime?: string }): boolean {
  return file.kind === 'audio' || (file.mime ?? '').startsWith('audio/');
}
