# Surf Ace Notes

Status: Normative. The product owner explicitly approved this short Notes
specification via Harklight on December 29, 2026 at 10:41 PM PST:
“Approve spec — proceed to Step 2”.

This is the canonical Notes contract referenced by [DESIGN.md](../DESIGN.md).
It replaces the annotation authority, reading, notification, retention and
pane-lock provisions identified there. Unrelated display, wire/control,
presentation, discovery, identity, recovery and lifecycle requirements remain
in force. The migration and implementation order below preserves existing work.

## A note is a saved view

A display gives each note a permanent ID that it can mint offline. Each save
creates a complete, immutable revision. An explicit edit identifies its parent
revision. A fresh note starts empty even on a previously marked view.

A revision contains optional text and one or more captured views as applicable.
Each view retains its clean image, ready-to-view marked preview, and ink. The
versioned format declares logical viewport points from the top left, image
pixels per point, and the presentation revision. Keep the original pane and
entry IDs, the stable conversation reference attached by `show`, and available
URL, page, scroll and selection context. The saved view stays intact when a
pane changes, closes, or is renumbered. Open ink on its saved view. A URL or
entry ID alone cannot establish that the current pixels match.

## Writing and saving

The composer holds the captured view and owns drawing input. The pane can
receive new content while a note is open. Keep the draft on its original view
and offer the new view separately. Drafts stay on the display, survive relaunch
and can be parked and resumed. Pausing never sends a notification. The composer
supports typed text, ink, undo, erase and cancel, plus a blank sheet on every
supported Notes display, including Vision Pro. A pane marker and recent notes
list reopen the saved view and its replies.

**Save / Done** durably keeps the note on the display, including offline, and
queues it for fleet sync. It never wakes anyone. Show local save, fleet receipt,
agent acceptance and answer as distinct states. Show failed saves and failed
transfers, keep the work recoverable, and offer retry. Local drafts are private
to the device. Synced notes are readable by agents in the fleet.

## Sending and answering

**Send** saves the note and creates a request with its own permanent ID pointing
to the exact saved revision. Route it to the conversation that supplied the
captured entry. When the reference is absent or the conversation has retired,
put the request in a visible unassigned queue. Make the request durable and
queryable before notifying anyone. The optional Tightbeam bridge directly wakes
an idle destination session. `surf-ace notes wait` lets any harness block for
its next available request. A lost notification leaves the request available
through the store.

`notes list` finds saved notes and outstanding requests, including unassigned
work. `notes get` returns the saved revision, context, preview, clean image and
ink. `notes accept` records one responder for a request. `notes reply` adds an
independently identified reply to the request and shows it on the note. A retry
returns the same result. A later edit cannot change what was sent or erase a
reply. Reading a note or feed entry leaves the request untouched.

When the exact accepting conversation is confirmed retired before any reply,
return the same request and its original sent revision to the visible
unassigned queue. Another agent may accept and reply, with at most one current
responder. Preserve acceptance and durable receipt history and the note's other replies.
Leave work with an identifiable active accepting conversation untouched. A stale
retry or retirement signal must not release a different current responder, and
a concurrent reply must not be erased.

## Fleet authority and retention

The fleet note store is authoritative for revisions, requests and replies.
Writes over the existing outbound session are durable and idempotent. Keep
pending writes on the display until a durable fleet receipt. A feed is a
derived view and can be trimmed regardless of readers. After a gap, query the
store by ID or for outstanding work. Unread entries, cursors and acknowledgements
cannot block a save. If fleet storage is exhausted, report the transfer failure
and retain the local original for retry.

Keep closed notes, their original views and their request history for 30 days
after closure. A reply changes the request to answered. The note remains open
until it is closed. Open notes are never automatically deleted.

Preserve existing saved drawings and all undelivered work at each upgrade.
Keep old saved records readable with their original context and retry pending
delivery without duplication. Change feed retention only after that material
is durably accessible independently of the feed.

## Migration and implementation order

1. **Step 1 — portable captures and preservation.** Keep the existing drawing
   path and durable journal during migration. Saved drawings remain readable
   with their original context. Undelivered work keeps its original identity
   and ordered retry, including across relaunch, upgrade and final pane/window
   close. Local Done saves and exits even when delivery is deferred. Keep the
   existing journal's deduplication, explicit gaps, independent consumer
   acknowledgements and resume positions while it remains the authority for
   that material. [DESIGN §4.10](../DESIGN.md#410-durable-registry-annotation-journal-and-any-agent-subscription-post-v025)
   retains that journal's transitional normative contract. The existing pane drawing lock is a transitional drawing-path
   behavior, not the Notes composer's lock.
2. **Step 2 — store, Send and replies.** Implement the note store and the
   list/get/accept/reply/wait path, Send routing, unassigned work and the
   optional idle-session bridge under this specification. Do not make feed
   retention independent of readers until existing saved drawings and
   undelivered material are durably accessible independently of that feed.
   A transport receipt or a feed acknowledgement is not agent acceptance or
   an answer.
3. **Step 3 — composer.** Implement the approved writing-and-saving behavior:
   typed text and ink, undo, erase, cancel, park/resume, blank sheet on every
   supported Notes display including Vision Pro, pane marker and recent notes.
   The lock belongs only to the composer holding the captured view; new pane
   content does not replace that draft. These requirements are normative now;
   this order does not claim that the composer has already shipped.

Publishing this specification does not change the Step 1 release or its
runtime behavior. It authorizes the staged Notes implementation; it does not
remove compatibility or delivery obligations during the transition.
