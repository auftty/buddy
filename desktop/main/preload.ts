import { contextBridge, ipcRenderer } from 'electron';
import type { ConversationExportResult, ConversationMessage } from './conversation-export';

contextBridge.exposeInMainWorld('buddy', {
  exportConversation: (messages: ConversationMessage[]): Promise<ConversationExportResult> => (
    ipcRenderer.invoke('conversation:export', messages)
  ),
});
