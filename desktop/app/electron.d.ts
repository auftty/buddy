export {};

declare global {
  interface Window {
    buddy: {
      exportConversation(messages: { role: 'user' | 'buddy'; text: string }[]): Promise<{
        status: 'saved' | 'cancelled';
      }>;
    };
  }
}
