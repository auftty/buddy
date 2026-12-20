export {};

declare global {
  interface Window {
    buddy: {
      exportConversation(messages: (
        | { role: 'user'; text: string }
        | { role: 'buddy'; text: string; companion: 'alice' | 'bob' }
      )[]): Promise<{
        status: 'saved' | 'cancelled';
      }>;
    };
  }
}
