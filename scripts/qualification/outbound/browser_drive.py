#!/usr/bin/env python3
"""Run the 20 browser-control E2E qualification scenarios through the Surf Ace CLI."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import socket
import ssl
import struct
import subprocess
import sys
from threading import Barrier, Event, Lock, Thread
import time
from urllib.error import URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4
import zlib


class ProofError(Exception):
    pass


class ScenarioSkipped(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProofError(message)


def wait_for(read, ready, timeout=30.0):
    deadline = time.monotonic() + timeout
    delay = 0.05
    while True:
        value = read()
        if ready(value):
            return value
        if time.monotonic() >= deadline:
            raise ProofError(f"timed out waiting for condition; last value: {value}")
        time.sleep(delay)
        delay = min(delay * 1.5, 0.5)


def concurrent(*actions):
    start = Barrier(len(actions))

    def invoke(action):
        start.wait()
        return action()

    with ThreadPoolExecutor(max_workers=len(actions)) as pool:
        pending = [pool.submit(invoke, action) for action in actions]
        return [result.result() for result in pending]


def flatten_nodes(nodes, depth=0, parent_frame=None):
    for node in nodes or []:
        yield node, depth, parent_frame
        child_frame = node.get("frame") if node.get("role") == "iframe" else parent_frame
        yield from flatten_nodes(node.get("children"), depth + 1, child_frame)


def parse_ref_num(ref: str) -> int:
    match = re.fullmatch(r"@?e([1-9][0-9]*)", str(ref))
    require(match is not None, f"invalid browser ref: {ref!r}")
    return int(match.group(1))


def find_node(nodes, *, role=None, name=None, name_contains=None, frame=None):
    for node, _depth, _parent in flatten_nodes(nodes):
        if role is not None:
            roles = (role,) if isinstance(role, str) else tuple(role)
            if node.get("role") not in roles:
                continue
        node_name = node.get("name", "")
        if name is not None and node_name != name:
            continue
        if name_contains is not None and name_contains not in node_name:
            continue
        if frame is not None and node.get("frame") != frame:
            continue
        return node
    return None


def require_node(nodes, **criteria):
    node = find_node(nodes, **criteria)
    require(node is not None, f"missing expected node matching {criteria}")
    return node


def verify_outline_matches_nodes(outline: str, nodes: list):
    require(isinstance(outline, str) and outline.strip(), "snapshot outline must be non-empty")
    lines = [line for line in outline.splitlines() if line.strip()]
    flat = list(flatten_nodes(nodes))
    require(len(lines) >= len(flat), f"outline has fewer lines ({len(lines)}) than nodes ({len(flat)})")
    cursor = 0
    for node, _depth, _parent in flat:
        ref = node["ref"]
        role = node["role"]
        found = False
        while cursor < len(lines):
            line = lines[cursor]
            cursor += 1
            if ref in line and role in line:
                found = True
                break
        require(found, f"outline did not match node {role!r} {ref!r} in document order")


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_rgb(path: Path):
    """Decode an 8-bit non-interlaced RGB/RGBA PNG into (width, height, get_rgb(x, y))."""
    data = path.read_bytes()
    require(data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 33, f"{path}: invalid PNG signature")
    width = height = bit_depth = color_type = 0
    idat = bytearray()
    offset = 8
    while offset < len(data):
        length = struct.unpack(">I", data[offset:offset + 4])[0]
        chunk_type = data[offset + 4:offset + 8]
        chunk_data = data[offset + 8:offset + 8 + length]
        offset += length + 12
        if chunk_type == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(">IIBBBBB", chunk_data)
            require(interlace == 0, f"{path}: interlaced PNG not supported")
        elif chunk_type == b"IDAT":
            idat.extend(chunk_data)
        elif chunk_type == b"IEND":
            break
    require(width > 0 and height > 0 and bit_depth == 8 and color_type in (2, 6),
            f"{path}: unsupported PNG format ({width}x{height}, depth={bit_depth}, type={color_type})")
    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    require(len(raw) == height * (stride + 1), f"{path}: unexpected decompressed PNG size")
    rows = []
    prev = bytearray(stride)
    pos = 0
    for _y in range(height):
        flt = raw[pos]
        pos += 1
        cur = bytearray(stride)
        for i in range(stride):
            left = cur[i - bpp] if i >= bpp else 0
            up = prev[i]
            up_left = prev[i - bpp] if i >= bpp else 0
            if flt == 0:
                pred = 0
            elif flt == 1:
                pred = left
            elif flt == 2:
                pred = up
            elif flt == 3:
                pred = (left + up) // 2
            elif flt == 4:
                pred = _paeth(left, up, up_left)
            else:
                raise ProofError(f"{path}: unsupported PNG filter {flt}")
            cur[i] = (raw[pos + i] + pred) & 0xFF
        pos += stride
        rows.append(cur)
        prev = cur

    def get_rgb(x: int, y: int):
        row = rows[y]
        idx = x * bpp
        return row[idx], row[idx + 1], row[idx + 2]

    return width, height, get_rgb


def viewport_to_png_pixel(viewport: dict, vp_x: float, vp_y: float, composition: dict | None = None):
    if composition:
        scale = float(composition.get("scale", viewport.get("scale", 1.0)))
        rect = composition.get("pixelRect") or {}
        rx = float(rect.get("x", 0.0))
        ry = float(rect.get("y", 0.0))
        rw = float(rect.get("width", viewport.get("width", 0.0) * scale))
        rh = float(rect.get("height", viewport.get("height", 0.0) * scale))
        rotation = int(composition.get("rotation", 0)) % 360
        lx = vp_x * scale
        ly = vp_y * scale
        if rotation == 90:
            px, py = rx + (rw - ly), ry + lx
        elif rotation == 180:
            px, py = rx + (rw - lx), ry + (rh - ly)
        elif rotation == 270:
            px, py = rx + ly, ry + (rh - lx)
        else:
            px, py = rx + lx, ry + ly
        return int(round(px)), int(round(py)), scale
    scale = float(viewport.get("scale", 1.0))
    return int(round(vp_x * scale)), int(round(vp_y * scale)), scale


def verify_red_dot_in_png(png_path: Path, viewport: dict, vp_x: float, vp_y: float,
                          composition: dict | None = None, radius_vp: float = 12.0):
    width, height, get_rgb = decode_png_rgb(png_path)
    cx, cy, scale = viewport_to_png_pixel(viewport, vp_x, vp_y, composition)
    radius_px = max(4, int(math.ceil(radius_vp * scale)))
    red_pixels = 0
    for y in range(max(0, cy - radius_px), min(height, cy + radius_px + 1)):
        for x in range(max(0, cx - radius_px), min(width, cx + radius_px + 1)):
            if (x - cx) ** 2 + (y - cy) ** 2 <= radius_px ** 2:
                r, g, b = get_rgb(x, y)
                if r >= 200 and g <= 65 and b <= 65:
                    red_pixels += 1
    require(red_pixels >= 12,
            f"{png_path.name}: expected bright red dot near viewport ({vp_x},{vp_y}) -> pixel ({cx},{cy}), found {red_pixels} red pixels")
    return {"pixelCenter": [cx, cy], "radiusPx": radius_px, "redPixels": red_pixels}


def write_minimal_pdf(path: Path):
    stream = b"BT /F1 18 Tf 48 700 Td (Surf Ace browser control PDF test) Tj ET\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"endstream",
    ]
    doc = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for idx, obj in enumerate(objects, 1):
        offsets.append(len(doc))
        doc.extend(f"{idx} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(doc)
    doc.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        doc.extend(f"{off:010d} 00000 n \n".encode())
    doc.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    path.write_bytes(doc)


class InFlightFaultProxy:
    """Minimal WebSocket proxy that drops the client connection between invoke and result."""

    def __init__(self, upstream_url: str):
        self.upstream_url = upstream_url
        parsed = urlsplit(upstream_url)
        self.scheme = parsed.scheme.lower()
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or (443 if self.scheme == "wss" else 80)
        self.path = parsed.path or "/"
        if parsed.query:
            self.path = f"{self.path}?{parsed.query}"
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(4)
        self._server.settimeout(0.5)
        local_port = self._server.getsockname()[1]
        self.url = f"ws://127.0.0.1:{local_port}{self.path}"
        self._stop = Event()
        self.dropped = Event()
        self.observed_request_id = None
        self._thread = None

    def __enter__(self):
        self._thread = Thread(target=self._serve, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *_exc):
        self._stop.set()
        try:
            self._server.close()
        except OSError:
            pass
        if self._thread is not None:
            self._thread.join(timeout=3.0)

    @staticmethod
    def _recv_exact(sock, buf: bytearray, count: int):
        while len(buf) < count:
            chunk = sock.recv(max(4096, count - len(buf)))
            if not chunk:
                return None
            buf.extend(chunk)
        out = bytes(buf[:count])
        del buf[:count]
        return out

    @classmethod
    def _read_http_headers(cls, sock, buf: bytearray):
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                return None
            buf.extend(chunk)
        end = buf.index(b"\r\n\r\n") + 4
        out = bytes(buf[:end])
        del buf[:end]
        return out

    @classmethod
    def _read_ws_frame(cls, sock, buf: bytearray):
        head = cls._recv_exact(sock, buf, 2)
        if head is None:
            return None
        b0, b1 = head[0], head[1]
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        raw = bytearray(head)
        if length == 126:
            ext = cls._recv_exact(sock, buf, 2)
            if ext is None:
                return None
            raw.extend(ext)
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = cls._recv_exact(sock, buf, 8)
            if ext is None:
                return None
            raw.extend(ext)
            length = struct.unpack("!Q", ext)[0]
        mask_key = None
        if masked:
            mask_key = cls._recv_exact(sock, buf, 4)
            if mask_key is None:
                return None
            raw.extend(mask_key)
        payload = cls._recv_exact(sock, buf, length) if length else b""
        if payload is None:
            return None
        raw.extend(payload)
        if masked and mask_key:
            unmasked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        else:
            unmasked = payload
        return bytes(raw), opcode, unmasked

    def _serve(self):
        while not self._stop.is_set():
            try:
                client, _addr = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            Thread(target=self._handle_client, args=(client,), daemon=True).start()

    def _handle_client(self, client: socket.socket):
        upstream = None
        try:
            upstream = socket.create_connection((self.host, self.port), timeout=10.0)
            if self.scheme == "wss":
                upstream = ssl.create_default_context().wrap_socket(upstream, server_hostname=self.host)
            client.settimeout(None)
            upstream.settimeout(None)
            c_buf = bytearray()
            u_buf = bytearray()
            req_headers = self._read_http_headers(client, c_buf)
            if req_headers is None:
                return
            upstream.sendall(req_headers)
            resp_headers = self._read_http_headers(upstream, u_buf)
            if resp_headers is None:
                return
            client.sendall(resp_headers)

            def forward_c2s():
                try:
                    while not self._stop.is_set():
                        frame = self._read_ws_frame(client, c_buf)
                        if frame is None:
                            break
                        raw, opcode, payload = frame
                        if opcode == 1:
                            try:
                                msg = json.loads(payload.decode("utf-8"))
                            except (UnicodeDecodeError, json.JSONDecodeError):
                                msg = None
                            if (isinstance(msg, dict) and msg.get("type") == "invoke"
                                    and str(msg.get("action", "")).startswith("browser.")):
                                self.observed_request_id = msg.get("requestId")
                        upstream.sendall(raw)
                except OSError:
                    pass

            def forward_s2c():
                try:
                    while not self._stop.is_set():
                        frame = self._read_ws_frame(upstream, u_buf)
                        if frame is None:
                            break
                        raw, opcode, payload = frame
                        if opcode == 1:
                            try:
                                msg = json.loads(payload.decode("utf-8"))
                            except (UnicodeDecodeError, json.JSONDecodeError):
                                msg = None
                            if (isinstance(msg, dict) and msg.get("type") == "result"
                                    and (self.observed_request_id is None
                                         or msg.get("requestId") == self.observed_request_id)
                                    and not self.dropped.is_set()):
                                self.dropped.set()
                                try:
                                    client.shutdown(socket.SHUT_RDWR)
                                except OSError:
                                    pass
                                client.close()
                                upstream.close()
                                return
                        client.sendall(raw)
                except OSError:
                    pass

            t1 = Thread(target=forward_c2s, daemon=True)
            t2 = Thread(target=forward_s2c, daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
        except OSError:
            pass
        finally:
            for sock in (client, upstream):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass


class BrowserRun:
    def __init__(self, args):
        self.args = args
        self.platform = args.platform
        self.display_os = (args.display_os or sys.platform).lower()
        self.is_electron = self.platform == "electron"
        self.is_apple = self.platform in ("ipad-simulator", "ipad-device")
        self.directory = args.evidence.resolve()
        self.directory.mkdir(parents=True, exist_ok=True)
        self.captures_dir = self.directory / "captures" / self.platform
        self.captures_dir.mkdir(parents=True, exist_ok=True)
        self.binary = args.cli.resolve()
        self.state = args.state_root.resolve() if args.state_root else self.directory / "state"
        self.url = args.service
        self.primary_site = args.primary_site.rstrip("/")
        self.cross_site = args.cross_site.rstrip("/")
        self.run_id = uuid4().hex[:8]
        self.lock = Lock()
        self.current_scenario = None
        self.current_captures = []

    def record(self, row):
        payload = {"platform": self.platform, "scenario": self.current_scenario, **row}
        with self.lock, (self.directory / "transcript.jsonl").open("a", encoding="utf-8") as log:
            print(json.dumps(payload), file=log)

    def env(self):
        merged = dict(os.environ)
        merged["SURF_ACE_FEATURE_BROWSER_CONTROL"] = "1"
        return merged

    def argv(self, agent, *words, service_url=None):
        return [
            str(self.binary),
            "--service", service_url or self.url,
            "--state-root", str(self.state / f"agent-{agent}"),
            *map(str, words),
        ]

    def cli(self, agent, *words, failure=False, service_url=None):
        argv = self.argv(agent, *words, service_url=service_url)
        started = time.monotonic_ns()
        proc = subprocess.run(argv, capture_output=True, text=True, env=self.env())
        finished = time.monotonic_ns()
        try:
            result = json.loads(proc.stdout)
        except json.JSONDecodeError:
            result = None
        self.record({
            "agent": agent,
            "argv": argv,
            "startNs": started,
            "finishNs": finished,
            "exit": proc.returncode,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
        })
        require(isinstance(result, dict), f"{words}: expected one JSON object; stdout={proc.stdout!r} stderr={proc.stderr!r}")
        if not failure:
            require(proc.returncode == 0, f"{words}: unexpected non-zero exit ({proc.returncode}): {result}")
        return result, proc.returncode

    def cli_ok(self, agent, *words):
        result, _code = self.cli(agent, *words, failure=False)
        return result

    def list_directory(self):
        result = self.cli_ok("a", "list")
        require(result.get("type") == "directory", f"list: {result}")
        return result

    def resolve_addresses(self):
        directory = self.list_directory()
        online_panes = []
        by_window = {}
        for window in directory.get("windows", []):
            if not window.get("online"):
                continue
            for pane in window.get("panes", []):
                addr = f"{window['windowLabel']}{pane['paneLabel']}"
                online_panes.append(addr)
                by_window.setdefault(window["windowId"], []).append(addr)
        primary = self.args.address or (online_panes[0] if online_panes else None)
        require(primary is not None, "no online pane found in fleet directory")
        secondary = self.args.secondary_address
        if secondary is None:
            for addrs in by_window.values():
                if primary in addrs and len(addrs) >= 2:
                    secondary = next(a for a in addrs if a != primary)
                    break
        if secondary is None and len(online_panes) >= 2:
            secondary = next(a for a in online_panes if a != primary)
        return primary, secondary

    def ensure_secondary_pane(self, primary, secondary):
        if secondary:
            return secondary
        res, _ = self.cli("a", "split", primary, failure=True)
        if res.get("state") in ("pending", "unknown", "loading"):
            self.reconcile("a", res["requestId"])
        # The committed split creates the pane before the service allocates its address,
        # so wait for the directory to list it.
        _, new_secondary = wait_for(self.resolve_addresses, lambda pair: pair[1] is not None)
        return new_secondary

    def reconcile(self, agent, request_id, timeout=30.0):
        def settled(pair):
            val, _code = pair
            return (val.get("state") not in ("pending", "unknown", "loading")
                    and val.get("code") not in ("offline", "service_unavailable"))

        val, _code = wait_for(lambda: self.cli(agent, "status", request_id, failure=True), settled, timeout=timeout)
        return val

    def show_url(self, agent, address, url):
        res, _ = self.cli(agent, "show", address, url, failure=True)
        if res.get("state") in ("loaded", "displayed"):
            return res
        req_id = res.get("requestId")
        require(req_id, f"show did not return requestId: {res}")

        def loaded(pair):
            val, _code = pair
            if val.get("code") in ("offline", "service_unavailable"):
                return False
            require(val.get("state") in ("pending", "unknown", "committed", "loading", "loaded", "displayed"),
                    f"show failed: {val}")
            return val.get("state") in ("loaded", "displayed")

        val, _ = wait_for(lambda: self.cli(agent, "status", req_id, failure=True), loaded, timeout=30.0)
        return val

    def show_pdf(self, agent, address, pdf_path: Path):
        res, _ = self.cli(agent, "show", address, "--pdf", str(pdf_path.resolve()), failure=True)
        if res.get("state") in ("loaded", "displayed"):
            return res
        req_id = res.get("requestId")
        require(req_id, f"show --pdf did not return requestId: {res}")
        return wait_for(
            lambda: self.cli(agent, "status", req_id, failure=True)[0],
            lambda val: val.get("state") in ("loaded", "displayed"),
            timeout=30.0,
        )

    def snapshot(self, agent, address, interactive=False, failure=False):
        words = ["snapshot", address]
        if interactive:
            words.append("--interactive")
        return self.cli(agent, *words, failure=failure)

    def capture(self, agent, address, stem):
        path = self.captures_dir / f"{stem}.png"
        val, _ = self.cli(agent, "capture", address, "--out", str(path), failure=True)
        if val.get("state") in ("pending", "unknown", "loading"):
            val = self.reconcile(agent, val["requestId"])
        require(val.get("state") in ("committed", "loaded", "displayed"), f"capture failed: {val}")
        require(path.is_file() and path.stat().st_size > 33, f"capture PNG missing: {path}")
        rel = str(path.relative_to(self.directory))
        self.current_captures.append(rel)
        return path, val

    def clear_events(self, run_tag: str):
        req = Request(f"{self.primary_site}/api/events/clear?run={quote(run_tag)}", method="POST", data=b"")
        try:
            with urlopen(req, timeout=5) as resp:
                resp.read()
        except URLError:
            pass

    def fetch_events(self, run_tag: str):
        with urlopen(f"{self.primary_site}/api/events?run={quote(run_tag)}", timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
            return payload.get("events", [])

    def wait_for_event(self, run_tag: str, predicate, timeout=10.0):
        return wait_for(
            lambda: self.fetch_events(run_tag),
            lambda evts: any(predicate(e) for e in evts),
            timeout=timeout,
        )

    def run_hook_or_prompt(self, hook_cmd: str | None, prompt_text: str, required_for: str):
        if hook_cmd:
            proc = subprocess.run(hook_cmd, shell=True, capture_output=True, text=True)
            self.record({"type": "hook", "cmd": hook_cmd, "exit": proc.returncode,
                         "stdout": proc.stdout, "stderr": proc.stderr})
            require(proc.returncode == 0, f"hook failed ({hook_cmd}): {proc.stderr}")
            return True
        if self.args.review_screens:
            input(f"[{required_for}] {prompt_text} Press Enter to continue. ")
            self.record({"type": "reviewCheckpoint", "scenario": required_for, "instruction": prompt_text})
            return True
        raise ScenarioSkipped(f"{required_for} requires --review-screens or a hook command")


def assert_dispatched(res, code, label):
    require(code == 0 and res.get("state") == "dispatched", f"{label}: expected dispatched (exit 0), got exit={code} {res}")
    return res


def run_form_exercise(run: BrowserRun, address: str, run_tag: str, frame_filter: str | None = None,
                      expected_frame_tag: str | None = None, verify_trusted: bool = False):
    snap, _ = run.snapshot("a", address)
    require(snap.get("state") == "committed", f"snapshot failed: {snap}")
    nodes = snap["browser"]["nodes"]

    def pick(**kw):
        if frame_filter is not None:
            kw["frame"] = frame_filter
        return require_node(nodes, **kw)["ref"]

    text_ref = pick(role="textbox", name_contains="Full name")
    pass_ref = pick(role="textbox", name_contains="Password")
    notes_ref = pick(role="textbox", name_contains="Notes")
    rich_ref = pick(role="textbox", name_contains="Rich editor")
    country_ref = pick(role=("combobox", "listbox"), name_contains="Country")
    tags_ref = pick(role=("listbox", "combobox"), name_contains="Tags")
    agree_ref = pick(role="checkbox", name_contains="Agree to terms")
    high_ref = pick(role="radio", name_contains="High")
    submit_ref = pick(role="button", name_contains="Submit form")

    assert_dispatched(*run.cli("a", "fill", address, text_ref, "Ada Lovelace"), "fill Full name")
    assert_dispatched(*run.cli("a", "fill", address, pass_ref, "hunter2"), "fill Password")
    assert_dispatched(*run.cli("a", "type", address, notes_ref, "Hello browser"), "type Notes")
    assert_dispatched(*run.cli("a", "fill", address, rich_ref, "Editable body"), "fill Rich editor")
    assert_dispatched(*run.cli("a", "select", address, country_ref, "Canada"), "select Country")
    assert_dispatched(*run.cli("a", "select", address, tags_ref, "Alpha", "Gamma"), "select Tags")
    click_cb = assert_dispatched(*run.cli("a", "click", address, agree_ref), "click checkbox")
    click_radio = assert_dispatched(*run.cli("a", "click", address, high_ref), "click radio")
    click_sub = assert_dispatched(*run.cli("a", "click", address, submit_ref), "click submit")

    def matches_frame(evt):
        return expected_frame_tag is None or evt.get("frame") == expected_frame_tag

    events = run.wait_for_event(run_tag, lambda e: e.get("type") == "submit" and matches_frame(e))
    frame_events = [e for e in events if matches_frame(e)]
    submits = [e for e in frame_events if e.get("type") == "submit"]
    latest = submits[-1]["value"]
    require(latest.get("fullName") == "Ada Lovelace", f"fullName mismatch: {latest}")
    require(latest.get("password") == "hunter2", f"password mismatch: {latest}")
    require(latest.get("notes") == "Hello browser", f"notes mismatch: {latest}")
    require(latest.get("richEditor") == "Editable body", f"richEditor mismatch: {latest}")
    require(latest.get("country") == "ca", f"country mismatch: {latest}")
    require(sorted(latest.get("tags", [])) == ["alpha", "gamma"], f"tags mismatch: {latest}")
    require(latest.get("agree") is True, f"agree mismatch: {latest}")
    require(latest.get("priority") == "high", f"priority mismatch: {latest}")

    if verify_trusted and run.is_electron:
        untrusted = [
            e for e in frame_events
            if not e.get("isTrusted")
            and not (e.get("target") in ("country-select", "tags-select") and e.get("type") in ("input", "change"))
        ]
        require(not untrusted, f"Electron expected isTrusted:true on all non-select events, got untrusted: {untrusted[:5]}")

    return {
        "submitted": latest,
        "checkboxHit": click_cb.get("browser", {}).get("hit"),
        "radioHit": click_radio.get("browser", {}).get("hit"),
        "submitHit": click_sub.get("browser", {}).get("hit"),
        "eventCount": len(frame_events),
    }


def run_scroll_exercise(run: BrowserRun, address: str, run_tag: str):
    run.clear_events(run_tag)
    run.show_url("a", address, f"{run.primary_site}/long?run={run_tag}")
    snap1, _ = run.snapshot("a", address)
    require(snap1.get("state") == "committed", f"snapshot /long failed: {snap1}")
    view1 = snap1["browser"]["view"]
    y0 = view1["viewport"].get("scrollOffset", {}).get("y", 0)
    bottom_node1 = require_node(snap1["browser"]["nodes"], role="button", name_contains="Bottom offscreen button")
    require(bottom_node1.get("inViewport") is False, f"expected bottom button offscreen initially: {bottom_node1}")

    assert_dispatched(*run.cli("a", "scroll", address, "down"), "scroll down")
    snap2, _ = run.snapshot("a", address)
    y1 = snap2["browser"]["view"]["viewport"].get("scrollOffset", {}).get("y", 0)
    require(y1 > y0, f"expected scrollOffset.y to increase after scroll down ({y0} -> {y1})")

    inner_top = require_node(snap2["browser"]["nodes"], role="button", name_contains="Inner top button")
    assert_dispatched(*run.cli("a", "scroll", address, "down", "700", inner_top["ref"]), "inner scroll down")
    snap_inner, _ = run.snapshot("a", address)
    inner_bottom = require_node(snap_inner["browser"]["nodes"], role="button", name_contains="Inner bottom button")
    inner_click = assert_dispatched(*run.cli("a", "click", address, inner_bottom["ref"]), "click inner bottom")
    require(inner_click["browser"].get("hit", {}).get("matched") is True, f"inner click did not match: {inner_click}")

    bottom_node2 = require_node(snap_inner["browser"]["nodes"], role="button", name_contains="Bottom offscreen button")
    assert_dispatched(*run.cli("a", "scroll", address, bottom_node2["ref"], "--into-view"), "scroll into-view")
    snap3, _ = run.snapshot("a", address)
    y2 = snap3["browser"]["view"]["viewport"].get("scrollOffset", {}).get("y", 0)
    bottom_node3 = require_node(snap3["browser"]["nodes"], role="button", name_contains="Bottom offscreen button")
    require(bottom_node3.get("inViewport") is True, f"expected bottom button inViewport after --into-view: {bottom_node3}")
    require(y2 > y1, f"expected scrollOffset.y to advance ({y1} -> {y2})")

    bottom_click = assert_dispatched(*run.cli("a", "click", address, bottom_node3["ref"]), "click bottom button")
    require(bottom_click["browser"].get("hit", {}).get("matched") is True, f"bottom click did not match: {bottom_click}")
    return {"scrollY": [y0, y1, y2], "bottomHit": bottom_click["browser"]["hit"]}


# --- Scenarios 1 through 20 ---

def scenario_1(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s1"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap, _ = run.snapshot("a", address)
    require(snap.get("state") == "committed", f"snapshot failed: {snap}")
    nodes = snap["browser"]["nodes"]
    outline = snap.get("outline") or snap["browser"].get("outline", "")
    verify_outline_matches_nodes(outline, nodes)

    expected = [
        ("textbox", "Full name"),
        ("textbox", "Password"),
        ("textbox", "Notes"),
        ("textbox", "Rich editor"),
        (("combobox", "listbox"), "Country"),
        (("listbox", "combobox"), "Tags"),
        ("checkbox", "Agree to terms"),
        ("radio", "Low"),
        ("radio", "High"),
        ("button", "Submit form"),
    ]
    found_refs = {}
    for role, name in expected:
        node = require_node(nodes, role=role, name_contains=name)
        parse_ref_num(node["ref"])
        require(isinstance(node.get("states"), list), f"node missing states list: {node}")
        found_refs[name] = {"ref": node["ref"], "role": node["role"], "states": node["states"]}
    return {"controls": found_refs, "nodeCount": len(list(flatten_nodes(nodes)))}


def scenario_2(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s2"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap1, _ = run.snapshot("a", address)
    snap2, _ = run.snapshot("a", address)
    snap_b, _ = run.snapshot("b", address)

    def ref_map(snap):
        return {(n["role"], n["name"]): n["ref"] for n, _, _ in flatten_nodes(snap["browser"]["nodes"]) if n.get("name")}

    m1, m2, mb = ref_map(snap1), ref_map(snap2), ref_map(snap_b)
    require(m1 == m2, "re-snapshot changed refs on unchanged page")
    require(m1 == mb, "second controller saw different refs on unchanged page")
    max_before_dynamic = max(parse_ref_num(r) for r in m1.values())

    add_btn = require_node(snap1["browser"]["nodes"], role="button", name_contains="Add dynamic button")
    assert_dispatched(*run.cli("a", "click", address, add_btn["ref"]), "click Add dynamic button")
    snap_dyn, _ = run.snapshot("a", address)
    m_dyn = ref_map(snap_dyn)
    for key, ref in m1.items():
        require(m_dyn.get(key) == ref, f"dynamic DOM addition changed existing ref for {key}: {ref} -> {m_dyn.get(key)}")
    dyn_node = require_node(snap_dyn["browser"]["nodes"], role="button", name_contains="Dynamic action 1")
    dyn_num = parse_ref_num(dyn_node["ref"])
    require(dyn_num > max_before_dynamic, f"new dynamic node ref {dyn_num} not greater than {max_before_dynamic}")
    max_before_reload = max(parse_ref_num(r) for r in m_dyn.values())
    pre_reload_ref = add_btn["ref"]

    assert_dispatched(*run.cli("a", "reload", address), "reload")
    time.sleep(0.5)
    snap_post = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed"
        and s["browser"]["view"]["documentId"] != snap_dyn["browser"]["view"]["documentId"],
        timeout=15.0,
    )
    m_post = ref_map(snap_post)
    min_post_reload = min(parse_ref_num(r) for r in m_post.values())
    require(min_post_reload > max_before_reload,
            f"post-reload refs ({min_post_reload}) must be strictly higher than pre-reload max ({max_before_reload})")

    stale_res, stale_code = run.cli("a", "click", address, pre_reload_ref, failure=True)
    require(stale_code != 0 and stale_res.get("code") == "stale_ref",
            f"expected stale_ref on pre-reload ref {pre_reload_ref}, got: {stale_res}")
    require(stale_res.get("details", {}).get("reason") == "document_replaced",
            f"expected stale_ref reason document_replaced, got: {stale_res}")
    return {
        "maxBeforeReload": max_before_reload,
        "minPostReload": min_post_reload,
        "staleRefResult": stale_res,
    }


def scenario_3(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s3"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    return run_form_exercise(run, address, tag, verify_trusted=True)


def scenario_4(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s4"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/frames?run={tag}")
    snap = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and len(s["browser"].get("frames", [])) >= 3,
        timeout=15.0,
    )
    frames = snap["browser"]["frames"]
    nodes = snap["browser"]["nodes"]
    cross_frames = [f for f in frames if f.get("origin") == run.cross_site]
    require(len(cross_frames) >= 2, f"expected cross-site + nested same-site iframes from {run.cross_site}, got: {frames}")
    cross_child = next((f for f in cross_frames if "cross-child" in f.get("url", "")), cross_frames[0])
    nested_child = next((f for f in cross_frames if "nested-child" in f.get("url", "")), cross_frames[-1])

    def find_iframe_node(search_nodes, frame_info):
        owner_ref = frame_info.get("owner")
        for node, _depth, _parent in flatten_nodes(search_nodes):
            if node.get("role") != "iframe":
                continue
            if owner_ref and node.get("ref") == owner_ref:
                return node
            if find_node(node.get("children"), frame=frame_info["frame"]) is not None:
                return node
        return None

    cross_iframe = find_iframe_node(nodes, cross_child)
    require(cross_iframe is not None, f"missing iframe node owning cross-site frame {cross_child}")
    require_node(cross_iframe.get("children"), role="textbox", name_contains="Full name", frame=cross_child["frame"])
    require_node(cross_iframe.get("children"), role="button", name_contains="Submit form", frame=cross_child["frame"])

    nested_iframe = find_iframe_node(cross_iframe.get("children"), nested_child)
    require(nested_iframe is not None, f"missing nested iframe node under cross-site iframe for {nested_child}")
    require_node(nested_iframe.get("children"), role="textbox", name_contains="Full name", frame=nested_child["frame"])
    require_node(nested_iframe.get("children"), role="button", name_contains="Submit form", frame=nested_child["frame"])

    outer_result = run_form_exercise(
        run, address, tag,
        frame_filter=cross_child["frame"],
        expected_frame_tag="cross-child",
        verify_trusted=True,
    )
    require(outer_result["submitHit"].get("matched") is True, f"cross-site submit hit not matched: {outer_result}")

    nested_result = run_form_exercise(
        run, address, tag,
        frame_filter=nested_child["frame"],
        expected_frame_tag="nested-child",
        verify_trusted=True,
    )
    require(nested_result["submitHit"].get("matched") is True, f"nested iframe submit hit not matched: {nested_result}")

    return {
        "frameCount": len(frames),
        "crossIframeRef": cross_iframe["ref"],
        "nestedIframeRef": nested_iframe["ref"],
        "crossChild": outer_result,
        "nestedChild": nested_result,
    }


def scenario_5(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s5"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap, _ = run.snapshot("a", address)
    text_ref = require_node(snap["browser"]["nodes"], role="textbox", name_contains="Full name")["ref"]

    assert_dispatched(*run.cli("a", "fill", address, text_ref, "Initial Value"), "fill before select-all")
    select_all = "Meta+a" if (run.display_os == "darwin" and run.is_electron) else "Control+a"
    assert_dispatched(*run.cli("a", "press", address, select_all), f"press {select_all}")
    assert_dispatched(*run.cli("a", "type", address, "Caf"), "type replacement")
    assert_dispatched(*run.cli("a", "press", address, "é"), "press accented char")

    snap_after_accent, _ = run.snapshot("a", address)
    text_node = require_node(snap_after_accent["browser"]["nodes"], role="textbox", name_contains="Full name")
    require(text_node.get("value") == "Café", f"expected 'Café' after select-all + type + press é, got: {text_node}")

    assert_dispatched(*run.cli("a", "press", address, "Tab"), "press Tab")
    snap_tab, _ = run.snapshot("a", address)
    pass_node = require_node(snap_tab["browser"]["nodes"], role="textbox", name_contains="Password")
    require("focused" in pass_node.get("states", []), f"expected Password focused after Tab: {pass_node}")

    assert_dispatched(*run.cli("a", "press", address, "Enter", text_ref), "press Enter implicit submit")
    events = run.wait_for_event(tag, lambda e: e.get("type") == "submit")
    return {"finalValue": text_node.get("value"), "selectAllKey": select_all, "submitLogged": len(events)}


def scenario_6(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s6"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/canvas?run={tag}")
    cap_agent = f"s6-cap-{run.run_id}"
    _before_png, cap1 = run.capture(cap_agent, address, "s6-canvas-before")
    view1 = cap1.get("browser", {}).get("view")
    require(view1 is not None, f"capture on web-view pane missing browser.view: {cap1}")
    if run.args.check_appliance_composition:
        require(cap1.get("composition"), f"expected appliance composition on capture: {cap1}")

    target_x, target_y = 180, 140
    assert_dispatched(*run.cli(cap_agent, "click", address, f"{target_x},{target_y}"), "capture-only coordinate click")
    run.wait_for_event(tag, lambda e: e.get("type") == "canvas_dot")
    after_png, cap2 = run.capture(cap_agent, address, "s6-canvas-after")
    top_dot = verify_red_dot_in_png(after_png, cap2["browser"]["view"]["viewport"], target_x, target_y,
                                    composition=cap2.get("composition"))

    frame_tag = f"{run.run_id}-s6-frame"
    run.clear_events(frame_tag)
    run.show_url("a", address, f"{run.primary_site}/frames-canvas?run={frame_tag}")
    frame_agent = f"s6-frame-{run.run_id}"
    _fb, fcap1 = run.capture(frame_agent, address, "s6-frames-canvas-before")
    require(fcap1.get("browser", {}).get("view") is not None, f"frames-canvas capture missing browser.view: {fcap1}")
    fx, fy = 220, 220
    assert_dispatched(*run.cli(frame_agent, "click", address, f"{fx},{fy}"), "cross-site iframe coordinate click")
    run.wait_for_event(frame_tag, lambda e: e.get("type") == "canvas_dot")
    fafter_png, fcap2 = run.capture(frame_agent, address, "s6-frames-canvas-after")
    frame_dot = verify_red_dot_in_png(fafter_png, fcap2["browser"]["view"]["viewport"], fx, fy,
                                      composition=fcap2.get("composition"))

    zoom_dot = None
    if run.args.review_screens:
        run.run_hook_or_prompt(None, "Change page zoom or content scale on the canvas pane.", "Scenario 6 zoom")
        zoom_agent = f"s6-zoom-{run.run_id}"
        _zb, _zcap1 = run.capture(zoom_agent, address, "s6-zoom-before")
        prior_dots = sum(1 for e in run.fetch_events(frame_tag) if e.get("type") == "canvas_dot")
        zx, zy = 260, 200
        assert_dispatched(*run.cli(zoom_agent, "click", address, f"{zx},{zy}"), "zoomed coordinate click")
        wait_for(
            lambda: sum(1 for e in run.fetch_events(frame_tag) if e.get("type") == "canvas_dot"),
            lambda count: count > prior_dots,
            timeout=10.0,
        )
        zafter_png, zcap2 = run.capture(zoom_agent, address, "s6-zoom-after")
        zoom_dot = verify_red_dot_in_png(zafter_png, zcap2["browser"]["view"]["viewport"], zx, zy,
                                         composition=zcap2.get("composition"))

    return {"topCanvasDot": top_dot, "crossIframeCanvasDot": frame_dot, "zoomedDot": zoom_dot}


def scenario_7(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s7"
    return run_scroll_exercise(run, address, tag)


def scenario_8(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s8"
    run.show_url("a", address, f"{run.primary_site}/navigation?run={tag}")
    snap1, _ = run.snapshot("a", address)
    push_ref = require_node(snap1["browser"]["nodes"], role="button", name_contains="Push state route")["ref"]
    dyn_ref = require_node(snap1["browser"]["nodes"], role="button", name_contains="Add dynamic button")["ref"]
    link2_ref = require_node(snap1["browser"]["nodes"], role="link", name_contains="Go to page 2")["ref"]

    assert_dispatched(*run.cli("a", "click", address, push_ref), "click pushState")
    assert_dispatched(*run.cli("a", "click", address, dyn_ref), "act with old ref after pushState without re-snapshot")

    assert_dispatched(*run.cli("a", "click", address, link2_ref), "click link to /nav/2")
    time.sleep(0.5)
    stale_res, stale_code = run.cli("a", "click", address, dyn_ref, failure=True)
    require(stale_code != 0 and stale_res.get("code") == "stale_view",
            f"expected stale_view after link navigation without snapshot, got: {stale_res}")

    snap2, _ = run.snapshot("a", address)
    require("/nav/2" in snap2["browser"]["view"]["url"], f"expected /nav/2 after link click, got: {snap2['browser']['view']}")
    link3_ref = require_node(snap2["browser"]["nodes"], role="link", name_contains="Go to page 3")["ref"]
    assert_dispatched(*run.cli("a", "click", address, link3_ref), "click link to /nav/3 after re-snapshot")
    return {"staleViewAfterNav": stale_res, "nav2Url": snap2["browser"]["view"]["url"]}


def scenario_9(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s9"
    run.show_url("a", address, f"{run.primary_site}/nav/1?run={tag}")
    hist_before = run.cli_ok("a", "history", address)
    count_before = len(hist_before.get("entries", hist_before.get("history", [])))

    snap1, _ = run.snapshot("a", address)
    link2 = require_node(snap1["browser"]["nodes"], role="link", name_contains="Go to page 2")["ref"]
    assert_dispatched(*run.cli("a", "click", address, link2), "navigate to /nav/2")
    snap2 = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and "/nav/2" in s["browser"]["view"]["url"],
        timeout=10.0,
    )
    link3 = require_node(snap2["browser"]["nodes"], role="link", name_contains="Go to page 3")["ref"]
    assert_dispatched(*run.cli("a", "click", address, link3), "navigate to /nav/3")
    wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and "/nav/3" in s["browser"]["view"]["url"],
        timeout=10.0,
    )

    assert_dispatched(*run.cli("a", "back", address), "browser back")
    snap_back = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and "/nav/2" in s["browser"]["view"]["url"],
        timeout=10.0,
    )
    assert_dispatched(*run.cli("a", "forward", address), "browser forward")
    snap_fwd = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and "/nav/3" in s["browser"]["view"]["url"],
        timeout=10.0,
    )
    assert_dispatched(*run.cli("a", "reload", address), "browser reload")
    time.sleep(0.4)
    snap_reload, _ = run.snapshot("a", address)

    hist_after = run.cli_ok("a", "history", address)
    count_after = len(hist_after.get("entries", hist_after.get("history", [])))
    if run.is_electron:
        require(count_after == count_before,
                f"Electron pane history should stay unchanged ({count_before} -> {count_after})")
    else:
        require(count_after > count_before,
                f"Apple pane history should record new entries on visits/back/forward ({count_before} -> {count_after})")
    return {
        "historyCountBefore": count_before,
        "historyCountAfter": count_after,
        "backUrl": snap_back["browser"]["view"]["url"],
        "forwardUrl": snap_fwd["browser"]["view"]["url"],
        "reloadUrl": snap_reload["browser"]["view"]["url"],
    }


def scenario_10(run: BrowserRun, address: str, _secondary: str | None):
    if run.is_electron:
        run.run_hook_or_prompt(
            None,
            "Cover or background the target Electron pane (or focus another app / split pane) and leave OS pointer still.",
            "Scenario 10",
        )
    else:
        run.run_hook_or_prompt(
            None,
            "Place the target iPad pane in a background window scene or unfocused split pane and watch for software keyboard.",
            "Scenario 10",
        )
    tag_form = f"{run.run_id}-s10-form"
    run.clear_events(tag_form)
    run.show_url("a", address, f"{run.primary_site}/form?run={tag_form}")
    form_res = run_form_exercise(run, address, tag_form, verify_trusted=True)

    if run.is_electron:
        events = run.fetch_events(tag_form)
        focus_evts = [e for e in events if e.get("type") in ("focus", "focusin")]
        blur_evts = [e for e in events if e.get("type") == "blur"]
        styled = [e for e in focus_evts if e.get("matchesFocus") is True and "255, 0, 128" in str(e.get("outlineColor", ""))]
        require(focus_evts and blur_evts, "Electron unfocused pane did not emit focus/focusin/blur events")
        require(styled, f"Electron unfocused pane did not match :focus styling; focus events: {focus_evts[:3]}")

    tag_scroll = f"{run.run_id}-s10-scroll"
    scroll_res = run_scroll_exercise(run, address, tag_scroll)
    return {"form": form_res, "scroll": scroll_res}


def scenario_11(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s11"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap_a, _ = run.snapshot("a", address)
    btn_ref = require_node(snap_a["browser"]["nodes"], role="button", name_contains="Submit form")["ref"]

    show_b = run.show_url("b", address, f"{run.primary_site}/navigation?run={tag}-b")
    new_entry_id = show_b["entryId"]

    ref_res, ref_code = run.cli("a", "click", address, btn_ref, failure=True)
    require(ref_code != 0 and ref_res.get("code") == "stale_view",
            f"expected stale_view for interleaved ref click, got: {ref_res}")
    require(ref_res.get("details", {}).get("view", {}).get("entryId") == new_entry_id,
            f"stale_view did not report controller B's entry {new_entry_id}: {ref_res}")

    cap_agent = f"s11-cap-{run.run_id}"
    run.show_url("a", address, f"{run.primary_site}/canvas?run={tag}-c")
    run.capture(cap_agent, address, "s11-interleave-canvas")
    show_b2 = run.show_url("b", address, f"{run.primary_site}/protected?run={tag}-b2")

    pt_res, pt_code = run.cli(cap_agent, "click", address, "120,120", failure=True)
    require(pt_code != 0 and pt_res.get("code") == "stale_view",
            f"expected stale_view for interleaved coordinate click, got: {pt_res}")
    require(pt_res.get("details", {}).get("view", {}).get("entryId") == show_b2["entryId"],
            f"coordinate stale_view did not report new entry {show_b2['entryId']}: {pt_res}")
    return {"refStaleView": ref_res, "pointStaleView": pt_res}


def scenario_12(run: BrowserRun, address: str, secondary: str | None):
    pane_b = run.ensure_secondary_pane(address, secondary)
    tag_a = f"{run.run_id}-s12-a"
    tag_b = f"{run.run_id}-s12-b"
    run.clear_events(tag_a)
    run.clear_events(tag_b)
    run.show_url("a", address, f"{run.primary_site}/form?run={tag_a}")
    run.show_url("b", pane_b, f"{run.primary_site}/form?run={tag_b}")
    snap_a, _ = run.snapshot("a", address)
    snap_b, _ = run.snapshot("b", pane_b)
    ref_a = require_node(snap_a["browser"]["nodes"], role="textbox", name_contains="Full name")["ref"]
    ref_b = require_node(snap_b["browser"]["nodes"], role="textbox", name_contains="Full name")["ref"]

    res_a, res_b = concurrent(
        lambda: run.cli("a", "type", address, ref_a, "PaneA concurrent"),
        lambda: run.cli("b", "type", pane_b, ref_b, "PaneB concurrent"),
    )
    assert_dispatched(*res_a, "concurrent type pane A")
    assert_dispatched(*res_b, "concurrent type pane B")

    snap_a2, _ = run.snapshot("a", address)
    snap_b2, _ = run.snapshot("b", pane_b)
    val_a = require_node(snap_a2["browser"]["nodes"], role="textbox", name_contains="Full name").get("value")
    val_b = require_node(snap_b2["browser"]["nodes"], role="textbox", name_contains="Full name").get("value")
    require(val_a == "PaneA concurrent" and val_b == "PaneB concurrent",
            f"concurrent values corrupted: A={val_a!r} B={val_b!r}")

    notes_ref = require_node(snap_a2["browser"]["nodes"], role="textbox", name_contains="Notes")["ref"]
    assert_dispatched(*run.cli("a", "fill", address, notes_ref, "Focus moved here"), "same-pane focus move fill")
    snap_a3, _ = run.snapshot("a", address)
    notes_node = require_node(snap_a3["browser"]["nodes"], role="textbox", name_contains="Notes")
    require("focused" in notes_node.get("states", []), f"expected focus to move to agent's target field: {notes_node}")

    person_concurrent = None
    if run.args.review_screens:
        run.show_url("b", pane_b, f"{run.primary_site}/form?run={tag_b}-person")
        snap_b_person, _ = run.snapshot("b", pane_b)
        ref_b_person = require_node(snap_b_person["browser"]["nodes"], role="textbox", name_contains="Full name")["ref"]
        input(
            f"[Scenario 12] Begin scrolling and typing in pane {address} right after pressing Enter; "
            f"agent B will type into pane {pane_b} concurrently. Press Enter to start. "
        )
        assert_dispatched(
            *run.cli("b", "type", pane_b, ref_b_person, "AgentB while person types"),
            "agent B concurrent type while person scrolls and types",
        )
        run.run_hook_or_prompt(
            None,
            f"Confirm you scrolled and typed cleanly in pane {address} without focus stealing from pane {pane_b}.",
            "Scenario 12 person verify",
        )
        snap_b_person2, _ = run.snapshot("b", pane_b)
        val_b_person = require_node(snap_b_person2["browser"]["nodes"], role="textbox", name_contains="Full name").get("value")
        require(val_b_person == "AgentB while person types",
                f"agent B text corrupted during person interaction: {val_b_person!r}")
        person_concurrent = {"paneB": val_b_person, "verified": True}

    return {"paneA": val_a, "paneB": val_b, "samePaneFocusMoved": True, "personConcurrent": person_concurrent}


def scenario_13(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s13"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap1, _ = run.snapshot("a", address)
    btn_ref = require_node(snap1["browser"]["nodes"], role="button", name_contains="Submit form")["ref"]

    run.run_hook_or_prompt(run.args.on_drawing_mode_cmd, f"Enter drawing mode on pane {address}.", "Scenario 13")
    try:
        act_res, act_code = run.cli("a", "click", address, btn_ref, failure=True)
        require(act_code != 0 and act_res.get("code") == "drawing_mode",
                f"expected drawing_mode refusal, got: {act_res}")
        snap_draw, snap_code = run.snapshot("a", address)
        require(snap_code == 0 and snap_draw.get("state") == "committed",
                f"snapshot should succeed in drawing mode: {snap_draw}")
        require(snap_draw["browser"]["view"].get("drawingMode") is True,
                f"expected view.drawingMode=true: {snap_draw['browser']['view']}")
        return {"actRefusal": act_res, "snapshotDrawingMode": True}
    finally:
        if run.args.on_drawing_mode_cmd or run.args.review_screens:
            run.run_hook_or_prompt(run.args.on_drawing_mode_cmd, f"Exit drawing mode on pane {address}.", "Scenario 13 cleanup")


def scenario_14(run: BrowserRun, address: str, secondary: str | None):
    if not run.is_electron:
        raise ScenarioSkipped("Scenario 14 (blocking JS alert dialog) is Electron only")
    if not (run.args.on_dialog_dismiss_cmd or run.args.review_screens):
        raise ScenarioSkipped("Scenario 14 requires --on-dialog-dismiss-cmd or --review-screens to dismiss alert()")

    pane_b = run.ensure_secondary_pane(address, secondary)
    tag = f"{run.run_id}-s14"
    run.show_url("a", address, f"{run.primary_site}/dialog?run={tag}")
    snap, _ = run.snapshot("a", address)
    alert_ref = require_node(snap["browser"]["nodes"], role="button", name_contains="Trigger alert")["ref"]
    ping_ref = require_node(snap["browser"]["nodes"], role="button", name_contains="Ping dialog page")["ref"]

    act1, code1 = run.cli("a", "click", address, alert_ref)
    require(code1 == 0 and act1.get("state") == "pending", f"expected pending on alert(): {act1}")
    require(act1.get("browser", {}).get("blockedBy") == "dialog", f"expected blockedBy='dialog': {act1}")

    act2, code2 = run.cli("a", "click", address, ping_ref)
    require(code2 == 0 and act2.get("state") == "pending", f"expected immediate pending for second act: {act2}")

    blocked_snap, blocked_code = run.snapshot("a", address, failure=True)
    require(blocked_code != 0 and blocked_snap.get("code") == "page_blocked",
            f"expected page_blocked on snapshot while dialog open: {blocked_snap}")

    other_show = run.show_url("b", pane_b, f"{run.primary_site}/protected?run={tag}-other")
    require(other_show.get("state") in ("loaded", "displayed"), f"show on sibling pane blocked by dialog: {other_show}")

    run.run_hook_or_prompt(run.args.on_dialog_dismiss_cmd, "Dismiss the alert dialog on screen now.", "Scenario 14")
    final1 = run.reconcile("a", act1["requestId"])
    final2 = run.reconcile("a", act2["requestId"])
    require(final1.get("state") == "dispatched" and final2.get("state") == "dispatched",
            f"expected both acts dispatched after dismissal: {final1}, {final2}")
    return {"act1": final1, "act2": final2, "blockedSnapshot": blocked_snap}


def scenario_15(run: BrowserRun, address: str, _secondary: str | None):
    if not run.is_apple:
        raise ScenarioSkipped("Scenario 15 (auto-cancelled confirm() dialog) is Apple only")
    tag = f"{run.run_id}-s15"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/dialog?run={tag}")
    snap1, _ = run.snapshot("a", address)
    del_ref = require_node(snap1["browser"]["nodes"], role="button", name_contains="Delete row")["ref"]

    res = assert_dispatched(*run.cli("a", "click", address, del_ref), "click confirm() delete button")
    events = run.wait_for_event(tag, lambda e: e.get("type") == "confirm_result")
    latest = [e for e in events if e.get("type") == "confirm_result"][-1]
    require(latest.get("value") == "preserved", f"expected confirm() to return false and preserve row: {latest}")
    snap2, _ = run.snapshot("a", address)
    require_node(snap2["browser"]["nodes"], name_contains="Delete row")
    return {"clickResult": res, "confirmEvent": latest}


def scenario_16(run: BrowserRun, address: str, _secondary: str | None):
    if not (run.args.on_display_restart_cmd or run.args.on_connection_drop_cmd or run.args.review_screens):
        raise ScenarioSkipped("Scenario 16 requires restart/drop hooks or --review-screens")

    tag = f"{run.run_id}-s16"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap, _ = run.snapshot("a", address)
    btn_ref = require_node(snap["browser"]["nodes"], role="button", name_contains="Submit form")["ref"]

    restart_info = None
    if run.args.on_display_restart_cmd or run.args.review_screens:
        with InFlightFaultProxy(run.url) as fault_proxy:
            res, _ = run.cli("a", "click", address, btn_ref, failure=True, service_url=fault_proxy.url)
            require(fault_proxy.dropped.is_set(),
                    f"in-flight fault proxy did not intercept reply for restart test: {res}")
        req_id = res.get("requestId")
        require(req_id and res.get("state") in ("unknown", "pending"),
                f"expected unknown/pending with requestId after in-flight drop, got: {res}")
        run.run_hook_or_prompt(
            run.args.on_display_restart_cmd,
            "Restart the display process now so browserEpoch changes and wait for it to reconnect.",
            "Scenario 16 restart",
        )
        wait_for(
            lambda: run.cli("a", "list", failure=True)[0],
            lambda d: d.get("type") == "directory"
            and any(
                w.get("online") and any(f"{w['windowLabel']}{p['paneLabel']}" == address for p in w.get("panes", []))
                for w in d.get("windows", [])
            ),
            timeout=30.0,
        )
        status_res, status_code = run.cli("a", "status", req_id, failure=True)
        require(status_code != 0 and status_res.get("state") == "unknown"
                and status_res.get("code") == "display_restarted",
                f"expected unknown/display_restarted from status after display restart, got exit={status_code} {status_res}")
        retry_res, retry_code = run.cli("a", "retry", req_id, failure=True)
        require(retry_code != 0 and retry_res.get("state") == "unknown"
                and retry_res.get("code") == "display_restarted",
                f"CLI must refuse retry with unknown/display_restarted after display restart, got exit={retry_code} {retry_res}")
        restart_info = {"click": res, "status": status_res, "statusExit": status_code, "retry": retry_res}

    drop_info = None
    if run.args.on_connection_drop_cmd or run.args.review_screens:
        run.clear_events(f"{tag}-drop")
        run.show_url("a", address, f"{run.primary_site}/form?run={tag}-drop")
        snap_d, _ = run.snapshot("a", address)
        btn_d = require_node(snap_d["browser"]["nodes"], role="button", name_contains="Submit form")["ref"]
        with InFlightFaultProxy(run.url) as fault_proxy:
            res_d, _ = run.cli("a", "click", address, btn_d, failure=True, service_url=fault_proxy.url)
            require(fault_proxy.dropped.is_set(),
                    f"in-flight fault proxy did not intercept reply for connection-drop test: {res_d}")
        if run.args.on_connection_drop_cmd:
            run.run_hook_or_prompt(
                run.args.on_connection_drop_cmd,
                "Connection dropped without restarting the display.",
                "Scenario 16 connection drop",
            )
        req_id_d = res_d.get("requestId")
        require(req_id_d and res_d.get("state") in ("unknown", "pending"),
                f"missing unknown/pending requestId on connection-drop act: {res_d}")
        settled = run.reconcile("a", req_id_d)
        require(settled.get("state") == "dispatched", f"expected ledger dispatched after reconnect: {settled}")
        retry_d, retry_d_code = run.cli("a", "retry", req_id_d, failure=True)
        require(retry_d_code == 0 and retry_d.get("state") == "dispatched",
                f"expected idempotent dispatched on retry of same requestId: exit={retry_d_code} {retry_d}")
        run.wait_for_event(f"{tag}-drop", lambda e: e.get("type") == "submit")
        events = run.fetch_events(f"{tag}-drop")
        submits = [e for e in events if e.get("type") == "submit"]
        require(len(submits) == 1, f"expected exactly 1 submit (no double dispatch), got {len(submits)}")
        drop_info = {"settled": settled, "retry": retry_d, "submitCount": len(submits)}

    return {"displayRestart": restart_info, "connectionDrop": drop_info}


def scenario_17(run: BrowserRun, address: str, _secondary: str | None):
    fresh_agent = f"s17-fresh-{run.run_id}"
    no_view_res, no_view_code = run.cli(fresh_agent, "click", address, "@e1", failure=True)
    require(no_view_code != 0 and no_view_res.get("code") == "no_view",
            f"expected local CLI no_view on fresh state root, got: {no_view_res}")

    pdf_path = run.args.pdf
    if pdf_path is None:
        pdf_path = run.directory / "s17-generated.pdf"
        write_minimal_pdf(pdf_path)
    run.show_pdf("a", address, pdf_path)
    pdf_res, pdf_code = run.snapshot("a", address, failure=True)
    require(pdf_code != 0 and pdf_res.get("code") == "unsupported_content",
            f"expected unsupported_content on PDF pane, got: {pdf_res}")

    unsupported_action = None
    if run.args.unsupported_address:
        ua_res, ua_code = run.snapshot("a", run.args.unsupported_address, failure=True)
        require(ua_code != 0 and ua_res.get("code") == "unsupported_action",
                f"expected unsupported_action on {run.args.unsupported_address}, got: {ua_res}")
        unsupported_action = ua_res

    return {"noView": no_view_res, "unsupportedContent": pdf_res, "unsupportedAction": unsupported_action}


def scenario_18(run: BrowserRun, address: str, _secondary: str | None):
    if not run.is_electron:
        raise ScenarioSkipped("Scenario 18 (Electron renderer kill) is Electron only")
    if not (run.args.on_renderer_kill_cmd or run.args.review_screens):
        raise ScenarioSkipped("Scenario 18 requires --on-renderer-kill-cmd or --review-screens")

    tag = f"{run.run_id}-s18"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap1, _ = run.snapshot("a", address)
    btn_ref = require_node(snap1["browser"]["nodes"], role="button", name_contains="Submit form")["ref"]
    old_doc = snap1["browser"]["view"]["documentId"]

    run.run_hook_or_prompt(run.args.on_renderer_kill_cmd, "Kill the Electron renderer process for the target pane.", "Scenario 18")
    act_res, act_code = run.cli("a", "click", address, btn_ref, failure=True)
    require(act_code != 0 and act_res.get("code") in ("browser_unavailable", "stale_view"),
            f"expected browser_unavailable or stale_view after renderer kill, got: {act_res}")

    recovered = wait_for(
        lambda: run.snapshot("a", address, failure=True)[0],
        lambda s: s.get("state") == "committed" and s["browser"]["view"]["documentId"] != old_doc,
        timeout=20.0,
    )
    require(len(recovered["browser"]["nodes"]) > 0, "recovered snapshot has no nodes")
    return {"afterKill": act_res, "recoveredDocumentId": recovered["browser"]["view"]["documentId"]}


def scenario_19(run: BrowserRun, address: str, _secondary: str | None):
    tag = f"{run.run_id}-s19"
    run.clear_events(tag)
    run.show_url("a", address, f"{run.primary_site}/protected?run={tag}")
    snap1, _ = run.snapshot("a", address)
    outline1 = snap1.get("outline") or snap1["browser"].get("outline", "")
    require("Top-level page" in outline1 or find_node(snap1["browser"]["nodes"], name_contains="Top-level page") is not None,
            f"expected Top-level page on framing-protected fixture: {outline1}")

    inp = require_node(snap1["browser"]["nodes"], role="textbox", name_contains="Protected input")["ref"]
    btn = require_node(snap1["browser"]["nodes"], role="button", name_contains="Confirm protected action")["ref"]
    assert_dispatched(*run.cli("a", "fill", address, inp, "top-level-ok"), "fill protected input")
    assert_dispatched(*run.cli("a", "click", address, btn), "click protected button")

    snap2, _ = run.snapshot("a", address)
    outline2 = snap2.get("outline") or snap2["browser"].get("outline", "")
    require("Protected interaction confirmed" in outline2
            or find_node(snap2["browser"]["nodes"], name_contains="Protected interaction confirmed") is not None,
            "protected page interaction did not confirm")
    return {"topLevelVerified": True, "interactionConfirmed": True}


def extract_skill_commands(skill_path: Path):
    text = skill_path.read_text(encoding="utf-8")
    match = re.search(r"^##\s+Control a web page\b(.*)$", text, flags=re.MULTILINE | re.DOTALL)
    require(match is not None, f"{skill_path}: missing '## Control a web page' section")
    section = re.split(r"^##\s+", match.group(1), maxsplit=1, flags=re.MULTILINE)[0]
    commands = []
    for block in re.findall(r"```(?:sh|bash)?\n(.*?)```", section, flags=re.DOTALL):
        for raw_line in block.splitlines():
            line = raw_line.split("#", 1)[0].strip()
            if not line or not line.startswith("surf-ace "):
                continue
            for part in line.split("|"):
                cmd = part.strip()
                if not cmd:
                    continue
                if not cmd.startswith("surf-ace "):
                    cmd = "surf-ace " + cmd
                commands.append(cmd)
    require(commands, f"{skill_path}: no 'surf-ace' commands found in 'Control a web page'")
    return commands


def scenario_20(run: BrowserRun, address: str, _secondary: str | None):
    skill_path = run.args.skill_path
    if skill_path is None:
        candidate = Path(__file__).resolve().parents[3] / "integrations/tightbeam/skills/surf-ace/SKILL.md"
        skill_path = candidate
    if not skill_path.is_file():
        raise ScenarioSkipped(f"skill file not found at {skill_path}")

    commands = extract_skill_commands(skill_path)
    tag = f"{run.run_id}-s20"
    run.show_url("a", address, f"{run.primary_site}/form?run={tag}")
    snap, _ = run.snapshot("a", address)
    nodes = snap["browser"]["nodes"]
    ref_button = require_node(nodes, role="button", name_contains="Submit form")["ref"]
    ref_text = require_node(nodes, role="textbox", name_contains="Full name")["ref"]
    ref_notes = require_node(nodes, role="textbox", name_contains="Notes")["ref"]
    ref_select = require_node(nodes, role=("combobox", "listbox"), name_contains="Country")["ref"]

    executed = []
    for raw_cmd in commands:
        tokens = shlex.split(raw_cmd)
        require(tokens and tokens[0] == "surf-ace", f"unexpected skill command: {raw_cmd}")
        verb = tokens[1]
        args = []
        for idx, tok in enumerate(tokens[2:]):
            if idx == 0 and (tok.isdigit() or tok.upper() == "ADDRESS" or re.fullmatch(r"[a-z]{1,2}\d+", tok)):
                args.append(address)
            elif re.fullmatch(r"@e\d+", tok) or tok == "@REF":
                if verb == "fill":
                    args.append(ref_text)
                elif verb == "type":
                    args.append(ref_notes)
                elif verb == "select":
                    args.append(ref_select)
                else:
                    args.append(ref_button)
            elif tok.endswith(".png"):
                args.append(str(run.captures_dir / f"s20-{Path(tok).name}"))
            else:
                args.append(tok)
        if verb in ("back", "forward"):
            res, code = run.cli("a", verb, *args, failure=True)
            if code != 0 and res.get("code") == "stale_view":
                run.snapshot("a", address)
                res, code = run.cli("a", verb, *args, failure=True)
            require(code == 0 or res.get("code") == "no_page_history",
                    f"skill command {raw_cmd!r} failed unexpectedly: {res}")
            if code == 0 and res.get("state") == "dispatched":
                time.sleep(0.3)
                wait_for(
                    lambda: run.snapshot("a", address, failure=True)[0],
                    lambda s: s.get("state") == "committed"
                    and not s["browser"]["view"].get("loading", False),
                    timeout=15.0,
                )
        elif verb == "reload":
            res, code = run.cli("a", verb, *args, failure=True)
            if code != 0 and res.get("code") == "stale_view":
                run.snapshot("a", address)
                res, code = run.cli("a", verb, *args)
            else:
                require(code == 0, f"skill command {raw_cmd!r} failed unexpectedly: {res}")
        else:
            res, code = run.cli("a", verb, *args)
        executed.append({"raw": raw_cmd, "verb": verb, "state": res.get("state"), "exit": code})

    return {"skillPath": str(skill_path), "executed": executed}


SCENARIOS = {
    1: ("Snapshot /form contract", scenario_1),
    2: ("Ref stability and no reuse", scenario_2),
    3: ("Form acts and Electron trusted events", scenario_3),
    4: ("Cross-site and nested iframes", scenario_4),
    5: ("Keyboard handling and defaults", scenario_5),
    6: ("Capture-only coordinate click on canvas", scenario_6),
    7: ("Smooth scroll and offscreen click", scenario_7),
    8: ("Navigation invalidation and pushState", scenario_8),
    9: ("Page history vs Surf Ace history", scenario_9),
    10: ("Covered, hidden, unfocused panes", scenario_10),
    11: ("Two-controller interleaving", scenario_11),
    12: ("Concurrent interaction and focus move", scenario_12),
    13: ("Drawing mode refusal", scenario_13),
    14: ("Electron JS dialog blocking", scenario_14),
    15: ("Apple auto-cancelled confirm dialog", scenario_15),
    16: ("Display restart and connection drop", scenario_16),
    17: ("Capability, content, and precondition errors", scenario_17),
    18: ("Electron renderer kill and recovery", scenario_18),
    19: ("Framing-protected top-level site", scenario_19),
    20: ("Packaged skill verbatim commands", scenario_20),
}


def parse_scenarios(spec: str):
    if spec.strip().lower() == "all":
        return sorted(SCENARIOS.keys())
    selected = []
    for part in spec.split(","):
        item = part.strip()
        if not item:
            continue
        if "-" in item:
            lo, hi = item.split("-", 1)
            selected.extend(range(int(lo), int(hi) + 1))
        else:
            selected.append(int(item))
    for num in selected:
        if num not in SCENARIOS:
            raise ValueError(f"unknown scenario number: {num} (valid: 1..20)")
    return list(dict.fromkeys(selected))


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=("electron", "ipad-simulator", "ipad-device"), required=True,
                        help="Target display platform for evidence and platform-specific assertions")
    parser.add_argument("--display-os", default=sys.platform,
                        help="Target display OS (e.g., darwin, linux) for platform-specific key chords in Scenario 5")
    parser.add_argument("--cli", type=Path, required=True, help="Path to shipped surf-ace CLI binary")
    parser.add_argument("--service", required=True, help="Fleet service WebSocket URL")
    parser.add_argument("--primary-site", required=True, help="Primary fixture HTTP origin")
    parser.add_argument("--cross-site", required=True, help="Cross-origin fixture HTTP origin")
    parser.add_argument("--pdf", type=Path, help="PDF file path for Scenario 17 (generated if omitted)")
    parser.add_argument("--evidence", type=Path, required=True, help="Directory for results.json, transcript, and PNGs")
    parser.add_argument("--state-root", type=Path, help="Optional base CLI state root")
    parser.add_argument("--scenarios", default="all", help="Comma-separated scenario numbers/ranges or 'all'")
    parser.add_argument("--address", help="Primary pane address (default: first online pane)")
    parser.add_argument("--secondary-address", help="Secondary pane address for Scenarios 12 and 14")
    parser.add_argument("--unsupported-address", help="Pane address on display without browser adapter (Scenario 17)")
    parser.add_argument("--skill-path", type=Path, help="Path to packaged SKILL.md for Scenario 20")
    parser.add_argument("--review-screens", action="store_true", help="Pause at interactive/manual checkpoints")
    parser.add_argument("--check-appliance-composition", action="store_true",
                        help="Require appliance capture composition geometry in Scenario 6")
    parser.add_argument("--on-drawing-mode-cmd", help="Optional hook command to toggle drawing mode (Scenario 13)")
    parser.add_argument("--on-dialog-dismiss-cmd", help="Optional hook command to dismiss Electron alert() (Scenario 14)")
    parser.add_argument("--on-display-restart-cmd", help="Optional hook command to restart display (Scenario 16)")
    parser.add_argument("--on-connection-drop-cmd", help="Optional hook command to drop service connection (Scenario 16)")
    parser.add_argument("--on-renderer-kill-cmd", help="Optional hook command to kill Electron renderer (Scenario 18)")
    parser.add_argument("--continue-on-error", action="store_true",
                        help="Continue running remaining scenarios after a failure")
    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    try:
        scenario_ids = parse_scenarios(args.scenarios)
    except ValueError as err:
        parser.error(str(err))

    run = BrowserRun(args)
    started_at = datetime.now(timezone.utc).isoformat()
    primary, secondary = run.resolve_addresses()
    results = []
    any_failed = False

    for num in scenario_ids:
        name, fn = SCENARIOS[num]
        run.current_scenario = num
        run.current_captures = []
        t0 = time.monotonic()
        status = "passed"
        details = None
        error = None
        try:
            details = fn(run, primary, secondary)
        except ScenarioSkipped as skip:
            status = "skipped"
            error = str(skip)
        except (ProofError, OSError, KeyError, ValueError) as err:
            status = "failed"
            error = str(err)
            any_failed = True
        duration_ms = int((time.monotonic() - t0) * 1000)
        entry = {
            "scenario": num,
            "name": name,
            "platform": run.platform,
            "status": status,
            "durationMs": duration_ms,
            "details": details,
            "error": error,
            "captures": list(run.current_captures),
        }
        results.append(entry)
        run.record({"type": "scenarioResult", **entry})
        if status == "failed" and not args.continue_on_error:
            break

    summary = {
        "total": len(results),
        "passed": sum(1 for r in results if r["status"] == "passed"),
        "failed": sum(1 for r in results if r["status"] == "failed"),
        "skipped": sum(1 for r in results if r["status"] == "skipped"),
    }
    report = {
        "platform": run.platform,
        "runId": run.run_id,
        "startedAt": started_at,
        "finishedAt": datetime.now(timezone.utc).isoformat(),
        "cli": str(run.binary),
        "service": run.url,
        "primarySite": run.primary_site,
        "crossSite": run.cross_site,
        "summary": summary,
        "scenarios": results,
    }
    results_path = run.directory / "results.json"
    results_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary))
    if any_failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
