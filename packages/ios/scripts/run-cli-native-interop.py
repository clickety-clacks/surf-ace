#!/usr/bin/env python3
"""Verify real Rust CLI targeting, sibling isolation and history on a seven-pane iPad."""

from pathlib import Path
from runpy import run_path


if __name__ == "__main__":
    runner = Path(__file__).with_name("run-website-cli-proof.py")
    run_path(str(runner))["main"](interop=True)
