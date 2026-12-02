export type CleanupHook = () => void | Promise<void>;

export class Shutdown {
  private readonly hooks: { name: string; cleanup: CleanupHook }[] = [];
  private completion?: Promise<readonly string[]>;

  add(name: string, cleanup: CleanupHook): void {
    if (this.completion) {
      throw new Error('Cannot register cleanup after worker shutdown starts.');
    }
    this.hooks.push({ name, cleanup });
  }

  run(): Promise<readonly string[]> {
    // Defer hooks until the shared promise has been assigned.
    return (this.completion ??= Promise.resolve().then(async () => {
      const failures: string[] = [];

      // Release consumers before their dependencies by unwinding registration order.
      for (const { name, cleanup } of this.hooks.reverse()) {
        try {
          await cleanup();
        } catch {
          failures.push(name);
        }
      }

      this.hooks.length = 0;
      return failures;
    }));
  }
}
