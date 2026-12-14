#!/usr/bin/env python3
"""Relay the local appliance protocol during a disposable capture proof."""
import argparse
import json
import socket
import socketserver
import threading
from pathlib import Path


class CaptureRelay(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, listen, upstream, trace):
        self.upstream = upstream
        self.trace = trace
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
            self.wfile.write(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("listen", type=Path)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("trace", type=Path)
    args = parser.parse_args()
    with args.trace.open("x") as trace, CaptureRelay(str(args.listen), str(args.upstream), trace) as relay:
        relay.serve_forever()


if __name__ == "__main__":
    main()
