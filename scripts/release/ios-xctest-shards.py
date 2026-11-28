"""Select release XCTest classes and verify their coverage against Xcode discovery."""
import json
import re
import sys
from collections import Counter
from pathlib import Path

# Keep the slower simulator-facing suites spread across the three shards.
SHARDS = {
    "1": (
        "SurfAceSurfaceTopologyPersistenceTests",
        "SurfAceToolbarThemeTests",
        "SurfAceViewportPreservationTests",
    ),
    "2": (
        "SurfAceHostZoomViewportTests",
        "SurfAceAnnotationOutboxTests",
        "SurfAceAuthorityConformanceVectorTests",
        "SurfAceBonjourPublisherTests",
        "SurfAceBrowserURLTargetApplyTests",
        "SurfAceCentralRegistrationTests",
        "SurfAceControllerReclamationAccountingTests",
        "SurfAceHTTPServerTests",
    ),
    "3": (
        "SurfAceLocklessAuthorityTests",
        "SurfAceLocklessConsumableOperationsTests",
        "SurfAceLocklessContentOperationsTests",
        "SurfAceLocklessRuntimeAdapterTests",
        "SurfAceLocklessTopologyOperationsTests",
        "SurfAceLocklessWebSocketIntegrationTests",
        "SurfAceMarkdownRenderingTests",
        "SurfAcePaneGeometrySnapshotTests",
        "SurfAceReceiptReleaseTests",
        "SurfAceRenderAndAnnotationDiagnosticsTests",
    ),
}

TARGET = "SurfAceTests"
FINISHED_TEST = re.compile(
    r"^Test Case '-\[SurfAceTests\.(\w+) (\w+)\]' (?:passed|skipped) \(",
    re.MULTILINE,
)


def verify(lane, artifact_prefix):
    shard_dirs = {shard: Path(f"{artifact_prefix}{lane}-{shard}") for shard in SHARDS}
    discovery = json.loads((shard_dirs["1"] / "discovered-tests.json").read_text())
    if discovery.get("errors"):
        raise ValueError(f"Xcode test discovery errors: {discovery['errors']}")

    targets = [target for plan in discovery["values"] for target in plan["children"]]
    if len(targets) != 1 or targets[0]["name"].removesuffix(".xctest") != TARGET:
        raise ValueError(f"Expected one discovered {TARGET} target")
    classes = targets[0]["children"]
    discovered = Counter(
        (suite["name"], test["name"].removesuffix("()"))
        for suite in classes
        for test in suite["children"]
    )
    if not discovered or any(count != 1 for count in discovered.values()):
        raise ValueError("Expected a nonempty inventory of unique XCTest methods")

    assignments = Counter(suite for suites in SHARDS.values() for suite in suites)
    discovered_classes = Counter({suite: 1 for suite, _ in discovered})
    if assignments != discovered_classes:
        raise ValueError(
            f"Unassigned classes: {list(discovered_classes - assignments)}; "
            f"duplicate or unknown classes: {list(assignments - discovered_classes)}"
        )

    for shard, suites in SHARDS.items():
        expected = Counter({test: 1 for test in discovered if test[0] in suites})
        log = (shard_dirs[shard] / "xcodebuild.log").read_text()
        observed = Counter(FINISHED_TEST.findall(log))
        if not expected or observed != expected:
            raise ValueError(
                f"{lane}/{shard}: missing {list((expected - observed).elements())}; "
                f"extra or duplicate {list((observed - expected).elements())}"
            )
        print(f"{lane}/{shard}: {len(expected)} discovered tests accounted for")
    print(f"{lane}: all {len(discovered)} discovered tests finished in exactly one shard")


if __name__ == "__main__":
    if sys.argv[1] == "select":
        for suite in SHARDS[sys.argv[2]]:
            print(f"-only-testing:{TARGET}/{suite}")
    elif sys.argv[1] == "verify":
        verify(sys.argv[2], sys.argv[3])
    else:
        sys.exit("Expected select or verify")
