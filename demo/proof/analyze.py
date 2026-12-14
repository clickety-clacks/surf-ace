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

    def allocation(self, event):
        current = snapshot(event)
        for obj in current.values():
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

    def directory(self, event):
        current = snapshot(event)
        for obj in current.values():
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
        for number, event in events(path, ("allocationTrace", "directoryTrace")):
            try:
                fleet_id = event["fleetId"]
                require(fleet_id, "missing fleet ID")
                if self.fleet_id is None:
                    self.fleet_id = fleet_id
                require(self.fleet_id == fleet_id, "service trace mixes independent fleets")
                if event["type"] == "allocationTrace":
                    self.allocation(event)
                else:
                    self.directory(event)
                self.count[event["type"]] += 1
            except (ProofError, KeyError, TypeError) as error:
                raise ProofError(f"{path}:{number}: {error}") from error
        for event in ("allocationTrace", "directoryTrace"):
            require(self.count[event] > 0, f"{path}: missing {event} records")

    def badges(self, paths):
        visible = {}
        shown = set()
        withdrawn = set()
        owners = set()
        for path in paths:
            count = 0
            for number, event in events(path, ("badgeTrace",)):
                try:
                    owner = event["installationId"]
                    require(event.get("fleetId", self.fleet_id) == self.fleet_id,
                            "badge trace contains another fleet")
                    current = snapshot(event)
                    if not owner and not current:
                        continue
                    owners.add(owner)
                    for obj in current.values():
                        historical = self.ever.get(obj.identity)
                        require(obj.owner == owner and historical is not None
                                and historical.binding == obj.binding,
                                f"badge showed an unknown or reassigned binding: {obj}")
                        require(not obj.ref or not historical.ref or obj.ref == historical.ref,
                                f"badge relabeled a different creation: {obj}")
                        shown.add(obj.identity)
                    withdrawn.update(visible.get(owner, {}).keys() - current.keys())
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
        return owners, shown, withdrawn

    def report(self, owners, shown, withdrawn):
        return {
            "fleetId": self.fleet_id, "traceRows": dict(self.count),
            "permanentObjects": len(self.ever),
            "creationsWithRefs": len(self.creation),
            "badgeInstallations": sorted(owners),
            "allocationsWithoutBadgeEvidence": sorted(self.ever.keys() - shown),
            "labelReuses": [
                {"kind": old.kind, "label": old.label, "oldId": old.identity, "newId": new.identity,
                 "oldBadgeObserved": old.identity in shown,
                 "oldWithdrawalObserved": old.identity in withdrawn,
                 "newBadgeObserved": new.identity in shown}
                for old, new in self.reuses
            ],
            "physicalEvidence": "review continuous screen recordings and withdrawal/release order",
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service", type=Path, required=True, help="one ordered service JSONL")
    parser.add_argument("--badges", type=Path, nargs="+", required=True,
                        help="one ordered JSONL per display, including all restarts")
    args = parser.parse_args()
    try:
        fleet = Fleet()
        fleet.service(args.service)
        print(json.dumps(fleet.report(*fleet.badges(args.badges)), indent=2))
    except (ProofError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
