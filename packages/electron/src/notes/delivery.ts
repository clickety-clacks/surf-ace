import type { NotesGot, NotesReceipt, NotesRevision } from "@surf-ace/protocol/outbound";
import type { LocalNote, NotesOutbox } from "./outbox.js";

export interface NotesSession {
  fleetId: string;
  recover(note: LocalNote): Promise<{ revision: NotesRevision; history: NotesGot } | undefined>;
  link(note: LocalNote): Promise<void>;
  save(note: LocalNote): Promise<NotesReceipt>;
  send(note: LocalNote): Promise<NotesReceipt>;
  get(note: LocalNote): Promise<NotesGot>;
}
export class NotesDelivery {
  private session?: NotesSession;
  private running = new Set<NotesSession>();
  private changed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  constructor(private read: () => NotesOutbox, private edit: (mutation: (state: NotesOutbox) => void) => Promise<void>) {}
  setSession(session?: NotesSession) { this.session = session; this.wake(); }
  wake() {
    clearTimeout(this.retry);
    this.changed = true;
    const session = this.session;
    if (!session || this.running.has(session)) return;
    this.running.add(session);
    void this.drain(session);
  }
  private async drain(session: NotesSession) {
    let failed = false;
    try {
      do {
        this.changed = false;
        for (const original of this.read().records) {
          let record = original;
          if (this.session !== session) return;
          if (record.fleetId !== null && record.fleetId !== session.fleetId) continue;
          const update = async (mutation: (note: LocalNote) => void) => this.edit(state => {
            const note = state.records.find(note => original.localId ? note.localId === original.localId : note.revision.revisionId === original.revision.revisionId)!;
            note.fleetId ??= session.fleetId;
            mutation(note);
          });
          try {
            // Each request is ordered behind its own revision, independent of unrelated failed notes.
            if (record.fleetId === null) await update(() => {});
            if (record.migration && !record.remoteVerified) {
              const recovered = await session.recover(record);
              if (recovered) {
                await update(note => {
                  note.originalRevision ??= note.revision;
                  note.revision = recovered.revision;
                  note.remoteVerified = true;
                  note.history = { requests: recovered.history.requests, replies: recovered.history.replies };
                  delete note.failure;
                });
                record = { ...record, revision: recovered.revision, remoteVerified: true };
              }
            }
            if (!record.saveReceipt && !record.remoteVerified) {
              const receipt = await session.save(record);
              await update(note => { note.saveReceipt = receipt; delete note.failure; });
            }
            await session.link(record);
            if (record.requestId && !record.sendReceipt) {
              const receipt = await session.send(record);
              await update(note => { note.sendReceipt = receipt; delete note.failure; });
            }
            const history = await session.get(record);
            await update(note => { note.history = { requests: history.requests, replies: history.replies }; delete note.failure; });
          } catch (error) {
            if (this.session !== session) return;
            failed = true;
            await update(note => { note.failure = String(error); }).catch(console.error);
          }
        }
      } while (this.changed && this.session === session);
      if (!failed) this.failures = 0;
    } finally {
      this.running.delete(session);
      if (this.session !== session) return;
      if (this.changed) this.wake();
      else if (failed) {
        const backoff = Math.min(30_000, 250 * 2 ** this.failures++);
        this.retry = setTimeout(() => this.wake(), Math.random() * backoff);
      }
    }
  }
}
