/**
 * Links in chat text — the one rule the website widget, the Agents Workspace
 * and the Flutter SDK share (keep `nexus_flutter/lib/src/chat/chat_links.dart`
 * and the console's `src/lib/chat-links.ts` in step; same test cases).
 *
 * Found: `https://…` / `http://…`, `www.…`, bare domains (`inverge.net/help`)
 * and email addresses. Links only ever become `https:`/`http:`/`mailto:` —
 * never `javascript:` or any other scheme — and never carry credentials.
 * Trailing punctuation (`.`, `,`, `)`…) stays text.
 */

export type ChatTextPart = { text: string; href?: undefined } | { text: string; href: string };

const TLD = '(?:com|net|org|io|co|app|dev|ai|me|info|biz|edu|gov|shop|store|online|site|tech|xyz|news|blog|page|link|live|cloud|digital|[a-z]{2})';
const EMAIL = '[a-z0-9._%+-]+@(?:[a-z0-9-]+\\.)+[a-z]{2,24}';
const URL_ = `(?:https?:\\/\\/|www\\.)[^\\s<>"']+`;
const BARE = `(?<![@\\w.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+${TLD}(?::\\d{2,5})?(?:\\/[^\\s<>"']*)?(?![\\w@-])`;
const FIND = () => new RegExp(`(${EMAIL})|(${URL_}|${BARE})`, 'giu');

/** Split [text] into plain runs and links (with a safe `href`). */
export function chatLinkParts(text: string): ChatTextPart[] {
  const out: ChatTextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(FIND())) {
    const start = m.index ?? 0;
    let raw = m[0];
    // A sentence's closing punctuation isn't part of the link; a ")" only when it doesn't close one opened inside.
    for (;;) {
      const end = raw.charAt(raw.length - 1);
      if ('.,;:!?\'"'.includes(end)) raw = raw.slice(0, -1);
      else if (end === ')' && count(raw, '(') < count(raw, ')')) raw = raw.slice(0, -1);
      else if (end === ']' && count(raw, '[') < count(raw, ']')) raw = raw.slice(0, -1);
      else break;
      if (!raw) break;
    }
    const href = raw ? hrefOf(raw, !!m[1]) : null;
    if (!href) continue;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: raw, href });
    last = start + raw.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

function count(s: string, c: string): number {
  let n = 0;
  for (const x of s) if (x === c) n++;
  return n;
}

function hrefOf(raw: string, email: boolean): string | null {
  const candidate = email ? `mailto:${raw}` : /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(candidate);
    if (u.protocol === 'mailto:') return email ? candidate : null;
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password || !u.hostname.includes('.')) return null;
    return u.toString();
  } catch {
    return null;
  }
}
