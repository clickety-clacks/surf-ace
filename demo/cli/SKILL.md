---
name: surf-ace-demo
description: Drive a pane in the outbound Surf Ace demonstration using the standalone surf-ace CLI.
---

# Surf Ace demonstration

Use the demo build of `surf-ace`. Run `surf-ace --help` for syntax and fleet
location options. Keep the same CLI state directory when following up on a
request. If the CLI reports `fleet_mismatch`, check the intended fleet
location. To deliberately join a different fleet, select a fresh
`SURF_ACE_DEMO_STATE` directory.

1. Run `surf-ace list` and choose an online pane by its number or full label.
2. Open a website with `surf-ace show 114 https://example.com/`. To show a
   PDF, use `surf-ace show bg114 --pdf document.pdf`. The same two address
   formats work for both commands.
3. Read the returned state. `committed` confirms the edit, `loaded` confirms
   navigation, and `displayed` confirms observed presentation. For
   `pending` or `unknown`, run `surf-ace status REQUEST_ID` with the
   returned `requestId`. Check status before considering another edit.
   An `unknown` result may already have committed.
4. Use `surf-ace inspect bg114` to read the pane's history and current entry.
   Use `surf-ace capture bg114 --out pane.png` for the matching PNG and
   geometry. If capture returns `pending`, status writes the PNG to the
   original output path when the bytes are ready.

Use `surf-ace split bg114` to add a sibling pane, `surf-ace open bg114` to
add a window with one pane on that display, and `surf-ace close bg114` to
close a pane and its window if it was the last pane. Run `list` to find the
newly confirmed names. If a target is stale or offline, read the directory
again and confirm the intended pane before starting a fresh command.
