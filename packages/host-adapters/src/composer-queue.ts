export class ComposerQueue {
  private tail: Promise<unknown> = Promise.resolve();
  write(task: () => Promise<boolean> | boolean) {
    const result = this.tail.then(task);
    this.tail = result.catch(() => false);
    return result;
  }
}
