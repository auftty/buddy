import type { SaveDialogOptions } from 'electron';

import { isTrustedNavigation } from './permission-policy';

export type ConversationMessage =
  | { role: 'user'; text: string }
  | { role: 'buddy'; text: string; companion: 'alice' | 'bob' };

export type ConversationExportResult = { status: 'saved' | 'cancelled' };

type SaveDialogResult = {
  canceled: boolean;
  filePath?: string;
};

export type ConversationExportSender = {
  url: string;
  isMainFrame: boolean;
};

export type ConversationExportDependencies = {
  defaultPath: string;
  showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogResult>;
  writeFile: (path: string, data: string, encoding: 'utf8') => Promise<void>;
};

export function parseConversationMessages(payload: unknown): ConversationMessage[] {
  if (!Array.isArray(payload) || payload.length === 0 || payload.length > 100) {
    throw new Error('Invalid conversation payload');
  }
  if (!payload.every((message) => (
    typeof message === 'object' && message !== null
    && (message.role === 'user' || message.role === 'buddy')
    && typeof message.text === 'string'
    && (message.role === 'user' || message.companion === 'alice' || message.companion === 'bob')
  ))) {
    throw new Error('Invalid conversation payload');
  }
  return payload.map((message) => (message.role === 'user'
    ? { role: message.role, text: message.text }
    : { role: message.role, text: message.text, companion: message.companion }));
}

export function conversationToMarkdown(messages: readonly ConversationMessage[]): string {
  const turns = messages.map((message) => (
    `## ${message.role === 'user' ? 'Вы' : message.companion === 'alice' ? 'Алиса' : 'Боб'}\n\n${message.text}`
  ));
  return `# Разговор с Buddy\n\n${turns.join('\n\n')}\n`;
}

export async function saveConversationForSender(
  sender: ConversationExportSender,
  payload: unknown,
  dependencies: ConversationExportDependencies,
): Promise<ConversationExportResult> {
  if (!sender.isMainFrame || !isTrustedNavigation(sender.url)) {
    throw new Error('Untrusted conversation export sender');
  }
  return saveConversation(payload, dependencies);
}

export async function saveConversation(
  payload: unknown,
  dependencies: ConversationExportDependencies,
): Promise<ConversationExportResult> {
  const messages = parseConversationMessages(payload);
  const result = await dependencies.showSaveDialog({
    title: 'Сохранить разговор',
    defaultPath: dependencies.defaultPath,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return { status: 'cancelled' };
  await dependencies.writeFile(result.filePath, conversationToMarkdown(messages), 'utf8');
  return { status: 'saved' };
}
