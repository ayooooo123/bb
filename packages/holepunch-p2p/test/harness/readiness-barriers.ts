export function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  label: string,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error(`Timed out waiting for ${label}`));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error(`Timed out waiting for ${label}`));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function raceWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return raceWithAbortSignal(
    promise,
    AbortSignal.timeout(timeoutMs),
    `${label} (${timeoutMs}ms)`,
  );
}

export class AsyncSignal<T = void> {
  private settled = false;
  private resolveFn!: (value: T) => void;
  private rejectFn!: (error: Error) => void;
  private readonly promise: Promise<T>;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    this.promise.catch(() => {});
  }

  get isSettled(): boolean {
    return this.settled;
  }

  resolve(value: T): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.resolveFn(value);
  }

  reject(error: Error): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.rejectFn(error);
  }

  wait(timeoutMs = 15_000, label = "signal"): Promise<T> {
    return raceWithDeadline(this.promise, timeoutMs, label);
  }
}

export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(value: T) => void> = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(item);
      return;
    }
    this.items.push(item);
  }

  next(timeoutMs = 15_000, label = "queue item"): Promise<T> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift()!);
    }
    const pending = new Promise<T>((resolve) => {
      this.waiters.push(resolve);
    });
    return raceWithDeadline(pending, timeoutMs, label);
  }

  async nextMatching(
    predicate: (value: T) => boolean,
    timeoutMs = 15_000,
    label = "matching queue item",
  ): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    while (!signal.aborted) {
      const value = await raceWithAbortSignal(
        this.nextUnbounded(),
        signal,
        label,
      );
      if (predicate(value)) {
        return value;
      }
    }
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
  }

  private nextUnbounded(): Promise<T> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift()!);
    }
    return new Promise<T>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}
