export class CircuitBreaker {
  private submissions = 0;
  private lastFailure?: string;
  private repeatedFailure = false;
  constructor(private readonly limit = 5) {}
  reset() { this.submissions = 0; this.lastFailure = undefined; this.repeatedFailure = false; }
  settled(signature: string, failed: boolean) {
    if (failed && signature === this.lastFailure) this.repeatedFailure = true;
    this.lastFailure = failed ? signature : undefined;
  }
  submitted() { this.submissions++; this.lastFailure = undefined; this.repeatedFailure = false; }
  get blocked() { return this.submissions >= this.limit || this.repeatedFailure; }
}
