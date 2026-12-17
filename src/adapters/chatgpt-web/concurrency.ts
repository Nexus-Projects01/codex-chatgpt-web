/**
 * ChatGPT Web concurrency is deliberately bounded. Every active Codex turn owns a real
 * browser document in the signed-in account, so unbounded fan-out would create account-level
 * traffic that is indistinguishable from spam.
 */
export const MAX_CHATGPT_BROWSER_TABS = 5;
export const MAX_CHATGPT_PENDING_TURNS = 64;
export const CHATGPT_ADMISSION_TIMEOUT_MS = 30_000;

export interface ChatGptAdmissionIdentity {
  key: string;
  ownerKey: string;
  traceId?: string;
  nativeThreadId?: string;
  nativeTurnId?: string;
}

export interface ChatGptAdmissionTicket extends ChatGptAdmissionIdentity {
  readonly ready: Promise<void>;
  error?: Error;
}

interface PendingAdmission extends ChatGptAdmissionTicket {
  grant: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/** FIFO for new executions, with independent wakeups for exact replays. */
export class ChatGptAdmissionQueue {
  private readonly pending = new Map<ChatGptAdmissionTicket, PendingAdmission>();

  constructor(
    private readonly notify: () => void,
    private readonly timeoutError: () => Error,
    private readonly maxPending = MAX_CHATGPT_PENDING_TURNS,
    private readonly timeoutMs = CHATGPT_ADMISSION_TIMEOUT_MS,
  ) {}

  get size(): number { return this.pending.size; }

  isHead(ticket: ChatGptAdmissionTicket): boolean {
    return this.pending.keys().next().value === ticket;
  }

  enqueue(identity: ChatGptAdmissionIdentity, signal?: AbortSignal): ChatGptAdmissionTicket {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (this.size >= this.maxPending) throw this.timeoutError();
    let grant!: () => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, fail) => { grant = resolve; reject = fail; });
    const onAbort = () => this.cancel(ticket, new DOMException("ChatGPT web turn aborted", "AbortError"));
    const timer = setTimeout(() => this.cancel(ticket, this.timeoutError()), this.timeoutMs);
    const ticket: PendingAdmission = {
      ...identity,
      ready,
      grant,
      reject,
      cleanup: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      },
    };
    this.pending.set(ticket, ticket);
    signal?.addEventListener("abort", onAbort, { once: true });
    return ticket;
  }

  /** The granted ticket keeps its place until its caller synchronously admits or releases it. */
  wake(available: boolean, canReuse: (key: string) => boolean): void {
    const head = this.pending.keys().next().value;
    for (const ticket of this.pending.values()) {
      if ((available && ticket === head) || canReuse(ticket.key)) ticket.grant();
    }
  }

  release(ticket: ChatGptAdmissionTicket): void {
    const pending = this.pending.get(ticket);
    if (!pending) return;
    this.pending.delete(ticket);
    pending.cleanup();
    this.notify();
  }

  cancelWhere(matches: (identity: ChatGptAdmissionIdentity) => boolean, reason: Error): number {
    let count = 0;
    for (const ticket of [...this.pending.values()]) {
      if (!matches(ticket)) continue;
      this.cancel(ticket, reason);
      count++;
    }
    return count;
  }

  private cancel(ticket: PendingAdmission, reason: Error): void {
    if (!this.pending.has(ticket)) return;
    // The promise may already have resolved. Keep the error so admission still fails.
    ticket.error = reason;
    ticket.reject(reason);
    this.release(ticket);
  }
}
