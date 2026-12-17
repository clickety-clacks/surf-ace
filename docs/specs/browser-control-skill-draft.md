## Control a web page

```sh
surf-ace snapshot 114                      # inspect the page and get element refs (@e1, @e2, ...)
surf-ace snapshot 114 --interactive        # flat list of actionable elements only
surf-ace click 114 @e7                     # click an element by ref
surf-ace fill 114 @e4 "ada@example.com"    # replace an editable field's value
surf-ace type 114 @e4 "hello"              # type key by key into a ref (or focused element if omitted)
surf-ace press 114 Enter                   # press a key or modifier chord (e.g. Shift+Tab, Control+a)
surf-ace select 114 @e9 "Canada"           # choose <select> option values or labels
surf-ace scroll 114 down                   # scroll the page (default 80% of viewport height/width)
surf-ace scroll 114 @e7 --into-view        # scroll an element into view
surf-ace click 114 420,310                 # click viewport points (from a capture)
surf-ace back 114                          # navigate back in the page's session history
surf-ace forward 114                       # navigate forward in the page's session history
surf-ace reload 114                        # reload the current page
```

Work in a `snapshot`, act, `snapshot` loop. `snapshot` returns the page's
`browser.view`, `browser.frames`, `browser.nodes`, and a readable text
`outline` with `@eN` refs. After an act, read `state`, `browser.hit`, and
`browser.view.loading`: `dispatched` means the input or navigation command was
delivered to the browser engine, not that the page finished loading or saved
data. Check `browser.hit.matched` on clicks to see whether the intended element
or a covering element (such as a banner or modal) received the click.

Every browser act is checked against your last observed view of that pane from
`snapshot`, a completed `capture`, or a `dispatched` act. If you have not yet
observed the pane, the CLI refuses locally with `no_view` without sending a
request. If the page, entry, or element changed since your last observation, the
display returns `stale_view` or `stale_ref` and the CLI does not advance its
saved view; run `snapshot` (or `capture`) to look again before acting.

For canvas, WebGL, maps, or other non-DOM surfaces, take a `capture` first and
act with viewport-point coordinates (`X,Y` in `click` or `scroll --at X,Y`).
For an ordinary capture, convert PNG pixel `(px, py)` to viewport points as
`(px / viewport.scale, py / viewport.scale)`. When a capture includes
`composition` (Linux appliance compositor), subtract `pixelRect.x` and
`pixelRect.y`, undo `rotation` about the pixel rectangle, and divide by
`composition.scale`.

`back` and `forward` drive the page's own session history, whereas
`history ADDRESS back|forward` moves between Surf Ace's committed pane entries.
On Apple displays, page navigations—including followed links, form submissions,
`back`, and `forward`—are recorded as new Surf Ace pane history entries (which
also clears Surf Ace forward entries), and `reload` re-renders the current
entry. On Electron displays, page navigations stay inside the page's session
history without changing the pane entry.

Text actions (`type`, `fill`, `press` with a ref) and clicks on focusable
elements move keyboard focus within that page without stealing OS window focus
or moving the physical pointer. If a person is typing in the same pane at the
same time, focus inside that page is shared; separate panes have independent
focus.

On Electron displays, a JavaScript dialog (`alert`, `confirm`, `prompt`,
`beforeunload`) or an unresponsive renderer causes acts on that pane to return
`pending` with `browser.blockedBy` (and `browser.dialog` when known), while
snapshots fail with `page_blocked`. Use `surf-ace status REQUEST_ID` to read
the final result once the person dismisses the dialog or the page recovers. On
Apple displays, Surf Ace's web views show no JavaScript dialog panels: WebKit
completes them immediately (`alert()` returns, `confirm()` returns `false`,
`prompt()` returns `null`), so confirm-gated buttons always take the Cancel
path and no `pending` dialog state occurs.

If `status` or `retry` returns `state: "unknown"` with `code:
"display_restarted"`, the display process restarted before the action could be
confirmed. The CLI refuses to replay it because whether the input reached the
page cannot be known; inspect the page with `snapshot` or `capture` before
acting again.

`type` and `fill` text is saved in the caller's CLI state root alongside other
request inputs so `requests`, `status`, and `retry` can identify and replay
confirmed uncommitted requests.

### Platform limits

- **Electron (macOS and Linux):** Native OS dialogs (file chooser, print, HTTP
  authentication), permission prompts, and drag and drop cannot be operated.
  JavaScript dialogs block the pane until the person answers them on screen
  (acts report `pending` meanwhile). Clicking a `target=_blank` or
  `window.open` link opens the system browser, which the OS brings forward, as
  when the person clicks it. `select` dispatches synthetic `input` and `change`
  events; use `select` rather than `click` on `<select>` elements.
- **Apple (iOS, iPadOS, visionOS; tvOS does not advertise browser actions):**
  - Native system UI cannot be operated: file and photo pickers, camera
    capture, share sheets, passkey and WebAuthn prompts, Apple Pay, sign-in
    sheets, print, permission prompts, link previews, text-selection menus, and
    the software keyboard (no autocorrect or IME). `select` avoids the native
    picker for `<select>`, and date/time inputs can be set with `fill` using
    ISO value format.
  - Dispatched events are synthetic (`isTrusted === false`), so sites checking
    `isTrusted`, some bot defenses, and features requiring a real user gesture
    (popups, fullscreen, clipboard access, audible autoplay, script-opened file
    pickers, pointer lock, Web Share, Payment Request) may ignore or refuse
    agent input.
  - JavaScript dialogs are answered automatically (`confirm()` returns `false`,
    `prompt()` returns `null`).
  - Keyboard default actions are emulated only for `Enter`, `Space`, `Tab`,
    `Shift+Tab`, `Backspace`, `Delete`, arrow keys, `Home`, `End`,
    `Control+a`, `Meta+a`, single characters in editable text, `PageUp`, and
    `PageDown`; other keys dispatch key events only.
  - No `:hover` styles or hover-only menus are triggered.
  - Inner element scrolling uses `scrollBy`, so widgets that scroll only on
    wheel or touch gestures do not move.
  - Sandboxed or unscriptable frames appear with `available: false` and fail
    with `frame_unavailable`.
  - Coordinate mapping into iframes uses layout boxes and does not account for
    CSS transforms on an iframe or its ancestors.
  - Frame stitching uses `postMessage`, which is visible to the page's own
    `message` listeners.
  - Unfocused split panes or background window scenes follow WebKit's native
    focus state rather than emulating `:focus` styling.
  - WebKit exposes no hang signal, so a busy script or suspended content
    process holds acts on that pane without returning `pending`; nothing runs
    while iPadOS suspends the app.
