# Outbound display demonstration

Mike approved building the demonstration in i7100 on 14 December 2026.
His fleet-wide requirement applies to both permanent window and pane IDs
and to the short names people use. The green-field decision in i7097
removes any need for migration or old protocol support.

Implementation stays isolated under `demo/` on `demo/outbound` for test use
only. It does not replace a deployed application or enter the release build.

## A display joins once

The fleet service advertises via Bonjour. A runtime service location works
across networks without multicast. Clients and the standalone CLI find the
same service. The display restores its own content first, then opens one
outbound WebSocket. All display control travels over that session. No display
control listener, agent-to-device fallback, device address baked into a build
or independent annotation destination exists in this design. Local viewer
assets use local loads or loopback HTTP where necessary. Appliance compositor
IPC stays on a local Unix-domain socket.

Only the active service publishes the directory and routes commands.
Rejoining replaces the old session route. Closing an old socket cannot
erase its successor. Bind each dispatch to the resolved fleet, owner,
window and pane IDs and their assignment generations. The service forwards
uploaded content and capture bytes over the same path as commands. The display owns its windows,
pane tree, content, history, presentation and the order of local and agent
edits. Two agents can both add to the same history. The service cannot
acknowledge an edit on behalf of a display. A command receipt, navigation
and a visible frame are different observations.

## One fleet allocator

One PostgreSQL-backed authority issues permanent installation, window and
pane IDs. Window and pane IDs share one durable increasing sequence.
No window or pane ID is ever issued to a second object in the
fleet. IDs need no host or window qualifier. Each canonical window token and
each pane number has at most one current owner across all installations,
including offline and pending reservations. In bg114, bg identifies one
window and 114 one pane. Both must agree on placement.

A display commits each new object with a private creation reference before
announcing its inventory. That reference survives retries and never appears
as an address. Offline creation is usable but unnamed. Enroll the installation
before claiming objects. Serialize claims and explicit releases per fleet.
Commit IDs, current assignments, generations, creation mappings and inventory
revision together, enforcing their uniqueness in storage. Repeated enrollment
replies cannot replace a saved identity. Repeated claims return the same
mapping or its terminal outcome. Time and random draws do not allocate IDs.

Save assignments locally before showing badges and confirming the current
inventory. Only confirmed names appear as addresses in the directory.
Listing, reconnecting and capturing cannot create or rename an object.
Disconnection, suspension, quit, restart, upgrade and missing inventory
entries never release names. Recover a committed reservation after a lost
reply. A stale session, snapshot or confirmation cannot undo a close.

Final close commits removal and release intent together. Withdraw the badge
from the presentation before sending release. Apply exact releases before
later claims. Reuse the shortest available window token in alphabetic order
and the lowest available positive pane number with fresh generations.
A delayed command or release cannot follow a reused label. Preserve reservations
when the outcome is unknown. Replacing the service keeps its authoritative
allocation history. Two addresses do not confer two writers. Independent
fleets have separate namespaces and cannot be combined by label.

## Use and recovery

Agents use one CLI by pane number or full address. Carry the resolved
assignment through dispatch. Persist request correlation and reconcile
interrupted operations with the original owner before repeating work.
A service outage interrupts remote control. Local viewing and interaction
continue. Report impairment and recover automatically with protocol
heartbeats, capped exponential backoff and jitter. A slow write or paint
does not declare the connection dead. Keep unrelated displays responsive
during file transfers. Do not queue edits for future occupants.

Open ordinary websites by top-level navigation in the pane’s own browser
with a normal browser canvas and the site’s protections intact. Never frame
the site. Render a real PDF. Return a capture of the requested presentation
with its identity and geometry, or report the specific failure.

## Demonstration evidence

Mike’s i7107 decision on 14 December 2026 selects the Electron desktop app
and the iPad simulator for this demonstration. Use multiple independent
Electron instances alongside the running iPad app in Simulator. No physical
iPad, signing or TestFlight is part of the demonstration. Pencil input,
physical rotation and real Wi-Fi switching belong to the full hardware build.
All other evidence requirements apply to this demonstration.

Exercise these displays through the public CLI. Join and
create windows and panes concurrently, including identical local counters
and offline work. List and capture before pushing. Check every assignment,
directory revision and displayed badge transition against actual screen
evidence. Prove distinct routes by number and full name. Interrupt allocation
before and after commit, reconnect, restart, close and reuse. Exercise late
messages, competing service instances, independent fleets and clock or ID
collisions. No transient duplicate or change to a surviving identity is
acceptable. Missing screen evidence leaves the visual claim open.

Restart the fleet service during a command and show one resulting edit,
continued local use and automatic recovery. Show two agents’ concurrent
pushes in history, a framing-protected page, a readable PDF and matching
captures while another display responds. Present the evidence for Mike’s
review before expanding the demonstration.

Keep the CLI transcript, continuous screen recordings and ordered traces
of allocations, retirements, directory revisions and badge changes. Include
loss after local save, before confirmation and between withdrawal and reuse.
Replay a stale command and release against a reassigned name. Check upgrade,
a restored copy and rolled-back state. Keep uncertain badges pending until
ownership is reconciled. Verify actual packaged listener bindings. Compare
responsiveness, transfer times, memory and idle CPU with the current product
under the same conditions. Report the measurements without new thresholds.
