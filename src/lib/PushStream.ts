/**
 * A readable stream that a producer pushes into, one chunk per read.
 *
 * `push()` waits until a reader asks for a chunk, which gives the producer exact backpressure.
 * Each PushStream waits only on its own reader, so one stream's backpressure never blocks another.
 */
export default class PushStream<T> {
  readonly readable: ReadableStream<T>;

  protected controller!: ReadableStreamDefaultController<T>;

  protected demand = false;

  protected wake: (() => void) | null = null;

  protected state: 'open' | 'closed' | 'cancelled' | 'errored' = 'open';

  protected readonly onCancel?: (reason: unknown) => void;

  constructor(onCancel?: (reason: unknown) => void) {
    this.onCancel = onCancel;
    this.readable = new ReadableStream<T>({
      start: (controller) => this.handleStart(controller),
      pull: () => this.handlePull(),
      cancel: (reason) => this.handleCancel(reason),
    }, { highWaterMark: 0 });
  }

  get isOpen() {
    return this.state === 'open';
  }

  get isCancelled() {
    return this.state === 'cancelled';
  }

  /**
   * Waits for a reader to ask for a chunk, then delivers it.
   *
   * Resolves to `false` without delivering when the stream closes, errors, or is cancelled first.
   */
  async push(chunk: T): Promise<boolean> {
    while (this.state === 'open' && !this.demand) {
      await this.nextSignal();
    }
    if (this.state !== 'open') {
      return false;
    }
    this.demand = false;
    this.controller.enqueue(chunk);
    return true;
  }

  close() {
    if (this.state === 'open') {
      this.state = 'closed';
      this.controller.close();
      this.notify();
    }
  }

  error(reason: unknown) {
    if (this.state === 'open') {
      this.state = 'errored';
      this.controller.error(reason);
      this.notify();
    }
  }

  protected handleStart(controller: ReadableStreamDefaultController<T>) {
    this.controller = controller;
  }

  protected handlePull() {
    this.demand = true;
    this.notify();
  }

  protected handleCancel(reason: unknown) {
    this.state = 'cancelled';
    this.notify();
    this.onCancel?.(reason);
  }

  /**
   * Resolves on the next pull, close, error, or cancel.
   */
  protected nextSignal() {
    return new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }

  protected notify() {
    const { wake } = this;
    this.wake = null;
    wake?.();
  }
}
