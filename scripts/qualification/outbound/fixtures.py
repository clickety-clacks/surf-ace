#!/usr/bin/env python3
"""Serve an ordinary framing-protected page and write a readable PDF."""
import argparse
import hashlib
import html
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit


CSS = b"""body{font:20px system-ui,sans-serif;background:#f0f4fa;color:#1b2940;margin:0}
main{padding:clamp(16px,5vw,64px);max-width:52rem;margin:auto}
article{background:white;border-top:12px solid var(--accent);padding:clamp(14px,4vw,44px)}
h1{font-size:clamp(26px,6vw,52px);overflow-wrap:anywhere;margin:.3em 0}
button,a{font:inherit;color:#17427d}button{padding:.45em .65em}
"""
JS = b"""document.querySelector('#context').textContent =
  window.top === window.self ? 'Top-level page' : 'Framed page';
document.querySelector('button').addEventListener('click', () => {
  document.querySelector('#interaction').textContent = 'Interaction confirmed';
});
"""


def card(marker):
    accent = hashlib.sha256(marker.encode()).hexdigest()[:6]
    safe = html.escape(marker)
    next_url = quote(marker + " next", safe="")
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Surf Ace | {safe}</title><link rel="stylesheet" href="/card.css">
<script src="/card.js" defer></script></head>
<body><main><article style="--accent:#{accent}">
<p>Surf Ace demonstration</p><h1>{safe}</h1><p id="context">Script loading</p>
<button type="button">Check interaction</button><p id="interaction"></p>
<a href="/card/{next_url}">Open the next page</a>
</article></main></body></html>
""".encode()


class Website(BaseHTTPRequestHandler):
    def log_message(self, format_string, *args):
        pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith("/card/") and path != "/card/":
            body = card(unquote(path.removeprefix("/card/")))
            content_type = "text/html; charset=utf-8"
        elif path == "/card.css":
            body, content_type = CSS, "text/css; charset=utf-8"
        elif path == "/card.js":
            body, content_type = JS, "text/javascript; charset=utf-8"
        elif path == "/sample.pdf":
            body, content_type = self.server.pdf.read_bytes(), "application/pdf"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        print(json.dumps({
            "type": "siteRequest", "path": path,
            "destination": self.headers.get("Sec-Fetch-Dest"),
        }), flush=True)


def write_pdf(path, pages):
    """Generate vector pages with searchable text and no external assets."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    kids = []
    for number in range(1, pages + 1):
        page_object = len(objects) + 1
        kids.append(f"{page_object} 0 R")
        stream = f"""0.09 0.20 0.35 rg 0 660 612 132 re f
1 1 1 rg BT /F1 32 Tf 48 715 Td (Surf Ace PDF fixture) Tj ET
0.09 0.20 0.35 rg BT /F1 20 Tf 48 602 Td (Page {number} of {pages}) Tj
0 -48 Td (The reading code is Cedar 47.) Tj
0 -35 Td (This text can be selected and copied.) Tj ET
0.17 0.48 0.55 rg 48 450 140 12 re f
""".encode()
        objects.extend([
            (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
             f"/Resources << /Font << /F1 3 0 R >> >> "
             f"/Contents {page_object + 1} 0 R >>").encode(),
            f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"endstream",
        ])

    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {pages} >>".encode()
    document = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for number, obj in enumerate(objects, 1):
        offsets.append(len(document))
        document.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(document)
    document.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        document.extend(f"{offset:010d} 00000 n \n".encode())
    document.extend(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    )
    path.write_bytes(document)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    serve = subcommands.add_parser("serve")
    serve.add_argument("--bind", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=0)
    serve.add_argument("--pdf", type=Path, required=True)
    generate = subcommands.add_parser("pdf")
    generate.add_argument("path", type=Path)
    generate.add_argument("--pages", type=int, default=2)
    args = parser.parse_args()
    if args.command == "serve":
        with ThreadingHTTPServer((args.bind, args.port), Website) as server:
            server.pdf = args.pdf
            print(json.dumps({"type": "siteReady", "port": server.server_port}), flush=True)
            server.serve_forever()
    else:
        if args.pages < 1:
            parser.error("a readable PDF needs at least one page")
        write_pdf(args.path, args.pages)


if __name__ == "__main__":
    main()
