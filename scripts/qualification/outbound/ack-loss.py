#!/usr/bin/env python3
"""Reconcile a lost consumer ACK and prove that a replacement fences its old lease."""
import argparse
from pathlib import Path
import shutil

from analyze import events
from drive import Run, ProofError, common, cursor_key, first_frame, require, same_frame, subscription, wait_for


def ack(run, agent, consumer, item):
    epoch, sequence = cursor_key(item)
    return run.cli(agent, "annotations", "ack", "--consumer-id", consumer,
                   "--cursor", f"ann1:{epoch}:{sequence}", failure=True)


def exercise(run, args):
    reader = "reader"
    stale = "stale-reader"
    with subscription(run, reader, "watch", args.consumer) as (initial, read):
        first, next_frame = first_frame(read), first_frame(read)
        epoch, sequence = cursor_key(first)
        next_epoch, next_sequence = cursor_key(next_frame)
        require(epoch == next_epoch and int(sequence) < int(next_sequence) and initial["ackCursor"] is None,
                "ACK-loss exercise needs two unacknowledged frames in journal order")
        shutil.copytree(run.state / f"agent-{reader}", run.state / f"agent-{stale}")
        lost = ack(run, reader, args.consumer, first)
        require(lost.get("code") == "service_unavailable", f"ACK did not lose its reply: {lost}")
        matched = [event for _, event in events(args.service_trace, ("ackFault",))
                   if event["consumerId"] == args.consumer and event["leaseId"] == initial["leaseId"]]
        require(len(matched) == 1 and matched[0]["boundary"] == args.boundary
                and matched[0]["cursor"] == first["cursor"],
                "service trace did not establish the requested ACK fault")
        run.record({"type": "ackFaultObserved", "event": matched[0]})

        with subscription(run, reader, "resume", args.consumer, stream="reader-resume") as (resumed, reread):
            persisted = args.boundary == "after-consumer-ack"
            require(resumed["leaseId"] != initial["leaseId"], "resume reused the old lease")
            require(resumed["ackCursor"] == (first["cursor"] if persisted else None),
                    "durable ACK outcome differs from the observed fault boundary")
            replacement = wait_for(read, lambda item: item["type"] == "annotation.lease_replaced")
            require(replacement["leaseId"] == initial["leaseId"],
                    "old watch did not receive its lease replacement")
            rejected = ack(run, stale, args.consumer, first)
            require(rejected.get("code") == "annotation_consumer_lease_stale",
                    f"old ACK lease was not fenced: {rejected}")
            if not persisted:
                same_frame(first, first_frame(reread))
                accepted = ack(run, reader, args.consumer, first)
                require(accepted.get("ackCursor") == first["cursor"], "replacement lease could not ACK replay")
            same_frame(next_frame, first_frame(reread))
    print(f"Observed {args.boundary}: durable ACK {'present' if persisted else 'absent'}, old lease fenced.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common(parser)
    parser.add_argument("--service-trace", required=True, type=Path)
    parser.add_argument("--boundary", required=True, choices=("before-consumer-ack", "after-consumer-ack"))
    parser.add_argument("--consumer", required=True, help="unused test consumer ID also supplied to the launcher")
    args = parser.parse_args()
    try:
        exercise(Run(args), args)
    except (ProofError, OSError, KeyError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
