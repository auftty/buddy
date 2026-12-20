import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  conversationToMarkdown,
  parseConversationMessages,
  saveConversation,
  saveConversationForSender,
  type ConversationMessage,
} from './conversation-export';
import { BUDDY_ORIGIN } from './permission-policy';

const messages: ConversationMessage[] = [
  { role: 'user', text: 'First **line**.\nSecond _line_.' },
  { role: 'buddy', text: '# Alice reply\n\n- item', companion: 'alice' },
  { role: 'user', text: 'Next turn' },
  { role: 'buddy', text: 'Bob reply', companion: 'bob' },
];

test('formats every message as an ordered Markdown block without changing its text', () => {
  assert.equal(conversationToMarkdown(messages), '# Разговор с Buddy\n\n'
    + '## Вы\n\nFirst **line**.\nSecond _line_.\n\n'
    + '## Алиса\n\n# Alice reply\n\n- item\n\n'
    + '## Вы\n\nNext turn\n\n'
    + '## Боб\n\nBob reply\n');
});

test('rejects empty, oversized, and malformed conversation payloads', () => {
  const valid = { role: 'user', text: 'Hello' };
  const invalid = [
    undefined,
    null,
    {},
    [],
    Array.from({ length: 101 }, () => valid),
    [{ role: 'assistant', text: 'Hello' }],
    [{ role: 'user', text: 42 }],
    [{ role: 'buddy', text: 'Missing companion' }],
    [{ role: 'buddy', text: 'Unknown companion', companion: 'charlie' }],
    [null],
  ];
  for (const payload of invalid) {
    assert.throws(() => parseConversationMessages(payload), /Invalid conversation payload/);
  }
  assert.deepEqual(parseConversationMessages([valid]), [valid]);
});

test('rejects untrusted and subframe senders before opening the save dialog', async () => {
  let dialogs = 0;
  const dependencies = {
    defaultPath: 'buddy-conversation.md',
    showSaveDialog: async () => {
      dialogs += 1;
      return { canceled: true };
    },
    writeFile: async () => {},
  };
  const senders = [
    { url: 'https://example.com', isMainFrame: true },
    { url: BUDDY_ORIGIN, isMainFrame: false },
  ];
  for (const sender of senders) {
    await assert.rejects(
      saveConversationForSender(sender, messages, dependencies),
      /Untrusted conversation export sender/,
    );
  }
  assert.equal(dialogs, 0);
});

test('writes UTF-8 Markdown to the path returned by the save dialog', async () => {
  let dialogOptions: unknown;
  let write: { path: string; data: string; encoding: string } | undefined;
  const result = await saveConversation(messages, {
    defaultPath: '/documents/buddy-conversation.md',
    showSaveDialog: async (options) => {
      dialogOptions = options;
      return { canceled: false, filePath: '/chosen/conversation.md' };
    },
    writeFile: async (path, data, encoding) => {
      write = { path, data, encoding };
    },
  });

  assert.deepEqual(dialogOptions, {
    title: 'Сохранить разговор',
    defaultPath: '/documents/buddy-conversation.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  assert.deepEqual(write, {
    path: '/chosen/conversation.md',
    data: conversationToMarkdown(messages),
    encoding: 'utf8',
  });
  assert.deepEqual(result, { status: 'saved' });
});

test('does not write a file when the dialog is cancelled or has no path', async () => {
  let writes = 0;
  for (const dialogResult of [{ canceled: true }, { canceled: false }]) {
    const result = await saveConversation(messages, {
      defaultPath: 'buddy-conversation.md',
      showSaveDialog: async () => dialogResult,
      writeFile: async () => { writes += 1; },
    });
    assert.deepEqual(result, { status: 'cancelled' });
  }
  assert.equal(writes, 0);
});

test('propagates file writing failures', async () => {
  await assert.rejects(saveConversation(messages, {
    defaultPath: 'buddy-conversation.md',
    showSaveDialog: async () => ({ canceled: false, filePath: '/chosen/conversation.md' }),
    writeFile: async () => { throw new Error('disk full'); },
  }), /disk full/);
});
