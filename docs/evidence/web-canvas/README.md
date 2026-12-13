# Browser canvas rendering evidence

These captures check the request that ordinary websites render readably in Surf Ace,
including documents without an author background. They exercise the real pane
renderers and browser engines, with isolated test state and no existing user panes.

The Apple host previously disabled WebKit's opaque canvas for every page. Desktop
webview guests also default to transparent in Electron: a white CSS backing hid the
problem for light documents but made a dark-scheme document white-on-white. Both
clients now let the browser engine paint its normal canvas. Built-in presentations
retain their existing composition; no site rules or document/CSS injection are used.

## Results

- iPad Pro 11-inch simulator, iOS 27.0: hosted rendering acceptance passed, eight
  page/appearance combinations, 16 pane/reference screenshots. The production
  `SurfAceSurfaceHostView` is compared with an unmodified `WKWebView` at matching
  viewport and page scale. Default canvas pixels match; plain documents remain
  white and dark-scheme documents use WebKit's dark canvas.
- macOS desktop, Electron 42.0.1: eight combinations passed against ordinary
  Chromium windows. The production renderer and guest preload load real pages,
  using an isolated bootstrap/profile. Loaded text and canvas colors are checked.
  The screenshots show the composed pane; transparent guest-only capture is not
  a valid screenshot oracle for a transformed guest.
- Reference captures use the native browser engines, without Safari/Chrome toolbar
  UI. This is rendering acceptance, not authentication or release acceptance.
- The Harklight captures show its unauthenticated sign-in response (a missing
  one-use sign-in link), exactly as the reference does. No sign-in token is used.
- The real standard website is the [original World Wide Web project page](https://www.w3.org/History/19921103-hypertext/hypertext/WWW/TheProject.html),
  whose dark text relies on the browser's default white canvas.

## Shared visionOS host: remaining verification gap

The shared Apple host change also applies to visionOS. A private visionOS simulator
rendering run could not reach execution: the existing `SurfAceRuntime.swift:2245`
uses `UIScreen.main.scale`, which the visionOS SDK rejects as unavailable. That
line is unchanged from the base branch. No visionOS rendering pass is claimed.
The build diagnostic and private probe configuration are retained with the work
item's evidence artifact. Resolving that pre-existing platform build issue is
outside this canvas change.

## Before the desktop change

The dark-scheme page rendered white text over the host's white backing:

![Before: dark-scheme guest on white backing](desktop/before-dark-scheme.png)

## Screenshot comparisons

Each pair shows the Surf Ace pane followed by the browser-engine reference. The
small type-size difference on desktop is Surf Ace's existing 85% page scale.

### iPad simulator

<details><summary>Light appearance — No author background</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-light-plain.png) | ![Reference](ios/browser-light-plain.png) |

</details>

<details><summary>Light appearance — Declared dark color scheme</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-light-dark-scheme.png) | ![Reference](ios/browser-light-dark-scheme.png) |

</details>

<details><summary>Light appearance — World Wide Web project</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-light-standard-site.png) | ![Reference](ios/browser-light-standard-site.png) |

</details>

<details><summary>Light appearance — Harklight sign-in response</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-light-sign-in.png) | ![Reference](ios/browser-light-sign-in.png) |

</details>

<details><summary>Dark appearance — No author background</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-dark-plain.png) | ![Reference](ios/browser-dark-plain.png) |

</details>

<details><summary>Dark appearance — Declared dark color scheme</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-dark-dark-scheme.png) | ![Reference](ios/browser-dark-dark-scheme.png) |

</details>

<details><summary>Dark appearance — World Wide Web project</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-dark-standard-site.png) | ![Reference](ios/browser-dark-standard-site.png) |

</details>

<details><summary>Dark appearance — Harklight sign-in response</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](ios/pane-dark-sign-in.png) | ![Reference](ios/browser-dark-sign-in.png) |

</details>

### Desktop

<details><summary>Light appearance — No author background</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-light-plain.png) | ![Reference](desktop/browser-light-plain.png) |

</details>

<details><summary>Light appearance — Declared dark color scheme</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-light-dark-scheme.png) | ![Reference](desktop/browser-light-dark-scheme.png) |

</details>

<details><summary>Light appearance — World Wide Web project</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-light-standard-site.png) | ![Reference](desktop/browser-light-standard-site.png) |

</details>

<details><summary>Light appearance — Harklight sign-in response</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-light-sign-in.png) | ![Reference](desktop/browser-light-sign-in.png) |

</details>

<details><summary>Dark appearance — No author background</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-dark-plain.png) | ![Reference](desktop/browser-dark-plain.png) |

</details>

<details><summary>Dark appearance — Declared dark color scheme</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-dark-dark-scheme.png) | ![Reference](desktop/browser-dark-dark-scheme.png) |

</details>

<details><summary>Dark appearance — World Wide Web project</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-dark-standard-site.png) | ![Reference](desktop/browser-dark-standard-site.png) |

</details>

<details><summary>Dark appearance — Harklight sign-in response</summary>

| Surf Ace | Browser reference |
| --- | --- |
| ![Pane](desktop/pane-dark-sign-in.png) | ![Reference](desktop/browser-dark-sign-in.png) |

</details>

