export function normalizeEditTarget(filePath: string): string {
  let normalized = filePath.trim();
  if (!normalized) return '';
  normalized = normalized.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (normalized !== '.' && normalized.startsWith('./')) {
    normalized = normalized.slice(2) || '.';
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '') || '/';
  }
  return normalized;
}

export class CircuitBreaker {
  private submissions = 0;
  private lastFailure?: string;
  private repeatedFailure = false;
  private editFailures = new Map<string, number>();
  private pausedEditFile?: string;
  constructor(
    private readonly limit = 5,
    private readonly editFailureLimit = 3,
  ) {}
  reset() {
    this.submissions = 0;
    this.lastFailure = undefined;
    this.repeatedFailure = false;
    this.clearEditLoop();
  }
  settled(signature: string, failed: boolean) {
    if (failed && signature === this.lastFailure) this.repeatedFailure = true;
    this.lastFailure = failed ? signature : undefined;
  }
  submitted() {
    this.submissions++;
    this.lastFailure = undefined;
    this.repeatedFailure = false;
  }
  recordEditOutcome(filePath: string, failed: boolean): boolean {
    const key = normalizeEditTarget(filePath);
    if (!key) return false;
    if (!failed) {
      this.editFailures.delete(key);
      if (this.pausedEditFile === key) this.pausedEditFile = undefined;
      return false;
    }
    const next = (this.editFailures.get(key) ?? 0) + 1;
    this.editFailures.set(key, next);
    if (next >= this.editFailureLimit) {
      this.pausedEditFile = key;
      return true;
    }
    return false;
  }
  recordFileRead(filePath: string): void {
    const key = normalizeEditTarget(filePath);
    if (!key) return;
    this.editFailures.delete(key);
    if (this.pausedEditFile === key) this.pausedEditFile = undefined;
  }
  clearEditLoop(): void {
    this.editFailures.clear();
    this.pausedEditFile = undefined;
  }
  get editLoopFile(): string | undefined {
    return this.pausedEditFile;
  }
  get editLoopBlocked(): boolean {
    return this.pausedEditFile !== undefined;
  }
  get blocked() {
    return this.submissions >= this.limit || this.repeatedFailure || this.editLoopBlocked;
  }
}
