#!/usr/bin/env python3
"""Relay the local appliance protocol during a disposable capture proof."""
import argparse
import json
import socket
import socketserver
import threading
import time
from pathlib import Path


class CaptureRelay(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, listen, upstream, trace, detach_fault=None):
        self.upstream = upstream
        self.trace = trace
        self.detach_fault = detach_fault
        self.dropped_detach = False
        self.trace_lock = threading.Lock()
        super().__init__(listen, CaptureRequest)

    def record_capture(self, request, response):
        request = json.loads(request)
        if request["type"] != "capture_presentation_pane":
            return
        response = json.loads(response)
        with self.trace_lock:
            self.trace.write(json.dumps({
                "pane_id": request["pane_id"],
                "presentation": request["presentation"],
                "expected_entry": request.get("expected_entry"),
                "response": response,
            }) + "\n")
            self.trace.flush()

    def drop_detach_reply(self, request, response):
        if self.detach_fault is None:
            return False
        request = json.loads(request)
        if request.get("type") != "native_pane.detach":
            return False
        response = json.loads(response)
        with self.trace_lock:
            try:
                armed = json.loads((self.detach_fault / "arm.json").read_text())
            except FileNotFoundError:
                armed = {}
            binding = {"pane_id": request["pane_id"], "launch_token": request["launch_token"]}
            matches = binding == armed and response.get("ok") is True
            drop = matches and not self.dropped_detach
            held = matches and self.dropped_detach and not (self.detach_fault / "release-retry").exists()
            with (self.detach_fault / "detach.jsonl").open("a") as trace:
                trace.write(json.dumps({
                    "binding": binding,
                    "acknowledged": response.get("ok") is True,
                    "pending": response.get("pending") is True,
                    "error": response.get("error"),
                    "reply_dropped": drop,
                    "reply_held": held,
                }) + "\n")
            if drop:
                self.dropped_detach = True
        if held:
            while not (self.detach_fault / "release-retry").exists():
                time.sleep(0.05)
        return drop


class CaptureRequest(socketserver.StreamRequestHandler):
    def handle(self):
        request = self.rfile.readline()
        if not request:
            return
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
            try:
                upstream.connect(self.server.upstream)
            except (FileNotFoundError, ConnectionRefusedError):
                return
            upstream.sendall(request)
            with upstream.makefile("rb") as stream:
                response = stream.readline()
        if response:
            self.server.record_capture(request, response)
            if not self.server.drop_detach_reply(request, response):
                self.wfile.write(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("listen", type=Path)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("trace", type=Path)
    parser.add_argument("--detach-fault-dir", type=Path,
                        help="drop one acknowledged detach armed by exact pane_id and launch_token in arm.json")
    args = parser.parse_args()
    with args.trace.open("x") as trace, CaptureRelay(
        str(args.listen), str(args.upstream), trace, args.detach_fault_dir,
    ) as relay:
        relay.serve_forever()


if __name__ == "__main__":
    main()
