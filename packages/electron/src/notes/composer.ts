import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { Store, current, panes, type State } from "../model.js";
import type { AnnotationSource, CompletedAnnotationFrame } from "../annotations/outbox.js";
import { emptyNotes, noteStatus, saveNote, type LocalNote } from "./outbox.js";

export type NoteDraft = {
  id: string;
  source: AnnotationSource;
  origin: Record<string, unknown>;
  frame: CompletedAnnotationFrame;
  text: string;
  parent?: LocalNote;
  viewIndex?: number;
};
type Command = { action: string; viewIndex?: number; id?: string; text?: string; strokes?: CompletedAnnotationFrame["strokes"]; preview?: string };

/** Draft writes are installation transactions; the delivery driver never reads drafts. */
export class NotesComposer {
  private window?: BrowserWindow;
  private active?: string;
  private quitting = false;
  private opening?: Promise<void>;
  private paneFilter?: { windowRef: string; paneRef: string; entryId: string };
  constructor(private store: Store,
    private capture: (windowRef: string, paneRef: string) => Promise<CompletedAnnotationFrame>,
    private changed: () => void,
    private viewChanged: (draft: NoteDraft) => boolean) {
    app.on("before-quit", event => {
      if (!this.window || this.window.isDestroyed()) return;
      event.preventDefault();
      this.quitting = true;
      this.window.webContents.send("surf-ace-notes-close");
    });
    ipcMain.handle("surf-ace-notes", async (event, command: Command) => {
      if (event.sender !== this.window?.webContents) return;
      return this.command(command);
    });
  }
  private async transaction(edit: (state: State) => void) {
    await this.store.order(async () => {
      const state = structuredClone(this.store.state);
      edit(state);
      await this.store.save(state);
    });
  }
  private async show() {
    if (!this.window || this.window.isDestroyed()) {
      const window = this.window = new BrowserWindow({ width: 960, height: 800, title: "Surf Ace Notes",
        webPreferences: { preload: join(__dirname, "viewer", "notes-preload.cjs"), contextIsolation: true, nodeIntegration: false } });
      window.on("close", event => {
        event.preventDefault();
        window.webContents.send("surf-ace-notes-close");
      });
      window.on("closed", () => { if (this.window === window) { this.window = undefined; this.active = undefined; } });
      // Closing parks: every completed text/ink change has already been queued for a local transaction.
      await window.loadURL("surf-view://app/notes.html");
    }
    this.window.show();
    this.window.focus();
    this.refresh();
  }
  async open(action: string, windowRef: string, paneRef: string, preserveEditor = true) {
    if (!preserveEditor) return this.openPrepared(action, windowRef, paneRef);
    const previous = this.opening;
    const operation = (async () => {
      // Overlapping external requests share the earlier outcome. A failed flush
      // must reject every request already waiting on that transition.
      if (previous) await previous;
      await this.openExternal(action, windowRef, paneRef);
    })();
    this.opening = operation;
    const clear = () => { if (this.opening === operation) this.opening = undefined; };
    operation.then(clear, clear);
    return operation;
  }
  private async openExternal(action: string, windowRef: string, paneRef: string) {
    const contents = this.window && !this.window.isDestroyed() ? this.window.webContents : undefined;
    // Pane/menu entry points must preserve renderer-only edits before changing ownership.
    // Internal currentView already flushed its own renderer before entering this command.
    if (contents) await contents.executeJavaScript("window.prepareNotesNavigation?.()");
    let opened = false;
    try {
      await this.openPrepared(action, windowRef, paneRef);
      opened = true;
    } finally {
      if (contents && !contents.isDestroyed()) await contents.executeJavaScript(`window.releaseNotesNavigation?.(${opened})`);
    }
  }
  private async openPrepared(action: string, windowRef: string, paneRef: string) {
    this.paneFilter = undefined;
    if (action === "recentNotes" || action === "paneNotes") {
      this.active = undefined;
      if (action === "paneNotes") {
        const pane = this.store.state.windows.find(window => window.ref === windowRef);
        const local = pane && panes(pane.tree).find(pane => pane.ref === paneRef);
        if (local) this.paneFilter = { windowRef, paneRef, entryId: current(local)?.entryId ?? local.blankEntryId };
      }
    } else {
      const state = this.store.state;
      const window = state.names.find(window => window.ref === windowRef);
      const pane = window?.panes.find(pane => pane.ref === paneRef);
      let frame: CompletedAnnotationFrame;
      if (action === "blankNote") {
        // Chromium paints the blank sheet below; no source pixels or routing are inherited.
        frame = { frameId: randomUUID(), contextKey: randomUUID(), entryId: randomUUID(), formatVersion: 1,
          coordinateSpace: "viewport-points", presentationRevision: 0, viewport: { x: 0, y: 0, width: 800, height: 600,
            scale: 1, scrollOffset: { x: 0, y: 0 } }, openedAt: Date.now(), updatedAt: Date.now(), strokes: [], image: "" };
      } else frame = await this.capture(windowRef, paneRef);
      const draft: NoteDraft = { id: randomUUID(), frame, text: "", source: {
        windowRef, paneRef, fleetId: state.binding?.fleetId ?? state.selectedFleet ?? null,
        windowAssignment: window && { id: window.windowId, generation: window.windowGeneration },
        paneAssignment: pane && { id: pane.paneId, generation: pane.paneGeneration },
      }, origin: { installationId: state.binding?.installationId } };
      await this.transaction(state => { (state.noteDrafts ??= []).push(draft); });
      this.active = draft.id;
    }
    await this.show();
  }
  private snapshot() {
    const state = this.store.state;
    const records = state.notes?.records ?? [];
    return {
      active: state.noteDrafts?.find(draft => draft.id === this.active),
      drafts: (state.noteDrafts ?? []).map(draft => ({ id: draft.id, text: draft.text, openedAt: draft.frame.openedAt })),
      notes: records.filter(note => !this.paneFilter || note.revision.views.some(view =>
        view.origin.windowRef === this.paneFilter!.windowRef && view.origin.paneRef === this.paneFilter!.paneRef) ||
          (note.migration?.source.windowRef === this.paneFilter.windowRef && note.migration.source.paneRef === this.paneFilter.paneRef))
        .sort((a, b) => b.revision.savedAt - a.revision.savedAt)
        .map(note => ({ id: note.revision.revisionId, revision: note.revision, assets: note.assets,
          status: noteStatus(note), replies: note.history?.replies ?? [], legacy: note.migration?.frame })),
      newView: (() => {
        const draft = state.noteDrafts?.find(draft => draft.id === this.active);
        return !!draft && this.viewChanged(draft);
      })(),
    };
  }
  refresh() {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send("surf-ace-notes-state", this.snapshot());
  }
  private async command(command: Command) {
    if (command.action === "read") return this.snapshot();
    if (command.action === "close") {
      this.window?.destroy();
      if (this.quitting) app.quit();
      return;
    }
    if (command.action === "retry") { this.changed(); return this.snapshot(); }
    if (command.action === "resume") { this.active = command.id; return this.snapshot(); }
    if (command.action === "currentView") {
      const draft = this.store.state.noteDrafts?.find(draft => draft.id === command.id);
      if (draft) await this.open("newNote", draft.source.windowRef, draft.source.paneRef, false);
      return this.snapshot();
    }
    if (command.action === "edit" || command.action === "sendSaved") {
      const note = this.store.state.notes?.records.find(note => note.revision.revisionId === command.id);
      if (!note) throw new Error("Saved note unavailable");
      if (command.action === "sendSaved") {
        await this.transaction(state => {
          const saved = state.notes!.records.find(saved => saved.revision.revisionId === command.id)!;
          if (!saved.requestId) {
            saved.requestId = randomUUID();
            saved.requestViewId = saved.revision.views[command.viewIndex ?? 0]?.viewId ?? null;
          }
        });
        this.changed(); return this.snapshot();
      }
      const viewIndex = command.viewIndex ?? 0;
      const view = note.revision.views[viewIndex];
      if (!view) throw new Error("Original legacy drawing remains available; editing needs its recovered portable view");
      const draft: NoteDraft = { id: randomUUID(), text: note.revision.text ?? "", parent: structuredClone(note), viewIndex,
        source: { fleetId: note.fleetId, windowRef: String(view.origin.windowRef ?? ""), paneRef: String(view.origin.paneRef ?? ""),
          windowAssignment: view.origin.windowAssignment as AnnotationSource["windowAssignment"],
          paneAssignment: view.origin.paneAssignment as AnnotationSource["paneAssignment"] },
        origin: view.origin, frame: { frameId: randomUUID(), contextKey: String(view.context.contextKey ?? randomUUID()),
          entryId: String(view.origin.entryId ?? ""), formatVersion: 1, coordinateSpace: "viewport-points",
          presentationRevision: view.presentationRevision, viewport: view.viewport, image: note.assets[view.cleanImage.sha256]!,
          markedPreview: note.assets[view.markedPreview.sha256], strokes: structuredClone(view.strokes),
          notesContext: view.context, conversationRef: view.conversationRef,
          url: typeof view.context.url === "string" ? view.context.url : undefined,
          openedAt: typeof view.context.openedAt === "number" ? view.context.openedAt : Date.now(), updatedAt: Date.now() } };
      if (!draft.frame.image) throw new Error("The original capture is unavailable locally; retry sync");
      await this.transaction(state => { (state.noteDrafts ??= []).push(draft); });
      this.active = draft.id; return this.snapshot();
    }
    await this.transaction(state => {
      const draft = state.noteDrafts?.find(draft => draft.id === command.id);
      if (!draft) {
        const committed = state.notes?.records.find(note => note.composerDraftId === command.id);
        if (committed && (command.action === "done" || command.action === "send")) {
          if (command.action === "send") committed.requestId ??= randomUUID();
          return;
        }
        throw new Error("Draft unavailable");
      }
      if (command.action === "blankImage" && !draft.frame.image && command.preview) draft.frame.image = command.preview;
      if (command.action === "update" || command.action === "done" || command.action === "send" || command.action === "park") {
        if (command.text !== undefined) draft.text = command.text;
        if (command.strokes) draft.frame.strokes = command.strokes;
        if (command.preview) draft.frame.markedPreview = command.preview;
        draft.frame.updatedAt = Date.now();
      }
      if (command.action === "done" || command.action === "send") {
        if (!draft.frame.image && command.preview) draft.frame.image = command.preview;
        const saved = saveNote(state.notes ??= emptyNotes(), draft.frame, draft.source, draft.origin,
          command.action === "send", draft.text);
        // Composer revisions are independent of the legacy journal. Historical
        // source context is preserved, but its event must never be rebound to an edit.
        saved.composerDraftId = draft.id;
        saved.savePrepared = true;
        saved.journalLinked = true;
        if (draft.parent) {
          saved.revision.noteId = draft.parent.revision.noteId;
          saved.revision.parentRevisionId = draft.parent.revision.revisionId;
          const viewIndex = draft.viewIndex ?? 0;
          const edited = saved.revision.views[0]!;
          const originalViews = structuredClone(draft.parent.revision.views);
          originalViews[viewIndex] = { ...originalViews[viewIndex]!, strokes: edited.strokes, markedPreview: edited.markedPreview };
          saved.revision.views = originalViews;
          saved.assets = { ...draft.parent.assets, ...saved.assets };
        }
        saved.requestViewId = saved.revision.views[draft.viewIndex ?? 0]?.viewId ?? null;
      }
      if (["done", "send", "cancel"].includes(command.action)) state.noteDrafts = state.noteDrafts!.filter(item => item.id !== draft.id);
    });
    if (["park", "cancel", "done", "send"].includes(command.action)) this.active = undefined;
    if (command.action === "done" || command.action === "send") this.changed();
    return this.snapshot();
  }
}
