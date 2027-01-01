// Links in chat text — same cases as the Flutter SDK (test/chat_links_test.dart) and the console.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chatLinkParts } from '../dist/chat/index.js';

const links = (t) => chatLinkParts(t).filter((p) => p.href).map((p) => [p.text, p.href]);

export const CASES = [
  ['see https://inverge.net/help.', [['https://inverge.net/help', 'https://inverge.net/help']]],
  ['www.example.com/a?b=1, thanks', [['www.example.com/a?b=1', 'https://www.example.com/a?b=1']]],
  ['go to inverge.net or shop.example.co.uk/x', [['inverge.net', 'https://inverge.net/'], ['shop.example.co.uk/x', 'https://shop.example.co.uk/x']]],
  ['mail sara@example.com!', [['sara@example.com', 'mailto:sara@example.com']]],
  ['(see https://en.wikipedia.org/wiki/Foo_(bar))', [['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)']]],
  ['javascript:alert(1) and data:text/html,x', []],
  ['https://user:pw@evil.com/ no', []],
  ['version 1.2.3, e.g. this, Mr.Smith, 3.14', []],
  ['سڵاو inverge.net/ku', [['inverge.net/ku', 'https://inverge.net/ku']]],
  ['HTTP://INVERGE.NET', [['HTTP://INVERGE.NET', 'http://inverge.net/']]],
];

test('chat links: found, safe, punctuation left as text', () => {
  for (const [text, want] of CASES) assert.deepEqual(links(text), want, text);
});

test('chat links: the text is kept whole, in order', () => {
  for (const [text] of CASES) assert.equal(chatLinkParts(text).map((p) => p.text).join(''), text);
});
