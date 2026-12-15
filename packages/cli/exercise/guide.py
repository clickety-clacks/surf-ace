"""Run the public skill workflow against an assembled test fleet and CLI."""
import argparse
import json
import subprocess
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", required=True, type=Path)
    parser.add_argument("--state-root", required=True, type=Path)
    parser.add_argument("--website", required=True, help="Test origin with framing protections")
    parser.add_argument("--pdf", required=True, type=Path, help="Readable PDF test fixture")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    def call(*words):
        command = [str(args.cli.resolve()), "--state-root", str(args.state_root), *map(str, words)]
        result = subprocess.run(command, capture_output=True, text=True)
        reply = json.loads(result.stdout)
        print(json.dumps({"command": words[0], "output": reply}), flush=True)
        if result.returncode and reply.get("state") != "unknown":
            raise RuntimeError(reply)
        return reply

    def displayed(reply):
        request_id = reply["requestId"]
        while reply["state"] != "displayed":
            if reply["state"] not in {"pending", "committed", "loading", "loaded", "unknown"}:
                raise RuntimeError(reply)
            time.sleep(0.1)
            reply = call("status", request_id)
        assert reply["requestId"] == request_id
        return reply

    directory = call("list")
    addresses = [f"{window['windowLabel']}{pane['paneLabel']}"
                 for window in directory["windows"] if window["online"]
                 for pane in window["panes"]]
    if not addresses:
        raise RuntimeError("No online pane in the test fleet")
    address = addresses[0]

    def capture(shown, name):
        file = args.out / name
        frame = displayed(call("capture", address, "--out", file))
        assert frame["entryId"] == shown["entryId"]
        assert Path(frame["out"]).resolve() == file.resolve()
        assert file.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")

    website = displayed(call("show", address, args.website))
    capture(website, "website.png")
    authored = args.out / "authored.md"
    authored.write_text("# Surf Ace authored content\n")
    displayed(call("show", address, "--markdown", authored))
    pdf = displayed(call("show", address, "--pdf", args.pdf))
    capture(pdf, "pdf.png")
    history = call("history", address)
    assert {website["entryId"], pdf["entryId"]} <= {entry["entryId"] for entry in history["history"]}


if __name__ == "__main__":
    main()
