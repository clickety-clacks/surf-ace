#!/usr/bin/env python3
"""Serve two-site browser-control qualification fixtures for Surf Ace."""
import argparse
import html
import json
import signal
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit


BASE_CSS = """
html, body {
  font: 16px/1.45 system-ui, -apple-system, sans-serif;
  color: #162033;
  background: #f6f8fc;
  margin: 0;
  padding: 0;
}
main {
  max-width: 900px;
  margin: 0 auto;
  padding: 20px;
}
section, form, fieldset {
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 16px;
  margin-bottom: 16px;
}
label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
}
input[type="text"], input[type="password"], textarea, select, [contenteditable="true"] {
  display: block;
  width: 100%;
  max-width: 420px;
  box-sizing: border-box;
  padding: 8px;
  margin-top: 4px;
  margin-bottom: 12px;
  border: 2px solid #64748b;
  border-radius: 4px;
  font: inherit;
  background: #ffffff;
}
[contenteditable="true"] {
  min-height: 48px;
}
input:focus, textarea:focus, select:focus, [contenteditable="true"]:focus, button:focus, a:focus {
  outline: 3px solid rgb(255, 0, 128);
  outline-offset: 2px;
  background-color: rgb(255, 251, 214);
}
button {
  padding: 8px 14px;
  font: inherit;
  cursor: pointer;
  margin-right: 8px;
  margin-top: 6px;
}
pre {
  background: #0f172a;
  color: #e2e8f0;
  padding: 12px;
  border-radius: 4px;
  overflow: auto;
  max-height: 220px;
  font-size: 13px;
}
.inline-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-right: 16px;
  font-weight: 500;
}
""".strip()


def event_reporter_script(frame_tag: str) -> str:
    return f"""
(function() {{
  const FRAME_TAG = {json.dumps(frame_tag)};
  const params = new URLSearchParams(window.location.search);
  const runId = params.get("run") || "default";
  const events = [];

  function reportEvent(entry) {{
    const full = Object.assign({{
      frame: FRAME_TAG,
      origin: window.location.origin,
      path: window.location.pathname,
      run: runId,
      ts: Date.now()
    }}, entry);
    events.push(full);
    const logEl = document.getElementById("event-log");
    if (logEl) {{
      const line = [
        full.frame,
        full.type,
        full.target || "-",
        "trusted=" + String(full.isTrusted),
        full.key !== undefined ? "key=" + full.key : "",
        full.value !== undefined ? "value=" + JSON.stringify(full.value) : "",
        full.matchesFocus !== undefined ? ":focus=" + String(full.matchesFocus) : ""
      ].filter(Boolean).join(" ");
      logEl.textContent = (logEl.textContent ? logEl.textContent + "\\n" : "") + line;
    }}
    const jsonEl = document.getElementById("event-json");
    if (jsonEl) {{
      jsonEl.textContent = JSON.stringify(events);
    }}
    try {{
      fetch("/api/events?run=" + encodeURIComponent(runId), {{
        method: "POST",
        headers: {{"Content-Type": "application/json"}},
        body: JSON.stringify(full),
        keepalive: true
      }}).catch(function() {{}});
    }} catch (_) {{}}
  }}

  window.__fixtureReportEvent = reportEvent;
  window.__fixtureEvents = events;
}})();
"""


def render_form_page(cross_origin: str, frame_tag: str, embed_nested: bool, run_id: str = "default") -> bytes:
    nested_html = ""
    if embed_nested:
        nested_src = html.escape(f"{cross_origin}/form?frame=nested-child&run={run_id}")
        nested_html = f"""
<section>
  <h2>Nested Same-Site Frame</h2>
  <iframe id="nested-frame" title="Nested same-site form frame" src="{nested_src}"
          style="width: 100%; height: 640px; border: 2px solid #0f766e;"></iframe>
</section>
"""
    safe_tag = html.escape(frame_tag)
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Browser Control Form ({safe_tag})</title>
  <style>{BASE_CSS}</style>
</head>
<body>
  <main>
    <h1>Form Fixture ({safe_tag})</h1>
    <form id="fixture-form" action="/form" method="post">
      <label for="text-input">Full name
        <input id="text-input" name="fullName" type="text" placeholder="Enter full name">
      </label>
      <label for="password-input">Password
        <input id="password-input" name="password" type="password" placeholder="Enter password">
      </label>
      <label for="notes-textarea">Notes
        <textarea id="notes-textarea" name="notes" rows="3" placeholder="Enter notes"></textarea>
      </label>
      <label for="rich-editor">Rich editor</label>
      <div id="rich-editor" role="textbox" aria-label="Rich editor" contenteditable="true" tabindex="0"></div>
      <label for="country-select">Country
        <select id="country-select" name="country">
          <option value="us">United States</option>
          <option value="ca">Canada</option>
          <option value="jp">Japan</option>
        </select>
      </label>
      <label for="tags-select">Tags
        <select id="tags-select" name="tags" multiple size="3">
          <option value="alpha">Alpha</option>
          <option value="beta">Beta</option>
          <option value="gamma">Gamma</option>
        </select>
      </label>
      <div>
        <label class="inline-label">
          <input id="agree-checkbox" name="agree" type="checkbox">
          Agree to terms
        </label>
      </div>
      <fieldset>
        <legend>Priority</legend>
        <label class="inline-label">
          <input id="radio-low" type="radio" name="priority" value="low" checked>
          Low
        </label>
        <label class="inline-label">
          <input id="radio-high" type="radio" name="priority" value="high">
          High
        </label>
      </fieldset>
      <button id="submit-btn" type="submit">Submit form</button>
      <button id="add-dynamic-btn" type="button">Add dynamic button</button>
      <div id="dynamic-container"></div>
    </form>
    <p id="submit-status" role="status" aria-label="Submit status">Not submitted</p>
    <section>
      <h2>Event Log</h2>
      <pre id="event-log" aria-label="Event log"></pre>
      <pre id="event-json" aria-label="Event JSON">[]</pre>
    </section>
    {nested_html}
  </main>
  <script>{event_reporter_script(frame_tag)}</script>
  <script>
  (function() {{
    const form = document.getElementById("fixture-form");
    const submitStatus = document.getElementById("submit-status");
    const dynamicContainer = document.getElementById("dynamic-container");
    let dynamicCount = 0;

    function readValue(el) {{
      if (!el) return undefined;
      if (el.tagName === "SELECT" && el.multiple) {{
        return Array.from(el.selectedOptions).map(function(o) {{ return o.value; }});
      }}
      if (el.type === "checkbox" || el.type === "radio") {{
        return Boolean(el.checked);
      }}
      if (el.isContentEditable) {{
        return el.textContent;
      }}
      if ("value" in el) {{
        return el.value;
      }}
      return el.textContent;
    }}

    function focusDetails(el) {{
      if (!el || typeof el.matches !== "function") return {{}};
      const style = window.getComputedStyle(el);
      return {{
        matchesFocus: el.matches(":focus"),
        outlineColor: style.outlineColor,
        backgroundColor: style.backgroundColor
      }};
    }}

    const tracked = form.querySelectorAll(
      "input, textarea, select, [contenteditable='true'], button"
    );
    const eventTypes = [
      "focus", "focusin", "blur", "input", "change", "click", "keydown", "keyup"
    ];

    tracked.forEach(function(el) {{
      eventTypes.forEach(function(evtType) {{
        el.addEventListener(evtType, function(e) {{
          const payload = Object.assign({{
            type: e.type,
            target: el.id || el.name || el.tagName.toLowerCase(),
            isTrusted: Boolean(e.isTrusted),
            value: readValue(el)
          }}, focusDetails(el));
          if (e.key !== undefined) {{
            payload.key = e.key;
          }}
          window.__fixtureReportEvent(payload);
        }});
      }});
    }});

    form.addEventListener("submit", function(e) {{
      e.preventDefault();
      const summary = {{
        fullName: document.getElementById("text-input").value,
        password: document.getElementById("password-input").value,
        notes: document.getElementById("notes-textarea").value,
        richEditor: document.getElementById("rich-editor").textContent,
        country: document.getElementById("country-select").value,
        tags: Array.from(document.getElementById("tags-select").selectedOptions).map(function(o) {{ return o.value; }}),
        agree: document.getElementById("agree-checkbox").checked,
        priority: (form.querySelector("input[name='priority']:checked") || {{}}).value || ""
      }};
      submitStatus.textContent = "Submitted: " + JSON.stringify(summary);
      window.__fixtureReportEvent({{
        type: "submit",
        target: "fixture-form",
        isTrusted: Boolean(e.isTrusted),
        value: summary
      }});
    }});

    document.getElementById("add-dynamic-btn").addEventListener("click", function() {{
      dynamicCount += 1;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "dynamic-btn-" + dynamicCount;
      btn.textContent = "Dynamic action " + dynamicCount;
      btn.addEventListener("click", function(e) {{
        window.__fixtureReportEvent({{
          type: "click",
          target: btn.id,
          isTrusted: Boolean(e.isTrusted),
          value: btn.textContent
        }});
      }});
      dynamicContainer.appendChild(btn);
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_frames_page(cross_origin: str, run_id: str) -> bytes:
    src = html.escape(f"{cross_origin}/form?frame=cross-child&embed_nested=1&run={run_id}")
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Browser Control Frames</title>
  <style>{BASE_CSS}</style>
</head>
<body>
  <main>
    <h1>Cross-Site Frames Fixture</h1>
    <p id="frames-info">Top frame embeds a cross-site form iframe with a nested same-site iframe.</p>
    <button id="top-frame-btn" type="button">Top frame button</button>
    <iframe id="cross-site-frame" title="Cross-site form frame" src="{src}"
            style="width: 100%; height: 1400px; border: 2px solid #1d4ed8;"></iframe>
  </main>
  <script>{event_reporter_script("top-frames")}</script>
  <script>
  document.getElementById("top-frame-btn").addEventListener("click", function(e) {{
    window.__fixtureReportEvent({{
      type: "click",
      target: "top-frame-btn",
      isTrusted: Boolean(e.isTrusted),
      value: "top-clicked"
    }});
  }});
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_navigation_page(page_name: str, posted_body: str = "") -> bytes:
    safe_name = html.escape(page_name)
    posted_html = ""
    if posted_body:
        posted_html = f'<p id="posted-data" role="status">Posted data: {html.escape(posted_body)}</p>'
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Navigation Fixture - {safe_name}</title>
  <style>{BASE_CSS}</style>
</head>
<body>
  <main>
    <h1>Navigation Page: {safe_name}</h1>
    <nav aria-label="Fixture pages">
      <a id="nav-link-1" href="/nav/1">Go to page 1</a> |
      <a id="nav-link-2" href="/nav/2">Go to page 2</a> |
      <a id="nav-link-3" href="/nav/3">Go to page 3</a> |
      <a id="nav-link-root" href="/navigation">Navigation home</a>
    </nav>
    {posted_html}
    <section>
      <h2>Same-Document Route &amp; Dynamic DOM</h2>
      <p id="route-status" role="status">Current route: {safe_name}</p>
      <button id="push-state-btn" type="button">Push state route</button>
      <button id="add-dynamic-btn" type="button">Add dynamic button</button>
      <div id="dynamic-container"></div>
    </section>
    <section>
      <h2>POST Form</h2>
      <form id="post-form" action="/nav/posted" method="post">
        <label for="post-note">Post message
          <input id="post-note" name="message" type="text" value="hello-post">
        </label>
        <button id="post-submit-btn" type="submit">Submit POST</button>
      </form>
    </section>
  </main>
  <script>{event_reporter_script("navigation")}</script>
  <script>
  (function() {{
    let spaStep = 0;
    let dynamicCount = 0;
    const routeStatus = document.getElementById("route-status");
    const dynamicContainer = document.getElementById("dynamic-container");

    document.getElementById("push-state-btn").addEventListener("click", function(e) {{
      spaStep += 1;
      const nextPath = "/navigation/spa-" + spaStep;
      history.pushState({{ step: spaStep }}, "", nextPath);
      routeStatus.textContent = "Current route: " + nextPath;
      window.__fixtureReportEvent({{
        type: "pushState",
        target: "push-state-btn",
        isTrusted: Boolean(e.isTrusted),
        value: nextPath
      }});
    }});

    document.getElementById("add-dynamic-btn").addEventListener("click", function() {{
      dynamicCount += 1;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "dynamic-btn-" + dynamicCount;
      btn.textContent = "Dynamic action " + dynamicCount;
      dynamicContainer.appendChild(btn);
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_canvas_page(frame_tag: str) -> bytes:
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Canvas Fixture</title>
  <style>
    html, body {{
      margin: 0;
      padding: 0;
      background: #ffffff;
      font: 14px/1.4 system-ui, sans-serif;
    }}
    #canvas-wrap {{
      padding: 20px;
    }}
    #paint-canvas {{
      display: block;
      width: 600px;
      height: 400px;
      background: #ffffff;
      border: 2px solid #0f172a;
      cursor: crosshair;
    }}
    #canvas-dots {{
      margin-top: 10px;
      font-family: monospace;
    }}
  </style>
</head>
<body>
  <div id="canvas-wrap">
    <canvas id="paint-canvas" width="600" height="400" aria-label="Drawing canvas"></canvas>
    <div id="canvas-dots" role="status" aria-label="Canvas dots">[]</div>
  </div>
  <script>{event_reporter_script(frame_tag)}</script>
  <script>
  (function() {{
    const canvas = document.getElementById("paint-canvas");
    const ctx = canvas.getContext("2d");
    const dotsEl = document.getElementById("canvas-dots");
    const dots = [];

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    canvas.addEventListener("click", function(e) {{
      const rect = canvas.getBoundingClientRect();
      const x = Math.round((e.clientX - rect.left) * 100) / 100;
      const y = Math.round((e.clientY - rect.top) * 100) / 100;
      ctx.fillStyle = "#ff0000";
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, Math.PI * 2);
      ctx.fill();
      const dot = {{
        canvasX: x,
        canvasY: y,
        clientX: Math.round(e.clientX * 100) / 100,
        clientY: Math.round(e.clientY * 100) / 100,
        isTrusted: Boolean(e.isTrusted)
      }};
      dots.push(dot);
      dotsEl.textContent = JSON.stringify(dots);
      window.__fixtureReportEvent(Object.assign({{
        type: "canvas_dot",
        target: "paint-canvas"
      }}, dot));
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_frames_canvas_page(cross_origin: str, run_id: str) -> bytes:
    src = html.escape(f"{cross_origin}/canvas?frame=cross-canvas&run={run_id}")
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cross-Site Canvas Frame Fixture</title>
  <style>
    html, body {{
      margin: 0;
      padding: 20px;
      background: #f6f8fc;
      font: 16px/1.4 system-ui, sans-serif;
    }}
    iframe {{
      display: block;
      width: 660px;
      height: 500px;
      border: 2px solid #1d4ed8;
      background: #ffffff;
    }}
  </style>
</head>
<body>
  <h1>Cross-Site Canvas Frame</h1>
  <iframe id="cross-canvas-frame" title="Cross-site canvas frame" src="{src}"></iframe>
</body>
</html>
"""
    return page.encode("utf-8")


def render_long_page() -> bytes:
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Long Scrollable Fixture</title>
  <style>
    {BASE_CSS}
    html {{
      scroll-behavior: smooth;
    }}
    #inner-scroller {{
      height: 220px;
      overflow: auto;
      scroll-behavior: smooth;
      border: 2px solid #1e293b;
      padding: 12px;
      background: #ffffff;
    }}
    .inner-spacer {{
      height: 850px;
      background: linear-gradient(180deg, #e0f2fe 0%, #bae6fd 100%);
      margin: 12px 0;
      padding: 12px;
    }}
    .page-spacer {{
      height: 2400px;
      background: linear-gradient(180deg, #f8fafc 0%, #e2e8f0 100%);
      margin: 24px 0;
      padding: 16px;
      border: 1px dashed #94a3b8;
    }}
  </style>
</head>
<body>
  <main>
    <h1>Long Scrollable Page</h1>
    <button id="top-btn" type="button">Top anchor button</button>
    <p id="long-status" role="status">No scroll clicks yet</p>
    <section>
      <h2>Inner Scrollable Container</h2>
      <div id="inner-scroller" tabindex="0" aria-label="Inner scroll region">
        <p>Inner region top</p>
        <button id="inner-top-btn" type="button">Inner top button</button>
        <div class="inner-spacer">Scroll inside this region to reach the inner bottom button.</div>
        <button id="inner-bottom-btn" type="button">Inner bottom button</button>
      </div>
    </section>
    <div class="page-spacer">Tall page spacer (2400px) with smooth scrolling enabled.</div>
    <section>
      <h2>Bottom Section</h2>
      <button id="bottom-btn" type="button">Bottom offscreen button</button>
    </section>
  </main>
  <script>{event_reporter_script("long")}</script>
  <script>
  (function() {{
    const status = document.getElementById("long-status");
    const scroller = document.getElementById("inner-scroller");
    ["top-btn", "inner-top-btn", "inner-bottom-btn", "bottom-btn"].forEach(function(id) {{
      const btn = document.getElementById(id);
      btn.addEventListener("click", function(e) {{
        status.textContent = "Clicked: " + id;
        window.__fixtureReportEvent({{
          type: "click",
          target: id,
          isTrusted: Boolean(e.isTrusted),
          value: {{
            windowScrollY: Math.round(window.scrollY),
            innerScrollTop: Math.round(scroller.scrollTop)
          }}
        }});
      }});
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_dialog_page() -> bytes:
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Dialog Fixture</title>
  <style>{BASE_CSS}</style>
</head>
<body>
  <main>
    <h1>JavaScript Dialog Fixture</h1>
    <section>
      <h2>Alert Test</h2>
      <button id="alert-btn" type="button">Trigger alert</button>
      <p id="alert-status" role="status">Alert idle</p>
    </section>
    <section>
      <h2>Confirm Delete Test</h2>
      <div id="deletable-row">
        <span id="row-label">Important row item</span>
        <button id="delete-row-btn" type="button">Delete row</button>
      </div>
      <p id="confirm-status" role="status">Row intact</p>
    </section>
    <section>
      <h2>Non-Dialog Action Test</h2>
      <button id="ping-btn" type="button">Ping dialog page</button>
      <p id="ping-status" role="status" aria-label="Ping idle">Ping idle</p>
    </section>
  </main>
  <script>{event_reporter_script("dialog")}</script>
  <script>
  (function() {{
    const alertStatus = document.getElementById("alert-status");
    const confirmStatus = document.getElementById("confirm-status");
    const pingStatus = document.getElementById("ping-status");
    let pingCount = 0;

    document.getElementById("alert-btn").addEventListener("click", function(e) {{
      alert("Browser control alert");
      alertStatus.textContent = "Alert dismissed";
      window.__fixtureReportEvent({{
        type: "alert_dismissed",
        target: "alert-btn",
        isTrusted: Boolean(e.isTrusted)
      }});
    }});

    document.getElementById("delete-row-btn").addEventListener("click", function(e) {{
      const accepted = confirm("Delete this row?");
      if (accepted) {{
        const row = document.getElementById("deletable-row");
        if (row) row.remove();
        confirmStatus.textContent = "Row deleted";
      }} else {{
        confirmStatus.textContent = "Row preserved";
      }}
      window.__fixtureReportEvent({{
        type: "confirm_result",
        target: "delete-row-btn",
        isTrusted: Boolean(e.isTrusted),
        value: accepted ? "deleted" : "preserved"
      }});
    }});

    document.getElementById("ping-btn").addEventListener("click", function(e) {{
      pingCount += 1;
      const label = "Ping count: " + pingCount;
      pingStatus.textContent = label;
      pingStatus.setAttribute("aria-label", label);
      window.__fixtureReportEvent({{
        type: "click",
        target: "ping-btn",
        isTrusted: Boolean(e.isTrusted),
        value: label
      }});
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def render_protected_page() -> bytes:
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Framing Protected Fixture</title>
  <style>{BASE_CSS}</style>
</head>
<body>
  <main>
    <h1>Framing Protected Page</h1>
    <p id="context" role="status" aria-label="Script loading">Script loading</p>
    <section>
      <label for="protected-input">Protected input
        <input id="protected-input" type="text" placeholder="Type here">
      </label>
      <button id="protected-btn" type="button">Confirm protected action</button>
      <p id="protected-status" role="status" aria-label="Waiting for interaction">Waiting for interaction</p>
    </section>
  </main>
  <script>{event_reporter_script("protected")}</script>
  <script>
  (function() {{
    const contextEl = document.getElementById("context");
    const contextLabel = window.top === window.self ? "Top-level page" : "Framed page";
    contextEl.textContent = contextLabel;
    contextEl.setAttribute("aria-label", contextLabel);
    document.getElementById("protected-btn").addEventListener("click", function(e) {{
      const statusEl = document.getElementById("protected-status");
      const statusLabel = "Protected interaction confirmed";
      statusEl.textContent = statusLabel;
      statusEl.setAttribute("aria-label", statusLabel);
      window.__fixtureReportEvent({{
        type: "click",
        target: "protected-btn",
        isTrusted: Boolean(e.isTrusted),
        value: document.getElementById("protected-input").value
      }});
    }});
  }})();
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


class EventStore:
    def __init__(self):
        self._lock = threading.Lock()
        self._events = {}

    def append(self, run_id: str, item: dict):
        with self._lock:
            self._events.setdefault(run_id, []).append(item)

    def get(self, run_id: str):
        with self._lock:
            return list(self._events.get(run_id, []))

    def clear(self, run_id: str | None = None):
        with self._lock:
            if run_id is None:
                self._events.clear()
            else:
                self._events.pop(run_id, None)


class BrowserFixtureHandler(BaseHTTPRequestHandler):
    def log_message(self, format_string, *args):
        pass

    def _emit_log(self, method: str, path: str, status: int):
        print(
            json.dumps({
                "type": "browserFixtureRequest",
                "site": self.server.site_role,
                "method": method,
                "path": path,
                "status": status,
                "destination": self.headers.get("Sec-Fetch-Dest"),
            }),
            flush=True,
        )

    def _send_bytes(self, status: int, body: bytes, content_type: str, extra_headers=None):
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_DELETE(self):
        parsed = urlsplit(self.path)
        if parsed.path == "/api/events":
            qs = parse_qs(parsed.query)
            run_id = qs.get("run", [None])[0]
            self.server.event_store.clear(run_id)
            body = json.dumps({"cleared": True, "run": run_id}).encode("utf-8")
            self._send_bytes(200, body, "application/json", {"Access-Control-Allow-Origin": "*"})
            self._emit_log("DELETE", parsed.path, 200)
            return
        self.send_error(404)
        self._emit_log("DELETE", parsed.path, 404)

    def do_POST(self):
        parsed = urlsplit(self.path)
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        if parsed.path == "/api/events":
            qs = parse_qs(parsed.query)
            run_id = qs.get("run", ["default"])[0]
            try:
                payload = json.loads(raw.decode("utf-8")) if raw else {}
            except json.JSONDecodeError:
                self.send_error(400)
                self._emit_log("POST", parsed.path, 400)
                return
            self.server.event_store.append(run_id, payload)
            body = json.dumps({"ok": True}).encode("utf-8")
            self._send_bytes(200, body, "application/json", {"Access-Control-Allow-Origin": "*"})
            self._emit_log("POST", parsed.path, 200)
            return
        if parsed.path == "/api/events/clear":
            qs = parse_qs(parsed.query)
            run_id = qs.get("run", [None])[0]
            self.server.event_store.clear(run_id)
            body = json.dumps({"cleared": True, "run": run_id}).encode("utf-8")
            self._send_bytes(200, body, "application/json", {"Access-Control-Allow-Origin": "*"})
            self._emit_log("POST", parsed.path, 200)
            return
        if parsed.path == "/nav/posted":
            posted_text = raw.decode("utf-8", errors="replace")
            body = render_navigation_page("/nav/posted", posted_body=posted_text)
            self._send_bytes(200, body, "text/html; charset=utf-8")
            self._emit_log("POST", parsed.path, 200)
            return
        self.send_error(404)
        self._emit_log("POST", parsed.path, 404)

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        run_id = qs.get("run", ["default"])[0]
        extra_headers = {}

        if path == "/api/events":
            events = self.server.event_store.get(run_id)
            body = json.dumps({"run": run_id, "events": events}).encode("utf-8")
            self._send_bytes(200, body, "application/json", {"Access-Control-Allow-Origin": "*"})
            self._emit_log("GET", path, 200)
            return
        if path == "/form":
            frame_tag = qs.get("frame", ["main"])[0]
            embed_nested = qs.get("embed_nested", ["0"])[0] == "1"
            body = render_form_page(self.server.cross_origin, frame_tag, embed_nested, run_id)
        elif path == "/frames":
            body = render_frames_page(self.server.cross_origin, run_id)
        elif path == "/navigation" or path.startswith("/navigation/"):
            body = render_navigation_page(path)
        elif path in ("/nav/1", "/nav/2", "/nav/3", "/nav/posted"):
            body = render_navigation_page(path)
        elif path == "/canvas":
            frame_tag = qs.get("frame", ["canvas"])[0]
            body = render_canvas_page(frame_tag)
        elif path == "/frames-canvas":
            body = render_frames_canvas_page(self.server.cross_origin, run_id)
        elif path == "/long":
            body = render_long_page()
        elif path == "/dialog":
            body = render_dialog_page()
        elif path == "/protected":
            body = render_protected_page()
            extra_headers = {
                "Content-Security-Policy": "frame-ancestors 'none'",
                "X-Frame-Options": "DENY",
            }
        else:
            self.send_error(404)
            self._emit_log("GET", path, 404)
            return

        self._send_bytes(200, body, "text/html; charset=utf-8", extra_headers)
        self._emit_log("GET", path, 200)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primary-bind", default="127.0.0.1",
                        help="Bind address for primary site HTTP server (default: 127.0.0.1)")
    parser.add_argument("--primary-port", type=int, default=0,
                        help="Port for primary site HTTP server (default: 0 for ephemeral)")
    parser.add_argument("--primary-host", default=None,
                        help="Advertised origin host for primary site (default: --primary-bind)")
    parser.add_argument("--cross-bind", default="127.0.0.1",
                        help="Bind address for cross-origin site HTTP server (default: 127.0.0.1)")
    parser.add_argument("--cross-port", type=int, default=0,
                        help="Port for cross-origin site HTTP server (default: 0 for ephemeral)")
    parser.add_argument("--cross-host", default=None,
                        help="Advertised origin host for cross-origin site (default: localhost when bound to 127.0.0.1)")
    args = parser.parse_args()

    primary_host = args.primary_host or args.primary_bind
    if args.cross_host:
        cross_host = args.cross_host
    elif args.cross_bind == "127.0.0.1":
        cross_host = "localhost"
    else:
        cross_host = args.cross_bind

    store = EventStore()
    primary_server = ThreadingHTTPServer((args.primary_bind, args.primary_port), BrowserFixtureHandler)
    cross_server = ThreadingHTTPServer((args.cross_bind, args.cross_port), BrowserFixtureHandler)

    primary_origin = f"http://{primary_host}:{primary_server.server_port}"
    cross_origin = f"http://{cross_host}:{cross_server.server_port}"

    for server, role in ((primary_server, "primary"), (cross_server, "cross")):
        server.site_role = role
        server.primary_origin = primary_origin
        server.cross_origin = cross_origin
        server.event_store = store

    stop_event = threading.Event()

    def handle_signal(_signum, _frame):
        stop_event.set()

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    threads = [
        threading.Thread(target=primary_server.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True),
        threading.Thread(target=cross_server.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True),
    ]
    for thread in threads:
        thread.start()

    print(
        json.dumps({
            "type": "browserSitesReady",
            "primaryOrigin": primary_origin,
            "crossOrigin": cross_origin,
        }),
        flush=True,
    )

    try:
        while not stop_event.is_set():
            stop_event.wait(0.25)
    finally:
        primary_server.shutdown()
        cross_server.shutdown()
        primary_server.server_close()
        cross_server.server_close()
        for thread in threads:
            thread.join(timeout=2.0)


if __name__ == "__main__":
    main()
