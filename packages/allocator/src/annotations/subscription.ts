import { randomUUID } from "node:crypto";
import type { AnnotationJournal, Delivery, HistoryGap, Lease } from "./index.js";
import type { Cursor } from "./records.js";

type RecordEvent = Omit<Delivery, "image"> & {
  v: 1; type: "annotation.record"; eventId: string; consumerId: string; leaseId: string;
};
type GapEvent = HistoryGap & {
  v: 1; type: "annotation.history_gap"; eventId: string; consumerId: string; leaseId: string;
};

/** One joined consumer lease. The service registers it before starting catch-up. */
export class AnnotationSubscription {
  private running = false;
  private changed = false;
  private closed = false;
  private delivered: Cursor | null = null;
  private gap: HistoryGap | null = null;
  private acknowledgedGap: string | null = null;
  private next?: Cursor;

  constructor(
    readonly lease: Lease,
    private readonly journal: AnnotationJournal,
    private readonly sendRecord: (event: RecordEvent, image: Buffer | null) => Promise<void>,
    private readonly sendGap: (event: GapEvent) => Promise<void>,
    private readonly reportFailure: (error: unknown) => void,
  ) {}

  /** Signal after the watching reply, each durable append, or storage recovery. */
  wake(): void {
    if (this.closed || this.gap) return;
    this.changed = true;
    if (this.running) return;
    this.running = true;
    void this.drain();
  }

  close(): void { this.closed = true; }

  ack(cursor: Cursor) { return this.journal.ack(this.lease, cursor, this.delivered); }

  async ackGap(gapId: string) {
    const reply = await this.journal.ackGap(this.lease, gapId, this.gap);
    if (this.gap?.gapId === gapId) {
      this.acknowledgedGap = gapId;
    }
    return reply;
  }

  /** Call once the acknowledgement reply is queued, so replay follows the reply. */
  resumeAfterGapAck(gapId: string): void {
    if (this.acknowledgedGap !== gapId) return;
    this.acknowledgedGap = null;
    this.gap = null;
    this.next = undefined;
    this.wake();
  }

  private async drain(): Promise<void> {
    try {
      while (!this.closed && !this.gap) {
        this.changed = false;
        const item = await this.journal.read(this.lease, this.next);
        if (this.closed) return;
        const identity = {
          v: 1 as const, eventId: randomUUID(), consumerId: this.lease.consumerId, leaseId: this.lease.leaseId,
        };
        if (item.gap) {
          this.gap = item.gap;
          await this.sendGap({ ...identity, type: "annotation.history_gap", ...item.gap });
          return;
        }
        if (!item.record) return;
        const { image, ...record } = item.record;
        await this.sendRecord({ ...identity, type: "annotation.record", ...record }, image);
        this.delivered = record.cursor;
        this.next = { epoch: record.cursor.epoch, sequence: String(BigInt(record.cursor.sequence) + 1n) };
      }
    } catch (error) {
      if (!this.closed) this.reportFailure(error);
    } finally {
      this.running = false;
      if (this.changed) this.wake();
    }
  }
}
