import type { NotesGot, NotesReceipt } from "@surf-ace/protocol/outbound";
import type { LocalNote, NotesOutbox } from "./outbox.js";

export interface NotesSession {
  fleetId: string;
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
    let current: LocalNote | undefined;
    try {
      do {
        this.changed = false;
        for (const record of this.read().records) {
          if (this.session !== session) return;
          if (record.fleetId !== null && record.fleetId !== session.fleetId) continue;
          current = record;
          const update = async (mutation: (note: LocalNote) => void) => this.edit(state => {
            const note = state.records.find(note => note.revision.revisionId === record.revision.revisionId)!;
            note.fleetId ??= session.fleetId;
            mutation(note);
          });
          // Bind before any wire attempt, so an uncertain result cannot follow a fleet move.
          if (record.fleetId === null) await update(() => {});
          if (!record.saveReceipt) {
            const receipt = await session.save(record);
            await update(note => { note.saveReceipt = receipt; delete note.failure; });
          }
          if (record.requestId && !record.sendReceipt) {
            const receipt = await session.send(record);
            await update(note => { note.sendReceipt = receipt; delete note.failure; });
          }
          const history = await session.get(record);
          await update(note => { note.history = { requests: history.requests, replies: history.replies }; delete note.failure; });
        }
        this.failures = 0;
      } while (this.changed && this.session === session);
    } catch (error) {
      if (current && this.session === session) {
        const id = current.revision.revisionId;
        await this.edit(state => { const note = state.records.find(note => note.revision.revisionId === id); if (note) note.failure = String(error); }).catch(console.error);
        const backoff = Math.min(30_000, 250 * 2 ** this.failures++);
        this.retry = setTimeout(() => this.wake(), Math.random() * backoff);
      }
    } finally { this.running.delete(session); if (this.changed && this.session === session) this.wake(); }
  }
}
