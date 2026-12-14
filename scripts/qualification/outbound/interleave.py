#!/usr/bin/env python3
"""Hold the next upload credit while a separate public CLI read completes."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import stat

from analyze import events
from drive import ProofError, Run, common, panes, require, wait_for


def upload_parts(rows, direction, session, transfer):
    uuid_hex = transfer.replace("-", "")
    parts = [(number, item) for number, item in rows if item["type"] == "transferTrace"
             and item["phase"] == "part" and item["direction"] == direction
             and item["sessionId"] == session and item["uuidHex"] == uuid_hex]
    require(len(parts) >= 2, f"expected two complete upload parts on {direction} session {session}")
    return parts[:2]


def verify(rows, gate, read):
    held_line, hold = gate
    session = hold["sessionId"]
    transfer = hold["transferId"]
    released_line = next(number for number, item in rows if item["type"] == "interleaveFault"
                         and item["phase"] == "released" and item["sessionId"] == session
                         and item["transferId"] == transfer)
    (first_line, first), (next_line, following) = upload_parts(rows, "received", session, transfer)
    require(first["offset"] == "0" and following["offset"] == hold["nextOffset"] == str(first["payloadBytes"]),
            "held credit did not separate the first two contiguous parts")
    dispatch_line, dispatch = next(
        (number, item) for number, item in rows if item["type"] == "controlTrace"
        and item["direction"] == "received" and item["operation"] == "invoke" and item.get("action") == "read"
        and item.get("requestId") == read["requestId"]
    )
    complete_line = next(
        number for number, item in rows if item["type"] == "controlTrace"
        and item["direction"] == "sent" and item["operation"] == "result"
        and item["sessionId"] == dispatch["sessionId"] and item["exchangeId"] == dispatch["exchangeId"]
        and item.get("requestId") == read["requestId"]
    )
    require(dispatch["sessionId"] != session and dispatch["fleetId"] == hold["fleetId"]
            and first_line < held_line < dispatch_line < complete_line < released_line < next_line,
            "read did not finish between the first part and the next upload credit")

    forwarded = next(item for _, item in rows if item["type"] == "controlTrace"
                     and item["operation"] == "invoke" and item["direction"] == "sent"
                     and item.get("transferId") and item.get("requestId") == hold["requestId"])
    display_session = forwarded["sessionId"]
    (first_sent, first_display), (next_sent, next_display) = upload_parts(
        rows, "sent", display_session, forwarded["transferId"],
    )
    read_dispatch, read_forward = next(
        (number, item) for number, item in rows if item["type"] == "controlTrace"
        and item["direction"] == "sent" and item["operation"] == "invoke"
        and item["sessionId"] == display_session and item.get("requestId") == read["requestId"]
    )
    read_received = next(
        number for number, item in rows if item["type"] == "controlTrace"
        and item["direction"] == "received" and item["operation"] == "result"
        and item["sessionId"] == display_session and item["exchangeId"] == read_forward["exchangeId"]
        and item.get("requestId") == read["requestId"]
    )
    require(first_display["offset"] == "0" and next_display["offset"] == hold["nextOffset"]
            and first_sent < read_dispatch < read_received < next_sent,
            "read did not interleave between complete parts on the display socket")
    return {"type": "interleavingVerified", "transferId": transfer, "sessionId": session,
            "readRequestId": read["requestId"], "firstPartLine": first_line, "creditHeldLine": held_line,
            "readReceivedLine": dispatch_line, "readResultLine": complete_line,
            "creditReleasedLine": released_line, "nextPartLine": next_line,
            "displaySessionId": display_session, "displayTransferId": forwarded["transferId"],
            "displayFirstPartLine": first_sent, "displayReadLine": read_dispatch,
            "displayReadResultLine": read_received, "displayNextPartLine": next_sent}


def exercise(run, args):
    require(stat.S_ISFIFO(args.release_pipe.stat().st_mode), "the release path must be the proof launcher's FIFO")
    require(args.pdf.stat().st_size > 65536, "the PDF must span at least two upload parts")
    targets = {pane["address"]: pane for pane in panes(run.list()).values()}
    require(args.upload_address in targets and args.control_address in targets
            and args.upload_address != args.control_address
            and targets[args.upload_address]["owner"] == targets[args.control_address]["owner"],
            "select two current panes on the same installation")
    before = run.cli("reader", "read", args.control_address)
    run.prompt(f"Foreground {args.upload_address} for the PDF upload")
    trace_types = ("interleaveFault", "transferTrace", "controlTrace")
    with ThreadPoolExecutor(max_workers=1) as pool:
        upload = pool.submit(run.cli, "upload", "show", args.upload_address, "--pdf", args.pdf.resolve(), failure=True)

        def held():
            for row in events(args.service_trace, ("interleaveFault",)):
                if row[1]["marker"] == args.pdf.name and row[1]["phase"] == "held":
                    return row
            if upload.done():
                raise ProofError(f"the upload ended before the credit was held: {upload.result()}")
            return None

        gate = wait_for(held, bool)
        try:
            read = run.result("reader", run.cli("reader", "read", args.control_address))
            require(read["entryId"] == before["entryId"] and read["content"] == before["content"],
                    "the held upload changed the unrelated pane")
        finally:
            args.release_pipe.write_text("continue\n")
        shown = run.ready_to_capture("upload", upload.result())
    report = verify(list(events(args.service_trace, trace_types)), gate, read)
    run.record({**report, "entryId": shown["entryId"]})
    print("The unrelated CLI read completed while the original upload waited for credit.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--pdf", type=Path, required=True)
    parser.add_argument("--upload-address", required=True)
    parser.add_argument("--control-address", required=True)
    parser.add_argument("--service-trace", type=Path, required=True)
    parser.add_argument("--release-pipe", type=Path, required=True)
    args = parser.parse_args()
    try:
        exercise(Run(args), args)
    except (ProofError, StopIteration, OSError, KeyError, ValueError) as error:
        parser.exit(1, f"{error or 'missing correlated wire evidence'}\n")


if __name__ == "__main__":
    main()
