#!/usr/bin/env python3
"""Check allocation, publication, and badge snapshots for one isolated fleet."""
import argparse
from collections import Counter
from dataclasses import dataclass
import json
from pathlib import Path

from drive import ProofError, require


@dataclass(frozen=True)
class Assignment:
    kind: str
    owner: str
    identity: str
    label: str | int
    generation: int
    parent: str | None
    ref: str | None

    @property
    def name(self):
        return self.kind, self.label

    @property
    def binding(self):
        return self.kind, self.owner, self.label, self.generation, self.parent


def object_rows(event):
    for window in event["windows"]:
        owner = window.get("installationId", event.get("installationId"))
        yield Assignment("window", owner, window["windowId"], window["windowLabel"],
                         window["windowGeneration"], None, window.get("ref"))
        for pane in window["panes"]:
            yield Assignment("pane", owner, pane["paneId"], pane["paneLabel"],
                             pane["paneGeneration"], window["windowId"], pane.get("ref"))


def snapshot(event):
    by_id = {}
    names = set()
    for obj in object_rows(event):
        require(obj.identity and obj.owner, f"missing identity or owner: {obj}")
        require(obj.identity not in by_id, f"duplicate object ID {obj.identity}")
        require(obj.name not in names, f"duplicate label {obj.name}")
        require(type(obj.generation) is int and obj.generation > 0, f"invalid generation: {obj}")
        if obj.kind == "pane":
            require(type(obj.label) is int and obj.label > 0, f"invalid pane number: {obj}")
        else:
            require(isinstance(obj.label, str) and obj.label.isascii()
                    and obj.label.isalpha() and obj.label.islower(), f"invalid window label: {obj}")
        by_id[obj.identity] = obj
        names.add(obj.name)
    return by_id


def events(path, types):
    with path.open() as log:
        for number, line in enumerate(log, 1):
            try:
                event = json.loads(line)
            except ValueError:
                # Service launchers and platform loggers can write ordinary text.
                # A broken evidence row should not disappear as noise.
                if any(tag in line for tag in types):
                    raise ProofError(f"{path}:{number}: malformed JSON trace row") from None
                continue
            if isinstance(event, dict) and event.get("type") in types:
                yield number, event


@dataclass(frozen=True)
class WireKey:
    fleet: str
    owner: str
    session: str
    kind: str
    exchange: str
    revision: int


class WireTrace:
    def __init__(self):
        self.entries = {}

    def add(self, event, number, fleet, directions):
        message = event["message"]
        direction = event["direction"]
        kind = message["type"]
        if kind not in directions:
            return
        require(event["fleetId"] == fleet and direction == directions[kind],
                "wire evidence has the wrong fleet or direction")
        key = WireKey(fleet, event["installationId"], event["sessionId"], kind,
                      message["id"], message["revision"])
        require(all(isinstance(value, str) and value for value in (key.owner, key.session, key.exchange))
                and type(key.revision) is int and key.revision > 0 and key not in self.entries,
                f"missing or duplicate wire exchange: {key}")
        self.entries[key] = (number, message)

    def linked(self, peer, owner, kind):
        for key, (number, message) in self.entries.items():
            if (key.owner, key.kind) != (owner, kind) or key not in peer.entries:
                continue
            other_number, other_message = peer.entries[key]
            if kind == "announce":
                same = message["releases"] == other_message["releases"]
            else:
                same = "windows" not in message or message["windows"] == other_message["windows"]
            require(same, f"conflicting wire evidence for {key}")
            yield number, other_number, other_message, key.session


class Fleet:
    def __init__(self):
        self.fleet_id = None
        self.reserved = {}
        self.ever = {}
        self.creation = {}
        self.generations = {}
        self.directory_revision = 0
        self.directory_signature = None
        self.count = Counter()
        self.reuses = []
        self.previous_badge = {}
        self.wire = WireTrace()
        self.retired_at = {}
        self.allocated_at = {}
        self.published_at = {}

    def allocation(self, event, number):
        current = snapshot(event)
        for retired in self.reserved.keys() - current.keys():
            self.retired_at[retired] = number
        for obj in current.values():
            self.allocated_at.setdefault(obj.identity, number)
            prior = self.ever.get(obj.identity)
            if prior:
                require(obj.identity in self.reserved, f"retired ID assigned again: {obj.identity}")
                require(prior.binding == obj.binding, f"surviving ID changed ownership: {obj}")
                require(not (prior.ref and obj.ref) or prior.ref == obj.ref,
                        f"ID reassigned to a different creation: {obj}")
            if obj.ref:
                creation = (obj.owner, obj.ref)
                require(self.creation.setdefault(creation, obj.identity) == obj.identity,
                        f"creation ref was assigned a second ID: {obj}")
            generation = (obj.name, obj.generation)
            require(self.generations.setdefault(generation, obj.identity) == obj.identity,
                    f"reused label kept the old generation: {obj}")
            previous = self.previous_badge.get(obj.name)
            if previous and previous.identity != obj.identity:
                self.reuses.append((previous, obj))
            self.previous_badge[obj.name] = obj
            if prior is None or obj.ref:
                self.ever[obj.identity] = obj
        self.reserved = current

    def directory(self, event, number):
        current = snapshot(event)
        for obj in current.values():
            self.published_at.setdefault(obj.identity, number)
            allocation = self.reserved.get(obj.identity)
            require(allocation is not None and allocation.binding == obj.binding,
                    f"directory showed an unallocated or retired binding: {obj}")
        revision = event["revision"]
        require(type(revision) is int and revision > 0
                and revision >= self.directory_revision, "directory revision moved backwards")
        signature = (current, {window["windowId"]: window["online"] for window in event["windows"]})
        require(revision != self.directory_revision or signature == self.directory_signature,
                f"directory changed within revision {revision}")
        self.directory_revision = revision
        self.directory_signature = signature

    def service(self, path):
        for number, event in events(path, ("allocationTrace", "directoryTrace", "wireTrace")):
            try:
                fleet_id = event["fleetId"]
                require(fleet_id, "missing fleet ID")
                if self.fleet_id is None:
                    self.fleet_id = fleet_id
                require(self.fleet_id == fleet_id, "service trace mixes independent fleets")
                if event["type"] == "allocationTrace":
                    self.allocation(event, number)
                elif event["type"] == "directoryTrace":
                    self.directory(event, number)
                else:
                    self.wire.add(event, number, fleet_id, {"announce": "received", "assign": "sent"})
                self.count[event["type"]] += 1
            except (ProofError, KeyError, TypeError) as error:
                raise ProofError(f"{path}:{number}: {error}") from error
        for event in ("allocationTrace", "directoryTrace"):
            require(self.count[event] > 0, f"{path}: missing {event} records")

    def badges(self, paths):
        visible = {}
        shown = {}
        withdrawn = {}
        local_wire = WireTrace()
        owners = {}
        for path in paths:
            count = 0
            for number, event in events(path, ("badgeTrace", "wireTrace")):
                try:
                    owner = event["installationId"]
                    if event["type"] == "wireTrace":
                        require(owners.setdefault(owner, path) == path,
                                f"installation {owner} must have one ordered log")
                        local_wire.add(event, number, self.fleet_id,
                                       {"announce": "sent", "assign": "received"})
                        continue
                    current = snapshot(event)
                    if not owner and not current:
                        continue
                    require(event.get("fleetId", self.fleet_id) == self.fleet_id,
                            "badge trace contains another fleet")
                    require(owners.setdefault(owner, path) == path,
                            f"installation {owner} must have one ordered log")
                    session = event.get("sessionId")
                    if current or visible.get(owner):
                        require(isinstance(session, str) and session, "badge trace lacks the presenting session")
                    for obj in current.values():
                        historical = self.ever.get(obj.identity)
                        require(obj.owner == owner and historical is not None
                                and historical.binding == obj.binding,
                                f"badge showed an unknown or reassigned binding: {obj}")
                        require(not obj.ref or not historical.ref or obj.ref == historical.ref,
                                f"badge relabeled a different creation: {obj}")
                        shown.setdefault(obj.identity, []).append((number, event["revision"], session))
                    for identity in visible.get(owner, {}).keys() - current.keys():
                        withdrawn.setdefault(identity, []).append((number, event["revision"], session))
                    visible[owner] = current
                    count += 1
                except (ProofError, KeyError, TypeError) as error:
                    raise ProofError(f"{path}:{number}: {error}") from error
            require(count > 0, f"{path}: missing badgeTrace records")
            self.count["badgeTrace"] += count
        final_names = {}
        for current in visible.values():
            for obj in current.values():
                require(final_names.setdefault(obj.name, obj.identity) == obj.identity,
                        f"final badge snapshots show different owners for {obj.name}")
        reuse_evidence = [
            self.reuse_order(old, new, local_wire, shown, withdrawn)
            for old, new in self.reuses
        ]
        return owners, shown, reuse_evidence

    def reuse_order(self, old, new, local_wire, shown, withdrawn):
        label = f"{old.kind} label {old.label}"
        old_paints = shown.get(old.identity, [])
        new_paints = shown.get(new.identity, [])
        require(old_paints and new_paints, f"{label}: missing old or replacement badge observation")
        retired = self.retired_at[old.identity]
        allocated = self.allocated_at[new.identity]
        require(retired <= allocated and self.published_at.get(new.identity, 0) >= allocated,
                f"{label}: missing retirement, replacement allocation or publication")
        # A window release can retire its child panes in the same transaction.
        release_refs = {old.ref}
        if old.parent:
            release_refs.add(self.ever[old.parent].ref)
        release_refs.discard(None)
        withdrawal = None
        for dispatch, receive, message, session in local_wire.linked(self.wire, old.owner, "announce"):
            if receive >= retired or not release_refs.intersection(
                    release["ref"] for release in message["releases"]):
                continue
            for row, revision, badge_session in withdrawn.get(old.identity, []):
                if old_paints[-1][0] < row < dispatch and revision <= message["revision"]:
                    withdrawal = (row, dispatch, receive, message["id"], session, badge_session)
                    break
            if withdrawal:
                break
        require(withdrawal is not None, f"{label}: no causal withdrawal before retirement of {old.identity}")

        replacement = None
        first_paint, paint_revision, paint_session = new_paints[0]
        for receive, dispatch, message, session in local_wire.linked(self.wire, new.owner, "assign"):
            if dispatch <= allocated or receive >= first_paint or message["revision"] > paint_revision:
                continue
            returned = snapshot({**message, "installationId": new.owner}).get(new.identity)
            if returned and returned.binding == new.binding and returned.ref == new.ref:
                replacement = (dispatch, receive, message["id"], session)
                break
        require(replacement is not None,
                f"{label}: no causal assignment before first replacement badge {new.identity}")
        withdrawal_row, release_sent, release_received, release_exchange, release_session, withdrawal_session = withdrawal
        assignment_sent, assignment_received, assignment_exchange, assignment_session = replacement
        return {
            "kind": old.kind, "label": old.label, "oldId": old.identity, "newId": new.identity,
            "oldInstallation": old.owner, "newInstallation": new.owner,
            "oldDisplayWithdrawalLine": withdrawal_row, "oldDisplayReleaseLine": release_sent,
            "serviceReleaseLine": release_received, "serviceRetirementLine": retired,
            "serviceAllocationLine": allocated, "servicePublicationLine": self.published_at[new.identity],
            "serviceAssignmentLine": assignment_sent, "newDisplayAssignmentLine": assignment_received,
            "newDisplayFirstBadgeLine": first_paint, "releaseExchangeId": release_exchange,
            "assignmentExchangeId": assignment_exchange, "releaseSessionId": release_session,
            "assignmentSessionId": assignment_session, "withdrawalSessionId": withdrawal_session,
            "replacementPaintSessionId": paint_session,
        }

    def report(self, owners, shown, reuses):
        return {
            "fleetId": self.fleet_id, "traceRows": dict(self.count),
            "permanentObjects": len(self.ever),
            "creationsWithRefs": len(self.creation),
            "badgeInstallations": sorted(owners),
            "allocationsWithoutBadgeEvidence": sorted(self.ever.keys() - shown.keys()),
            "labelReuses": reuses,
            "screenEvidence": "verify each reported transition against continuous screen recordings",
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service", type=Path, required=True, help="one ordered service JSONL")
    parser.add_argument("--badges", type=Path, nargs="+", required=True,
                        help="one ordered JSONL per display, including all restarts")
    parser.add_argument("--require-reuse", action="store_true", help="fail if no label was reused")
    args = parser.parse_args()
    try:
        fleet = Fleet()
        fleet.service(args.service)
        require(not args.require_reuse or fleet.reuses, "no label reuse in the service trace")
        print(json.dumps(fleet.report(*fleet.badges(args.badges)), indent=2))
    except (ProofError, OSError, KeyError, TypeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
