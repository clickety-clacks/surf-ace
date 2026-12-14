# @surf-ace/protocol

Shared Surf Ace wire types and the extracted JSON Schema from `DESIGN.md`.

## Queued operation status

A lockless controller offers `surf-ace.operation-blocked.v1` in the
`pair.request` protocol features. Supporting Electron endpoints advertise
the same feature in the pair capabilities. The offer lets the endpoint report
a queue wait even during the pair request itself.

`event.operation_blocked` is scoped to the requesting socket. Its payload
contains the original `requestId`, the `surfaceId`, a human-readable
`message`, and an ordered `openChanges` list. Each list item has `operation`
and `startedAtMs`, a Unix epoch timestamp in milliseconds. The endpoint sends
at most one event for each queued request and sends none to callers that omit
the feature. The request keeps its original queue position and terminal
reply. The event does not acknowledge or change a durable receipt.

In `surface.describe` v1, a pending application-state save has an ordinary
`blocked_by_saving_application_state_since_<time>` limitation, followed by
one or more `save_surface_<part>` limitations. A surface ID is encoded in
byte order, high nibble first, with letters `a` through `p` for values 0
through 15. Parts concatenate in order. `save_surface_shared` identifies
a client-wide save without a single source surface. These are valid v1
limitation codes, and the original blocker code carries the save and start
time for older clients. A pending save can appear in describe even when
there is no queued request. Describe reports the oldest active instance
of each operation and source surface.

## Outbound fleet product

Use [outbound.schema.json](outbound.schema.json) for the flat v1 envelopes on
the joined fleet connection. The product contract is
[the outbound product specification](../../specs/outbound-display-product.md).
Examples are in [outbound-v1.json](vectors/outbound-v1.json), including saved
targets, pending handoff, status, release, native intent and historical
annotation delivery. The native lookup `native.status {targetId}` returns
the registered epoch on the original pane. Apply with `initial_apply` for
an explicit first application. Resume and restore keep their reason values.

The inventory recovery examples give the accepted revision and creation
reference high-water mark after an announce rolls back or changes
an accepted snapshot. The `retiredRefs` list covers every submitted
live claim that is terminal, including child panes, and excludes
release intents. Keep the same installation and preserve matching
assignments. Withdraw uncertain badges, retain local content and use
new private references above `highestRef` for the terminal claims.
Persist the corrected snapshot above `acceptedRevision` before
announcing it. An exact replay at the accepted revision still
recovers the original assignment. An inventory `stale_assignment`
identifies the rejected `ref`.

For a claim of a previously retired ref, `retired_ref` carries
`acceptedRevision`, `highestRef`, `retiredRefs` and the first rejected
`ref`. If an announce releases a window and claims its child pane
under a different window in the same transaction, `retired_ref`
carries only that child `ref`. The transaction rolls back,
so retain the last accepted inventory and its assignments.

Keep the creation provenance from the restored snapshot until the
saved fleet first reconciles it. The welcome's `highestRef` is the
greatest reference already accepted, so advance the next reference
with `max(nextRef, highestRef + 1)` using exact integer arithmetic.
For example, a restored counter of 6 can issue offline refs 6 and 7
before reconnecting. The counter is already 8 when the fleet reports
`highestRef: "7"`. Use the recorded creation provenance to identify
the collision even though the current counter is above the high-water mark.

Re-key those unverified offline creations above the high-water mark
before the first repaired announce, including pending local closes.
Carry their content and close intent to the fresh refs and leave the
colliding fleet refs reserved. Preserve verified assignments and exact
previously sent inventory replays. Keep original source refs and
assignments on journal records already attributed or sent. For
never-submitted records belonging to distinct recovered work, bind
their source to the repaired ref before their first append.

The existing TypeScript package exposes the generated definitions and the
binary codec at `@surf-ace/protocol/outbound`. After editing the schema run
`node packages/protocol/scripts/generate-outbound-types.mjs`. The product
vectors allow Rust and Swift to verify against the same schema and
[interleaved frame sequence](vectors/outbound-binary-v1.json).

One complete binary WebSocket message is 16 raw UUID octets, an eight-byte
big-endian unsigned offset, and the payload. The codec uses `bigint` for
offsets. Each hop grants credit with `transfer.ready`; send control JSON and
other complete part messages between binary parts. Transfer IDs are
hop-local. The descriptor's content digest is stable across hops.
A part scheduling quantum is independent of the total file size.

The [qualification driver](../../scripts/qualification/outbound/README.md)
runs through the public CLI and records which packaged, fixture and screen
scenarios were exercised.
