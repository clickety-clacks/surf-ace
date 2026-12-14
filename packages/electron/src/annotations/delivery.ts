import {
  hasSealableGap, nextPending, recordAcceptance, rejectPendingPayload, sealGaps,
  type AnnotationCursor, type AnnotationOutboxState, type RejectionCode,
} from "./outbox.js";

export class AnnotationRecordRejected extends Error {
  constructor(readonly code: RejectionCode) { super(code); }
}

export type PendingAnnotation = NonNullable<ReturnType<typeof nextPending>>;
export interface AnnotationSession {
  fleetId: string;
  appendAnnotation(pending: PendingAnnotation): Promise<{ cursor: AnnotationCursor }>;
}

export class AnnotationDelivery {
  private session?: AnnotationSession;
  private running = new Set<AnnotationSession>();
  private changed = new Set<AnnotationSession>();

  constructor(
    private readonly readCommittedOutbox: () => AnnotationOutboxState,
    private readonly withDurableOutboxEdit: (edit: (state: AnnotationOutboxState) => void) => Promise<void>,
    private readonly reportFailure: (error: unknown) => void,
  ) {}

  setSession(session?: AnnotationSession): void {
    this.session = session;
    this.wake();
  }

  /** Call after local commits or recovery of a failed dependency. */
  wake(): void {
    const session = this.session;
    if (!session) return;
    if (this.running.has(session)) {
      this.changed.add(session);
      return;
    }
    this.running.add(session);
    void this.drain(session);
  }

  private async drain(session: AnnotationSession): Promise<void> {
    try {
      while (this.session === session) {
        this.changed.delete(session);
        if (hasSealableGap(this.readCommittedOutbox(), session.fleetId)) {
          await this.withDurableOutboxEdit(state => sealGaps(state, session.fleetId));
          if (this.session !== session) return;
        }
        const pending = nextPending(this.readCommittedOutbox(), session.fleetId);
        if (!pending) return;
        let reply: { cursor: AnnotationCursor };
        try {
          reply = await session.appendAnnotation(pending);
        } catch (error) {
          if (!(error instanceof AnnotationRecordRejected) || pending.record.kind === "source_gap") throw error;
          await this.withDurableOutboxEdit(state => {
            rejectPendingPayload(state, session.fleetId, pending.record.sourceEventId, error.code);
          });
          this.reportFailure(error);
          continue;
        }
        await this.withDurableOutboxEdit(state => recordAcceptance(
          state, session.fleetId, pending.record.sourceEventId, reply.cursor,
        ));
      }
    } catch (error) {
      if (this.session === session) this.reportFailure(error);
    } finally {
      this.running.delete(session);
      const changed = this.changed.delete(session);
      if (changed && this.session === session) this.wake();
    }
  }
}
