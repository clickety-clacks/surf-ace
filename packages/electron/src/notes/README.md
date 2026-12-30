# Display Notes outbox

Done saves quietly. Send adds a permanent request ID in the same local
transaction as the immutable revision and original clean and marked bytes.
Delivery commits the revision before sending that request. Each retry reuses
these identities and bytes; wire call and transfer IDs may change. Local
records live in installation custody outside pane/window history, including
when their original pane closes. Fleet binding is committed before a wire
attempt and prevents an uncertain write from following a fleet move.

The service must advertise `notes: ["store-v1"]`. Without it, Notes work stays
local and the existing drawing journal continues normally. Receipt, acceptance
and answer are separate states. A coalesced change-feed notification causes a
store query; replies come from the store, never from the notification itself.
The status control retries sync without minting another request.

Local migration copies saved frames and pending journal frames in original
order, preserving source event, epoch and sequence where available. It never
acknowledges or retires legacy delivery. Original records remain available
until service and display migration evidence have been joined. Neither these
local copies nor an individual receipt authorizes changing legacy retention.

Send remains available after Done and queues a request for that saved view.
A retried local save reuses its revision when the captured content is unchanged;
changed ink creates a child revision and cannot mutate an earlier request.
Captured selection, scroll, provenance and available page context belong to
that original revision. Replies are displayed separately from transport status.
Raw local migration input is archived durably before conversion or legacy
queue removal, so a failed preview conversion can be retried after relaunch.
