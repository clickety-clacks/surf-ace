# @surf-ace/protocol

Shared outbound fleet wire definitions and Electron presentation types.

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

The existing TypeScript package exposes the generated definitions, the shared
key table ([browser-keys.json](browser-keys.json)) and the binary codec at
`@surf-ace/protocol/outbound`. After editing the schema run
`node packages/protocol/scripts/generate-outbound-types.mjs`. The product
vectors in [outbound-v1.json](vectors/outbound-v1.json) (including
browser-control exchanges) allow Rust and Swift to verify against the same
schema and [interleaved frame sequence](vectors/outbound-binary-v1.json).

One complete binary WebSocket message is 16 raw UUID octets, an eight-byte
big-endian unsigned offset, and the payload. The codec uses `bigint` for
offsets. Each hop grants credit with `transfer.ready`; send control JSON and
other complete part messages between binary parts. Transfer IDs are
hop-local. The descriptor's content digest is stable across hops.
A part scheduling quantum is independent of the total file size.

The [qualification driver](../../scripts/qualification/outbound/README.md)
runs through the public CLI and records which packaged, fixture and screen
scenarios were exercised.
