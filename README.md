# Surf Ace

Surf Ace is a fleet of agent-driven displays. The fleet service owns durable
names and forwards commands. Each display owns its layout, work, and
presentation, and opens one outbound connection to the service. Electron
displays run on Linux and macOS. iOS, iPadOS and visionOS are supported.
Apple TV is unsupported in this release.

## Use the CLI

Use the [Surf Ace skill](./integrations/tightbeam/skills/surf-ace/SKILL.md) from
the same release as the CLI. The CLI discovers the fleet service on the local
network. If multicast is unavailable, supply its URL at runtime:

```sh
export SURF_ACE_URL='ws://<service-host>:<port>/ws'
surf-ace list
surf-ace show 1 https://example.com/
```

Replace `1` with a pane number or full address from the directory. Use `status` with the
request ID from a show while the display saves or renders it. Use `capture`
to write the actual presentation to a PNG, and `read` for the current content
record. Annotations use the fleet journal, with separate resume and
acknowledgement for each reader.

## Install

Download the platform assets, matching skill, manifest and checksum file from
the same release. Verify the complete set using `sha256sum -c SHA256SUMS` on
Linux or `shasum -a 256 -c SHA256SUMS` on macOS.

- Extract the CLI archive and put `surf-ace-cli/bin/surf-ace` on your PATH.
- Extract the Linux desktop ZIP and run `Surf Ace/surf-ace`.
- Extract the macOS desktop ZIP into `/Applications` as `Surf Ace.app`.
- The Linux server archive includes `docs/OPERATIONS.md` for preparing the
  separate primary and witness databases and starting the packaged service.
- Linux appliances also use the matching compositor archive.
- Apple builds are distributed separately from desktop downloads. If you have
  received a beta invitation, install the Apple app through TestFlight.

## Upgrade

The first outbound release begins with fresh service and client state. When
upgrading between outbound builds, keep both databases and the display and
CLI profiles. Stop the serving process before replacing its executable, and
follow the operations guide to restart it. The new build restores the same
fleet identities, pane addresses, layout, content, history, and pending
annotation deliveries.
