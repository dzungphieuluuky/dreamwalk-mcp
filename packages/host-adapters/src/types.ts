export interface HostAdapter {
  readonly hostId: 'gemini' | 'fallback';
  getActiveTurnId(): string | null;
  getAllMountedTurnIds(): string[];
  isTurnStreaming(turnId: string): boolean;
  getTurnRawText(turnId: string): string;
  mountCardAnchor(turnId: string, callIndex: number): HTMLElement | null;
  insertResultText(payload: string): Promise<boolean>;
  attachFile(file: File): Promise<boolean>;
  trackResultFiles?(marker: string, files: string[]): void;
  composerContainsMarker(marker: string): boolean;
  isSendButtonEnabled(): boolean;
  clickSendButton(): Promise<boolean>;
  onUserComposerEdit(cb: () => void): () => void;
}
