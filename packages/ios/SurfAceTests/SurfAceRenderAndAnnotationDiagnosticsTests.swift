import Foundation
import Network
import PencilKit
import SwiftUI
import UIKit
import XCTest
import WebKit
@testable import SurfAce

private func annotationDrawingData(strokeCount: Int) -> Data {
    let strokes = (0..<strokeCount).map { index in
        let point = PKStrokePoint(
            location: CGPoint(x: index + 1, y: index + 2),
            timeOffset: TimeInterval(index),
            size: CGSize(width: 4, height: 4),
            opacity: 1,
            force: 1,
            azimuth: 0,
            altitude: .pi / 2
        )
        return PKStroke(
            ink: PKInk(.pen, color: .black),
            path: PKStrokePath(controlPoints: [point], creationDate: Date(timeIntervalSince1970: 1))
        )
    }
    return PKDrawing(strokes: strokes).dataRepresentation()
}

@MainActor
extension SurfAceRenderAndAnnotationDiagnosticsTests {
    func testACPROV01ExactFriendlyChatAndProductComposite() {
        let provenance = SurfAceCompositeProvenance(
            friendlyChatName: "OpenClaw",
            controllerProductName: "Clawline",
            locale: Locale(identifier: "en")
        )
        XCTAssertEqual(provenance.plainLabel, "OpenClaw — Clawline")
        XCTAssertEqual(provenance.visualLabel, "\u{2068}OpenClaw\u{2069} — \u{2068}Clawline\u{2069}")
    }

    func testACPROV02CompositeIsCapturedByVisibleEntryAcrossNavigation() {
        let pane = SurfAcePaneModel(paneId: 1)
        var first = SurfAcePaneEntry.empty(revision: 1)
        first.provenanceDisplayName = "Alpha"
        first.provenanceControllerProductName = "OpenClaw"
        var second = SurfAcePaneEntry.empty(revision: 2)
        second.provenanceDisplayName = "Beta"
        second.provenanceControllerProductName = "Clawline"
        pane.currentEntry = second
        pane.backStack = [first]

        let previous = pane.backStack.removeLast()
        pane.forwardStack.append(pane.currentEntry)
        pane.currentEntry = previous
        XCTAssertEqual(pane.currentCompositeProvenance().plainLabel, "Alpha — OpenClaw")

        let next = pane.forwardStack.removeLast()
        pane.backStack.append(pane.currentEntry)
        pane.currentEntry = next
        XCTAssertEqual(pane.currentCompositeProvenance().plainLabel, "Beta — Clawline")
    }

    func testACPROV03LocalizedFallbacksTrimButDoNotTranslateSuppliedLabels() {
        let english = SurfAceCompositeProvenance(
            friendlyChatName: " \t ", controllerProductName: nil,
            locale: Locale(identifier: "en")
        )
        XCTAssertEqual(english.plainLabel, "Unknown chat — Unknown provider")
        let spanish = SurfAceCompositeProvenance(
            friendlyChatName: "  OpenClaw عربي  ", controllerProductName: "  Clawline  ",
            locale: Locale(identifier: "es")
        )
        XCTAssertEqual(spanish.plainLabel, "OpenClaw عربي — Clawline")
        let spanishFallback = SurfAceCompositeProvenance(
            friendlyChatName: nil, controllerProductName: "", locale: Locale(identifier: "es")
        )
        XCTAssertEqual(spanishFallback.plainLabel, "Chat desconocido — Proveedor desconocido")
    }

    func testACPROV04WidthClassesAndBidirectionalIsolationAreDeterministic() {
        let provenance = SurfAceCompositeProvenance(
            friendlyChatName: "English العربية", controllerProductName: "מוצר Product"
        )
        for scale in [CGFloat(1), 1.35, 2.0, 3.0] {
            let collapsed = 12 * scale
            let composite = 48 * scale
            XCTAssertEqual(provenance.widthClass(
                availableWidth: composite, compositeMinimumWidth: composite,
                collapsedMinimumWidth: collapsed
            ), .composite)
            XCTAssertEqual(provenance.widthClass(
                availableWidth: composite.nextDown, compositeMinimumWidth: composite,
                collapsedMinimumWidth: collapsed
            ), .collapsed)
            XCTAssertEqual(provenance.widthClass(
                availableWidth: collapsed.nextDown, compositeMinimumWidth: composite,
                collapsedMinimumWidth: collapsed
            ), .hidden)
        }
        XCTAssertTrue(provenance.visualLabel.hasPrefix("\u{2068}"))
        XCTAssertEqual(provenance.visualLabel.filter { $0 == "\u{2068}" }.count, 2)
        XCTAssertEqual(provenance.visualLabel.filter { $0 == "\u{2069}" }.count, 2)
    }

    func testACPROV05CompositeChangesDoNotChangeAuthorityIdentityOrCursorKeys() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        state.controllers["controller-a"] = .init(
            controllerInstanceId: "controller-a", controllerProductName: "Same",
            disconnectedAt: nil, dormantSequence: nil, pendingOperationReceipts: [:],
            projectionCapacityBytes: 8_388_608, status: .live
        )
        state.controllers["controller-b"] = .init(
            controllerInstanceId: "controller-b", controllerProductName: "Same",
            disconnectedAt: nil, dormantSequence: nil, pendingOperationReceipts: [:],
            projectionCapacityBytes: 8_388_608, status: .live
        )
        let keys = state.controllers.keys.sorted()
        state.controllers["controller-a"]?.controllerProductName = "Changed"
        XCTAssertEqual(state.controllers.keys.sorted(), keys)
        XCTAssertEqual(Set(state.controllers.values.map(\.controllerInstanceId)), Set(keys))
    }

    func testACPROV06FullAccessibleAnnouncementNeverCollapses() {
        let provenance = SurfAceCompositeProvenance(
            friendlyChatName: "OpenClaw", controllerProductName: "Clawline"
        )
        XCTAssertEqual(provenance.accessibilityLabel, "Pushed by OpenClaw, using Clawline")
        XCTAssertEqual(provenance.widthClass(
            availableWidth: 0, compositeMinimumWidth: 40, collapsedMinimumWidth: 10
        ), .hidden)
        XCTAssertEqual(provenance.accessibilityLabel, "Pushed by OpenClaw, using Clawline")
    }

    func testTypedProjectionPreservesContentHistoryAnnotationsAndTargetWithoutWireRoundTrip() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        let opened = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: 0)
        let id = opened.surface.surfaceId
        let payloads: [(String, SurfAceLocklessJSON)] = [
            ("html", .object(["html": .string("<main>source</main>"), "baseUrl": .string("https://example.test/")])),
            ("image", .object(["data": .string("aW1hZ2U="), "mediaType": .string("image/png"), "alt": .string("Image")])),
            ("pdf", .object(["data": .string("cGRm")])),
            ("terminal", .object(["lines": .array([.string("line")]), "scrollback": .integer(20)])),
            ("markdown", .object(["markdown": .string("# source")])),
            ("video", .object(["url": .string("https://example.test/video")])),
            ("canvas", .object(["color": .string("blue"), "grid": .bool(true)])),
        ]
        for (kind, payload) in payloads {
            var surface = try XCTUnwrap(state.liveSurfaces[id])
            var pane = try XCTUnwrap(surface.panes["1"])
            pane.history.visible.contentType = kind
            pane.history.visible.content = payload
            pane.history.visible.provenance = .init(friendlyChatName: "User chat", controllerProductName: "Provider")
            pane.history.visible.annotations = .object([
                "drawingData": .string(Data([1, 2, 3]).base64EncodedString()),
                "strokesById": .object(["stroke": .object([
                    "strokeId": .string("stroke"), "tool": .string("pen"),
                    "points": .array([.object(["x": .double(1.5), "y": .integer(2),
                        "pressure": .double(0.7), "timestamp": .integer(42)])])])])
            ])
            pane.target = .object(["targetId": .string("target"), "targetKind": .string("browser"),
                "paneLineageId": .string(pane.paneLineageId), "targetEpoch": .integer(2),
                "restorePolicy": .string("source"), "currentState": .string("ready"),
                "targetHeader": .object(["title": .string("retained")]),
                "targetPayload": .object(["url": .string("https://example.test/")]),
                "lastApplyEvidence": .object(["accepted": .bool(true)])])
            pane.history.back = [pane.history.visible]
            pane.history.forward = [pane.history.visible]
            surface.panes["1"] = pane; state.liveSurfaces[id] = surface
            let actual = try SurfAceLocklessUIProjection.topologies(from: state)
            let expected = try LegacySurfAceLocklessUIProjection.topologies(from: state)
            let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
            XCTAssertEqual(try encoder.encode(actual), try encoder.encode(expected), kind)
        }
    }

    func testTypedProjectionRejectsMalformedOptionalContentInsteadOfSilentlyDroppingIt() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        let opened = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: 0)
        let id = opened.surface.surfaceId
        let malformed: [SurfAceLocklessJSON] = [
            .object(["payload": .null, "title": .integer(7)]),
            .object(["payload": .null, "interactive": .string("yes")]),
            .object(["payload": .object(["kind": .string("html"), "html": .string("source"), "baseURL": .bool(true)])]),
        ]
        for content in malformed {
            var surface = try XCTUnwrap(state.liveSurfaces[id])
            var pane = try XCTUnwrap(surface.panes["1"])
            pane.history.visible.content = content
            surface.panes["1"] = pane; state.liveSurfaces[id] = surface
            XCTAssertThrowsError(try LegacySurfAceLocklessUIProjection.topologies(from: state))
            XCTAssertThrowsError(try SurfAceLocklessUIProjection.topologies(from: state))
        }
    }

    func testScopedProjectionKeepsSameRevisionAnnotationsAndHistoryFresh() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        let first = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: 0)
        let second = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: state.surfaceSetRevision)
        let id = first.surface.surfaceId
        var surface = try XCTUnwrap(state.liveSurfaces[id])
        var pane = try XCTUnwrap(surface.panes["1"])
        pane.history.visible.contentId = "current"; pane.history.visible.contentType = "html"
        pane.history.visible.content = .object(["html": .string("<main>current</main>")])
        var previous = pane.history.visible; previous.contentId = "previous"
        var future = pane.history.visible; future.contentId = "future"
        pane.history.back = [previous]; pane.history.forward = [future]
        surface.panes["1"] = pane; state.liveSurfaces[id] = surface
        var cache = SurfAceLocklessUIProjectionCache()
        let initial = try cache.topologies(from: state, surfaceIds: [id])
        XCTAssertEqual(Set(initial.keys), [id])
        XCTAssertNil(initial[second.surface.surfaceId])
        state.generation += 1 // An unrelated authority commit does not change display material.
        let unchanged = try cache.topologies(from: state, surfaceIds: [id])
        XCTAssertEqual(unchanged[id]?.panes.first?.currentEntry?.contentId, "current")
        XCTAssertEqual(unchanged[id]?.panes.first?.backStack?.first?.contentId, "previous")
        pane.name = "Renamed"; pane.annotationMode = true
        pane.target = .object(["targetId": .string("target"), "targetKind": .string("browser_url"),
            "paneLineageId": .string(pane.paneLineageId), "targetEpoch": .integer(1),
            "restorePolicy": .string("source"), "currentState": .string("current")])
        surface.panes["1"] = pane; state.liveSurfaces[id] = surface
        let metadataOnly = try cache.topologies(from: state, surfaceIds: [id])
        XCTAssertEqual(metadataOnly[id]?.panes.first?.name, "Renamed")
        XCTAssertEqual(metadataOnly[id]?.panes.first?.annotationMode, true)
        XCTAssertEqual(metadataOnly[id]?.panes.first?.currentTarget?.targetEpoch, 1)
        XCTAssertEqual(metadataOnly[id]?.panes.first?.backStack?.first?.contentId, "previous")
        // Annotations and history metadata can change without a new visible revision.
        pane.history.visible.annotations = .object(["drawingData": .string(""), "strokesById": .object([
            "ink": .object(["strokeId": .string("ink"), "tool": .string("pen"), "points": .array([
                .object(["x": .double(4), "y": .double(5), "timestamp": .integer(6)])])])])])
        if case .object(var target) = pane.target {
            target["targetEpoch"] = .integer(2); pane.target = .object(target)
        }
        pane.history.back[0].provenance.friendlyChatName = "Updated earlier chat"
        pane.history.forward[0].content = .object(["html": .string("<main>updated future</main>")])
        pane.annotationMode = true
        surface.panes["1"] = pane; state.liveSurfaces[id] = surface
        let changed = try cache.topologies(from: state, surfaceIds: [id])
        let projected = try XCTUnwrap(changed[id]?.panes.first)
        XCTAssertEqual(projected.currentEntry?.revision, initial[id]?.panes.first?.currentEntry?.revision)
        XCTAssertEqual(projected.currentEntry?.strokesById["ink"]?.points.first?.x, 4)
        XCTAssertEqual(projected.backStack?.first?.provenanceDisplayName, "Updated earlier chat")
        XCTAssertEqual(projected.forwardStack?.first?.payload, .html(html: "<main>updated future</main>", baseURL: nil))
        XCTAssertEqual(projected.annotationMode, true)
        XCTAssertEqual(projected.currentTarget?.targetEpoch, 2)
        let expected = try SurfAceLocklessUIProjection.topologies(from: state)
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        XCTAssertEqual(try encoder.encode(changed[id]), try encoder.encode(expected[id]))
    }

    func testScopedProjectionCannotConfuseSamePaneNumberAcrossWindowsOrRemount() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        let a = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: 0)
        let b = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(state: &state, expectedSurfaceSetRevision: state.surfaceSetRevision)
        var cache = SurfAceLocklessUIProjectionCache()
        let first = try cache.topologies(from: state, surfaceIds: [a.surface.surfaceId])
        let other = try cache.topologies(from: state, surfaceIds: [b.surface.surfaceId])
        XCTAssertEqual(first[a.surface.surfaceId]?.panes.first?.paneId, other[b.surface.surfaceId]?.panes.first?.paneId)
        XCTAssertNotEqual(first[a.surface.surfaceId]?.panes.first?.paneLineageId, other[b.surface.surfaceId]?.panes.first?.paneLineageId)
        XCTAssertTrue(try cache.topologies(from: state, surfaceIds: []).isEmpty)
        var changed = try XCTUnwrap(state.liveSurfaces[a.surface.surfaceId])
        changed.panes["1"]?.name = "Updated while unmounted"
        state.liveSurfaces[a.surface.surfaceId] = changed
        let remounted = try cache.topologies(from: state, surfaceIds: [a.surface.surfaceId])
        XCTAssertEqual(remounted[a.surface.surfaceId]?.panes.first?.name, "Updated while unmounted")
        XCTAssertEqual(remounted[a.surface.surfaceId]?.panes.first?.paneLineageId, first[a.surface.surfaceId]?.panes.first?.paneLineageId)
        XCTAssertNil(remounted[b.surface.surfaceId])
    }

    func testACPROV07LocklessProjectionKeepsChatAndProviderAcrossHistoryAndPersistence() throws {
        var state = try SurfAceLocklessAuthorityState.empty()
        let opened = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(
            state: &state,
            expectedSurfaceSetRevision: 0
        )
        let surfaceId = opened.surface.surfaceId
        for (contentId, controllerProductName) in [
            ("A1", "Controller A"),
            ("B1", "Controller B"),
            ("A2", "Controller A"),
        ] {
            _ = try SurfAceLocklessContentOperations.set(
                state: &state,
                intent: .init(
                    content: .object(["markdown": .string(contentId)]),
                    contentId: contentId,
                    contentType: "markdown",
                    controllerProductName: controllerProductName,
                    friendlyChatName: contentId,
                    paneId: 1,
                    surfaceId: surfaceId
                )
            )
        }

        let topology = try XCTUnwrap(
            try SurfAceLocklessUIProjection.topologies(from: state)[surfaceId]
        )
        let surface = SurfAceSurfaceModel(
            sceneKey: "projection-provenance",
            surfaceId: surfaceId,
            windowLabel: topology.windowLabel,
            name: topology.name
        )
        topology.apply(to: surface)
        let pane = try XCTUnwrap(surface.panes.first)

        XCTAssertEqual(pane.currentCompositeProvenance().friendlyChatName, "A2")
        XCTAssertEqual(pane.currentCompositeProvenance().controllerProductName, "Controller A")

        pane.forwardStack.append(pane.currentEntry)
        pane.currentEntry = pane.backStack.removeLast()
        XCTAssertEqual(pane.currentCompositeProvenance().friendlyChatName, "B1")
        XCTAssertEqual(pane.currentCompositeProvenance().controllerProductName, "Controller B")

        pane.forwardStack.append(pane.currentEntry)
        pane.currentEntry = pane.backStack.removeLast()
        XCTAssertEqual(pane.currentCompositeProvenance().friendlyChatName, "A1")
        XCTAssertEqual(pane.currentCompositeProvenance().controllerProductName, "Controller A")

        pane.backStack.append(pane.currentEntry)
        pane.currentEntry = pane.forwardStack.removeLast()
        XCTAssertEqual(pane.currentCompositeProvenance().friendlyChatName, "B1")
        XCTAssertEqual(pane.currentCompositeProvenance().controllerProductName, "Controller B")

        let persisted = try JSONDecoder().decode(
            SurfAcePersistedSurfaceTopology.self,
            from: JSONEncoder().encode(topology)
        )
        let restoredSurface = SurfAceSurfaceModel(
            sceneKey: "projection-provenance-restored",
            surfaceId: surfaceId,
            windowLabel: persisted.windowLabel,
            name: persisted.name
        )
        persisted.apply(to: restoredSurface)
        let restoredPane = try XCTUnwrap(restoredSurface.panes.first)
        XCTAssertEqual(restoredPane.currentCompositeProvenance().friendlyChatName, "A2")
        XCTAssertEqual(restoredPane.currentCompositeProvenance().controllerProductName, "Controller A")
    }
}

private func annotationStrokesById(_ strokeIds: [String]) -> [String: SurfAceStroke] {
    Dictionary(uniqueKeysWithValues: strokeIds.enumerated().map { index, strokeId in
        (
            strokeId,
            SurfAceStroke(
                strokeId: strokeId,
                points: [SurfAceStrokePoint(x: Double(index), y: Double(index), pressure: 1, timestamp: Int64(index))],
                tool: "pencil"
            )
        )
    })
}

@MainActor
final class SurfAceRenderAndAnnotationDiagnosticsTests: XCTestCase {

    func testCentralStatusBindsIdentityChromeWithoutChangingLabelsOrProvenance() throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "central-status-existing")
        let pane = try XCTUnwrap(surface.panes.first)
        surface.windowLabel = "a"
        pane.paneLabel = 1
        let provenance = pane.currentCompositeProvenance().plainLabel
        runtime.updateCentralRegistrationStatus(.connecting)
        XCTAssertEqual(surface.connectionBarState, .connecting)
        XCTAssertTrue(surfAcePaneChromeShowsIdentityLabels(connectionState: surface.connectionBarState))
        runtime.updateCentralRegistrationStatus(.connected)
        XCTAssertEqual(surface.connectionBarState, .connected)
        XCTAssertEqual(surfAcePaneChromeIdentityParts(surface: surface, pane: pane).windowLabel, "a")
        XCTAssertTrue(surfAcePaneChromeShowsIdentityLabels(connectionState: surface.connectionBarState))
        let later = runtime.registerSurface(sceneKey: "central-status-new")
        XCTAssertEqual(later.connectionBarState, .connected)
        runtime.updateCentralRegistrationStatus(.disconnected)
        XCTAssertEqual(surface.connectionBarState, .disconnected)
        XCTAssertEqual(later.connectionBarState, .disconnected)
        XCTAssertTrue(surfAcePaneChromeShowsIdentityLabels(connectionState: surface.connectionBarState))
        XCTAssertEqual(surface.windowLabel, "a")
        XCTAssertEqual(pane.paneLabel, 1)
        XCTAssertEqual(pane.currentCompositeProvenance().plainLabel, provenance)
    }


    func testLocalHistoryCallerRendersOncePerChangedSelectionAndNeverForNoop() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults(), locklessStateURL: try locklessStateURL())
        await runtime.restoreLocklessAuthority(reason: "caller-regression")
        let registered = await runtime.registerSurfaceForScene(sceneKey: "caller-regression")
        let surface = try XCTUnwrap(registered)
        let pane = try XCTUnwrap(surface.panes.first)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let surfaceId = surface.surfaceId
        let paneId = pane.paneId
        for contentId in ["purple", "green"] {
            _ = try await adapter.commitLocalMutation(operation: "test.seed") { state, _ in
                _ = try SurfAceLocklessContentOperations.set(state: &state, intent: .init(
                    content: .object(["html": .string("<p>\(contentId)</p>")]),
                    contentId: contentId, contentType: "html", controllerProductName: "test",
                    friendlyChatName: "test", paneId: Int64(paneId), surfaceId: surfaceId))
                return .object([:])
            }
        }
        _ = try await adapter.commitLocalMutation(operation: "test.trim-initial-empty") { state, _ in
            state.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.back.removeFirst()
            return .object([:])
        }
        let bridge = RecordingPaneBridge()
        pane.bridge = bridge
        await runtime.commitLocalHistoryNavigation(adapter: adapter, surfaceId: surfaceId, paneId: paneId, direction: .back)
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["purple"])
        XCTAssertNil(runtime.endpointError)
        let afterBack = bridge.renderCallEntries.count
        await runtime.commitLocalHistoryNavigation(adapter: adapter, surfaceId: surfaceId, paneId: paneId, direction: .back)
        XCTAssertEqual(bridge.renderCallEntries.count, afterBack)
        await runtime.commitLocalHistoryNavigation(adapter: adapter, surfaceId: surfaceId, paneId: paneId, direction: .forward)
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["purple", "green"])
        let afterForward = bridge.renderCallEntries.count
        await runtime.commitLocalHistoryNavigation(adapter: adapter, surfaceId: surfaceId, paneId: paneId, direction: .forward)
        XCTAssertEqual(bridge.renderCallEntries.count, afterForward)
        XCTAssertEqual(pane.currentEntry.contentId, "green")
        XCTAssertNil(runtime.endpointError)
    }

    func testAuthorityProjectionPublishesChangedVisibleEntryWithoutReloadingUnchangedHistory() throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = SurfAceSurfaceModel(sceneKey: "projection-test", surfaceId: "sf_projection", windowLabel: "a", name: "Test")
        let pane = try XCTUnwrap(surface.panes.first)
        let bridge = RecordingPaneBridge()
        var purple = SurfAcePaneEntry.empty(revision: 1)
        purple.contentId = "old-purple"
        purple.contentType = .html
        purple.payload = .html(html: "<body>purple</body>", baseURL: nil)
        var green = purple
        green.contentId = "new-green"
        green.revision = 2
        green.payload = .html(html: "<body>green</body>", baseURL: nil)
        pane.currentEntry = purple
        pane.bridge = bridge
        let originalViewport = pane.lastViewport
        var topology = SurfAcePersistedSurfaceTopology(surface: surface)
        topology.panes[0].currentEntry = green
        topology.panes[0].backStack = [purple]
        runtime.project(topology: topology, onto: surface)
        XCTAssertTrue(surface.panes.first === pane)
        XCTAssertTrue(pane.bridge === bridge)
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["new-green"])
        XCTAssertEqual(pane.backStack.map(\.contentId), ["old-purple"])
        XCTAssertEqual(pane.lastViewport, originalViewport)

        runtime.project(topology: topology, onto: surface)
        topology.windowLabel = "b"
        topology.panes[0].paneLabel = 2
        topology.panes[0].name = "Renamed"
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(bridge.renderCallEntries.count, 1)
        XCTAssertEqual(surface.windowLabel, "b")
        // Persisted labels remain hidden until this runtime has exact registry confirmation.
        XCTAssertEqual(pane.paneLabel, 0)

        topology.panes[0].currentEntry = purple
        topology.panes[0].backStack = []
        topology.panes[0].forwardStack = [green]
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(pane.forwardStack.map(\.contentId), ["new-green"])
        topology.panes[0].currentEntry = green
        topology.panes[0].backStack = [purple]
        topology.panes[0].forwardStack = []
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["new-green", "old-purple", "new-green"])
        green.revision = 3
        topology.panes[0].currentEntry = green
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(bridge.renderedEntries.last?.revision, 3)
        XCTAssertEqual(bridge.renderCallEntries.count, 4)

        topology.panes[0].currentEntry = nil
        runtime.project(topology: topology, onto: surface)
        XCTAssertNil(bridge.renderCallEntries.last!)
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(bridge.renderCallEntries.count, 5)
        pane.bridge = nil
        topology.panes[0].currentEntry = green
        runtime.project(topology: topology, onto: surface)
        XCTAssertEqual(pane.currentEntry.contentId, "new-green")
        XCTAssertEqual(bridge.renderCallEntries.count, 5)
    }

    func testAnnotationRemovalRoundTripPreservesOpaqueDrawingWhenNothingIsRemoved() throws {
        let drawingData = annotationDrawingData(strokeCount: 2)
        let strokes = annotationStrokesById(["stroke-a", "stroke-b"])

        let result = try surfAceRemovingAnnotationStrokes(
            drawingData: drawingData,
            strokesById: strokes,
            requestedStrokeIds: ["stroke-missing"]
        )

        XCTAssertEqual(result.drawingData, drawingData)
        XCTAssertEqual(result.strokesById, strokes)
        XCTAssertEqual(result.removedStrokeIds, [])
        XCTAssertEqual(result.notFoundStrokeIds, ["stroke-missing"])
    }

    func testAnnotationRemovalUpdatesOpaqueDrawingAndPreservesRequestOrderAndDuplicates() throws {
        let drawingData = annotationDrawingData(strokeCount: 3)
        let strokes = annotationStrokesById(["stroke-a", "stroke-b", "stroke-c"])

        let result = try surfAceRemovingAnnotationStrokes(
            drawingData: drawingData,
            strokesById: strokes,
            requestedStrokeIds: ["stroke-b", "stroke-missing", "stroke-b", "stroke-a"]
        )

        XCTAssertEqual(result.removedStrokeIds, ["stroke-b", "stroke-a"])
        XCTAssertEqual(result.notFoundStrokeIds, ["stroke-missing", "stroke-b"])
        XCTAssertEqual(Set(result.strokesById.keys), ["stroke-c"])
        XCTAssertEqual(try PKDrawing(data: result.drawingData).strokes.count, 1)
    }

    func testAnnotationRemovalRejectsDrawingAndSerializedStrokeCountMismatch() throws {
        XCTAssertThrowsError(
            try surfAceRemovingAnnotationStrokes(
                drawingData: annotationDrawingData(strokeCount: 1),
                strokesById: annotationStrokesById(["stroke-a", "stroke-b"]),
                requestedStrokeIds: ["stroke-a"]
            )
        ) { error in
            XCTAssertEqual(
                error as? SurfAceAnnotationTransformError,
                .drawingStrokeCountMismatch(drawingCount: 1, serializedCount: 2)
            )
        }
    }

    func testRootContentFillIgnoresBottomSafeAreaButKeepsTopStatusBarSafeArea() {
        let ignoredEdges = surfAceRootContentIgnoredSafeAreaEdges()

        XCTAssertTrue(ignoredEdges.contains(.bottom))
        XCTAssertTrue(ignoredEdges.contains(.leading))
        XCTAssertTrue(ignoredEdges.contains(.trailing))
        XCTAssertFalse(ignoredEdges.contains(.top))
    }

    func testContentApplyReportsPendingRendererAndRendersOnAttach() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "render-pending")
        let pane = try XCTUnwrap(surface.panes.first)

        let response = await runtime.handleContentApply(
            id: "rq_render_pending",
            payload: htmlApplyPayload(paneId: pane.paneId, revision: 1),
            surfaceId: surface.surfaceId
        )
        let payload = try XCTUnwrap(response["payload"] as? [String: Any])
        let render = try XCTUnwrap(payload["render"] as? [String: Any])

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(pane.currentEntry.contentId, "ct_1234abcd")
        XCTAssertEqual(render["status"] as? String, "pending_renderer")
        XCTAssertEqual(pane.lastRenderDiagnostics.bridgeAttached, false)
        XCTAssertEqual(render["bridgeAttached"] as? Bool, false)

        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["ct_1234abcd"])
        XCTAssertEqual(pane.lastRenderDiagnostics.status, "render_requested")
        XCTAssertTrue(pane.lastRenderDiagnostics.bridgeAttached)
    }

    func testPendingNonHTMLRendererDefersSnapshotHintUntilAttach() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "render-pending-image")
        let pane = try XCTUnwrap(surface.panes.first)

        let response = await runtime.handleContentApply(
            id: "rq_render_pending_image",
            payload: imageApplyPayload(paneId: pane.paneId, revision: 1),
            surfaceId: surface.surfaceId
        )

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(pane.lastRenderDiagnostics.status, "pending_renderer")
        XCTAssertEqual(pane.pendingSnapshotHintReason, "after_render")

        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["ct_1234abce"])
        XCTAssertNil(pane.pendingSnapshotHintReason)
    }

    func testContentApplyReportsRenderDiagnosticsAndOwnerTitle() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "render-diagnostics")
        let pane = try XCTUnwrap(surface.panes.first)
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        let response = await runtime.handleContentApply(
            id: "rq_render_diagnostics",
            payload: htmlApplyPayload(paneId: pane.paneId, revision: 1, title: "flynn"),
            surfaceId: surface.surfaceId
        )
        let payload = try XCTUnwrap(response["payload"] as? [String: Any])
        let render = try XCTUnwrap(payload["render"] as? [String: Any])

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["ct_1234abcd"])
        XCTAssertEqual(pane.currentOwnerDisplayName(), "flynn")
        XCTAssertEqual(render["bridgeAttached"] as? Bool, true)
        XCTAssertEqual(render["status"] as? String, "render_requested")
        XCTAssertEqual(render["contentId"] as? String, "ct_1234abcd")
    }

    func testNativeContentScaleShortcutsRouteToActiveScalablePane() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "content-scale")
        let pane = try XCTUnwrap(surface.panes.first)
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        _ = await runtime.handleContentApply(
            id: "rq_content_scale",
            payload: htmlApplyPayload(paneId: pane.paneId, revision: 1),
            surfaceId: surface.surfaceId
        )

        runtime.scaleActivePaneContent(.increase)
        runtime.scaleActivePaneContent(.decrease)
        runtime.scaleActivePaneContent(.reset)

        XCTAssertEqual(bridge.contentScales, [1, 1.1, 1, 1])
        XCTAssertEqual(pane.contentScale, 1)
    }

    func testNativeContentScaleRoutesToFocusedSurfacePane() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let firstSurface = runtime.registerSurface(sceneKey: "content-scale-first")
        let firstPane = try XCTUnwrap(firstSurface.panes.first)
        let firstBridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: firstSurface.surfaceId, paneId: firstPane.paneId, bridge: firstBridge)
        _ = await runtime.handleContentApply(
            id: "rq_content_scale_first",
            payload: htmlApplyPayload(paneId: firstPane.paneId, revision: 1),
            surfaceId: firstSurface.surfaceId
        )

        let focusedSurface = runtime.registerSurface(sceneKey: "content-scale-focused")
        let focusedPane = try XCTUnwrap(focusedSurface.panes.first)
        let focusedBridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: focusedSurface.surfaceId, paneId: focusedPane.paneId, bridge: focusedBridge)
        _ = await runtime.handleContentApply(
            id: "rq_content_scale_focused",
            payload: htmlApplyPayload(paneId: focusedPane.paneId, revision: 1),
            surfaceId: focusedSurface.surfaceId
        )

        runtime.scaleActivePaneContent(surfaceId: focusedSurface.surfaceId, action: .increase)
        runtime.scaleActivePaneContent(surfaceId: "missing-surface", action: .increase)

        XCTAssertEqual(firstBridge.contentScales, [1])
        XCTAssertEqual(firstPane.contentScale, 1)
        XCTAssertEqual(focusedBridge.contentScales, [1, 1.1])
        XCTAssertEqual(focusedPane.contentScale, 1.1)
    }

    func testNativeContentScaleIgnoresAnnotationModeAndUnscalableContent() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "content-scale-ignored")
        let pane = try XCTUnwrap(surface.panes.first)
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        runtime.scaleActivePaneContent(.increase)
        XCTAssertEqual(bridge.contentScales, [1])
        XCTAssertEqual(pane.contentScale, 1)

        _ = await runtime.handleContentApply(
            id: "rq_content_scale_annotation",
            payload: htmlApplyPayload(paneId: pane.paneId, revision: 1),
            surfaceId: surface.surfaceId
        )
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: true, fingerDrawEnabled: false)
        runtime.scaleActivePaneContent(.increase)

        XCTAssertEqual(bridge.contentScales, [1])
        XCTAssertEqual(pane.contentScale, 1)
    }

    func testNativeContentScaleCommandShortcutsAreSurfAceOwned() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("SurfAce/SurfAceApp.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)
        let commandIndex = try XCTUnwrap(source.range(of: "private struct SurfAceWindowCommands")?.lowerBound)
        let commandSource = source[commandIndex...]

        XCTAssertTrue(commandSource.contains("runtime.scaleActivePaneContent(surfaceId: commandSurfaceId, action: .increase)"))
        XCTAssertTrue(commandSource.contains(".keyboardShortcut(\"=\", modifiers: .command)"))
        XCTAssertTrue(commandSource.contains("runtime.scaleActivePaneContent(surfaceId: commandSurfaceId, action: .decrease)"))
        XCTAssertTrue(commandSource.contains(".keyboardShortcut(\"-\", modifiers: .command)"))
        XCTAssertTrue(commandSource.contains("runtime.scaleActivePaneContent(surfaceId: commandSurfaceId, action: .reset)"))
        XCTAssertTrue(commandSource.contains(".keyboardShortcut(\"0\", modifiers: .command)"))
        XCTAssertTrue(commandSource.contains("@FocusedValue(\\.surfAceCommandTargetSurfaceId)"))
    }

    func testNativeScalableContentTypeMatrix() {
        let scalablePayloads: [(SurfAceContentType, SurfAceFramePayload)] = [
            (.html, .html(html: "<p>hello</p>", baseURL: nil)),
            (.image, .image(data: "", mediaType: "image/png", alt: nil)),
            (.pdf, .pdf(data: "")),
            (.terminal, .terminal(lines: ["hello"], scrollback: 0)),
            (.markdown, .markdown(markdown: "# hello")),
            (.html, .browserURL(url: "https://example.com", allowedSnapshotFallback: nil, fallbackSnapshotTargetId: nil))
        ]
        for (index, payload) in scalablePayloads.enumerated() {
            XCTAssertTrue(surfAcePaneContentCanScale(contentScaleEntry(index: index, contentType: payload.0, payload: payload.1)))
        }

        XCTAssertFalse(surfAcePaneContentCanScale(.empty()))
        XCTAssertFalse(surfAcePaneContentCanScale(contentScaleEntry(
            index: 100,
            contentType: .canvas,
            payload: .canvas(color: nil, grid: false)
        )))
        XCTAssertFalse(surfAcePaneContentCanScale(contentScaleEntry(
            index: 101,
            contentType: .video,
            payload: .video(url: "https://example.com/video.mp4")
        )))
    }

    func testStalePaneBridgeDetachDoesNotClearReplacementBridge() throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "stale-bridge-detach")
        let pane = try XCTUnwrap(surface.panes.first)
        let staleBridge = RecordingPaneBridge()
        let replacementBridge = RecordingPaneBridge()

        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: staleBridge)
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: replacementBridge)
        runtime.detachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: staleBridge)

        XCTAssertTrue(pane.bridge === replacementBridge)
        runtime.detachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: replacementBridge)
        XCTAssertNil(pane.bridge)
    }

    func testMarkdownRenderMarksWebContentPendingUntilLoaded() throws {
        let frame = CGRect(x: 0, y: 0, width: 320, height: 240)
        let hostView = SurfAceSurfaceHostView(frame: frame)
        defer {
            hostView.render(
                entry: SurfAcePaneEntry.from(
                    frame: SurfAceFrame(
                        contentId: "ct_cleanup",
                        revision: 3,
                        contentType: .pdf,
                        payload: .pdf(data: ""),
                        reloadSource: nil,
                        title: nil,
                        scrollable: true,
                        interactive: true
                    ),
                    historyOwnerToken: "hot_test"
                ),
                restoreViewport: nil
            )
        }

        hostView.render(
            entry: SurfAcePaneEntry.from(
                frame: SurfAceFrame(
                    contentId: "ct_aaaabbbb",
                    revision: 1,
                    contentType: .html,
                    payload: .html(html: "<html><body style='margin:0;background:#f00;height:100vh'>T272-UNIT1-RETRY-1 pane capture visual oracle</body></html>", baseURL: nil),
                    reloadSource: nil,
                    title: nil,
                    scrollable: true,
                    interactive: true
                ),
                historyOwnerToken: "hot_test"
            ),
            restoreViewport: nil
        )

        XCTAssertTrue(hostView.hasPendingWebContentRenderForTesting)

        hostView.render(
            entry: SurfAcePaneEntry.from(
                frame: SurfAceFrame(
                    contentId: "ct_ccccdddd",
                    revision: 2,
                    contentType: .markdown,
                    payload: .markdown(markdown: "# Argus wrapped markdown\n\nThis is the currently visible markdown pane."),
                    reloadSource: nil,
                    title: nil,
                    scrollable: true,
                    interactive: true
                ),
                historyOwnerToken: "hot_test"
            ),
            restoreViewport: nil
        )

        XCTAssertTrue(hostView.hasPendingWebContentRenderForTesting)
    }

    func testDefaultMarkdownSnapshotIncludesScreenshotAndMeasuredViewport() async throws {
        let frame = CGRect(x: 0, y: 0, width: 320, height: 240)
        let hostView = SurfAceSurfaceHostView(frame: frame)
        hostView.setNeedsLayout()
        hostView.layoutIfNeeded()
        let markdown = "# Measured pane\n\nThis markdown must retain its source text while reporting the rendered document geometry."

        hostView.render(
            entry: SurfAcePaneEntry.from(
                frame: SurfAceFrame(
                    contentId: "ct_viewport_markdown",
                    revision: 1,
                    contentType: .markdown,
                    payload: .markdown(markdown: markdown),
                    reloadSource: nil,
                    title: nil,
                    scrollable: true,
                    interactive: true
                ),
                historyOwnerToken: "hot_viewport"
            ),
            restoreViewport: nil
        )

        let rawSnapshot = await hostView.fetchSnapshot()
        let snapshot = try XCTUnwrap(rawSnapshot)
        XCTAssertEqual(snapshot.viewport.visibleRect.width, Double(frame.width), accuracy: 1)
        XCTAssertEqual(snapshot.viewport.visibleRect.height, Double(frame.height), accuracy: 1)
        XCTAssertGreaterThanOrEqual(snapshot.viewport.contentSize.width, Double(frame.width) - 1)
        XCTAssertGreaterThanOrEqual(snapshot.viewport.contentSize.height, Double(frame.height) - 1)
        XCTAssertEqual(snapshot.viewport.scrollOffset, SurfAcePoint(x: 0, y: 0))
        let imageBase64 = try XCTUnwrap(snapshot.imageBase64)
        let imageData = try XCTUnwrap(Data(base64Encoded: imageBase64))
        let image = try XCTUnwrap(UIImage(data: imageData))
        let imagePixels = try XCTUnwrap(image.cgImage)
        let rendererScale = UIGraphicsImageRendererFormat.default().scale
        XCTAssertEqual(imagePixels.width, Int((frame.width * rendererScale).rounded()))
        XCTAssertEqual(imagePixels.height, Int((frame.height * rendererScale).rounded()))
    }

    func testPencilStrokeTransitionsAnnotationModeAndRecordsTool() {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "pencil-annotation")
        let pane = surface.panes.first!
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)
        pane.currentEntry = SurfAcePaneEntry.from(
            frame: SurfAceFrame(
                contentId: "ct_1234abcd",
                revision: 1,
                contentType: .html,
                payload: .html(html: "<p>Annotate</p>", baseURL: nil),
                reloadSource: nil,
                title: nil,
                scrollable: true,
                interactive: true
            ),
            historyOwnerToken: "hot_test"
        )

        runtime.handleNewStrokes(
            surfaceId: surface.surfaceId,
            paneId: pane.paneId,
            strokes: [
                SurfAceStroke(
                    strokeId: "stroke_test",
                    points: [SurfAceStrokePoint(x: 1, y: 2, pressure: 0.7, timestamp: 100)],
                    tool: "pencil"
                ),
            ],
            drawingData: Data([1, 2, 3])
        )

        XCTAssertTrue(pane.annotationMode)
        XCTAssertFalse(pane.fingerDrawEnabled)
        XCTAssertEqual(bridge.interactionStates.last?.annotationMode, true)
        XCTAssertEqual(pane.pendingFlushStrokes.first?.tool, "pencil")
    }

    func testPencilContactTransitionsAnnotationModeBeforeStroke() {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "pencil-contact")
        let pane = surface.panes.first!
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        runtime.handlePencilContact(surfaceId: surface.surfaceId, paneId: pane.paneId)

        XCTAssertTrue(pane.annotationMode)
        XCTAssertFalse(pane.fingerDrawEnabled)
        XCTAssertEqual(surface.activeKeyboardPaneId, pane.paneId)
        XCTAssertEqual(bridge.interactionStates.last?.annotationMode, true)
        XCTAssertEqual(bridge.interactionStates.last?.fingerDrawEnabled, false)
    }

    func testAnnotationBorderIsDrivenByAnnotationMode() {
        XCTAssertTrue(surfAceShowsAnnotationBorder(annotationMode: true))
        XCTAssertFalse(surfAceShowsAnnotationBorder(annotationMode: false))
    }

    func testDoneExitsAnnotationModeAndClearsRenderedAndStoredMarks() {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "annotation-done-clears")
        let pane = surface.panes.first!
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)
        pane.currentEntry = SurfAcePaneEntry.from(
            frame: SurfAceFrame(
                contentId: "ct_done_clears",
                revision: 1,
                contentType: .html,
                payload: .html(html: "<p>Annotate</p>", baseURL: nil),
                reloadSource: nil,
                title: nil,
                scrollable: true,
                interactive: true
            ),
            historyOwnerToken: "hot_test"
        )
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: true, fingerDrawEnabled: true)
        runtime.handleNewStrokes(
            surfaceId: surface.surfaceId,
            paneId: pane.paneId,
            strokes: [
                SurfAceStroke(
                    strokeId: "stroke_done",
                    points: [SurfAceStrokePoint(x: 10, y: 20, pressure: 1, timestamp: 100)],
                    tool: "finger"
                ),
            ],
            drawingData: Data([9, 8, 7])
        )

        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: false, fingerDrawEnabled: false)

        XCTAssertFalse(pane.annotationMode)
        XCTAssertFalse(pane.fingerDrawEnabled)
        XCTAssertTrue(pane.currentEntry.drawingData.isEmpty)
        XCTAssertTrue(pane.currentEntry.strokesById.isEmpty)
        XCTAssertTrue(pane.pendingFlushStrokes.isEmpty)
        XCTAssertEqual(bridge.interactionStates.last?.annotationMode, false)
        XCTAssertEqual(bridge.clearDrawingsCallCount, 1)
    }

    func testVisibleEmptyEntryTracksPushedBrowserAndClearedStates() {
        let emptyEntry = SurfAcePaneEntry.empty()
        XCTAssertTrue(surfAceEntryIsVisibleEmpty(emptyEntry))

        let pushedEntry = SurfAcePaneEntry.from(
            frame: SurfAceFrame(
                contentId: "ct_visible",
                revision: 1,
                contentType: .html,
                payload: .html(html: "<p>Visible</p>", baseURL: nil),
                reloadSource: nil,
                title: nil,
                scrollable: true,
                interactive: true
            ),
            historyOwnerToken: "hot_visible"
        )
        XCTAssertFalse(surfAceEntryIsVisibleEmpty(pushedEntry))

        let browserEntry = SurfAcePaneEntry.browserURL(
            targetId: "target-browser",
            targetEpoch: 2,
            url: "https://example.com"
        )
        XCTAssertFalse(surfAceEntryIsVisibleEmpty(browserEntry))

        let clearedEntry = SurfAcePaneEntry.empty(revision: 3)
        XCTAssertTrue(surfAceEntryIsVisibleEmpty(clearedEntry))
    }

    func testSpatialEmptyPaneChromeGateTracksVisibleEmptyState() {
        let emptyEntry = SurfAcePaneEntry.empty()
        let pushedEntry = SurfAcePaneEntry.from(
            frame: SurfAceFrame(
                contentId: "ct_visible",
                revision: 1,
                contentType: .html,
                payload: .html(html: "<p>Visible</p>", baseURL: nil),
                reloadSource: nil,
                title: nil,
                scrollable: true,
                interactive: true
            ),
            historyOwnerToken: "hot_visible"
        )
        let browserEntry = SurfAcePaneEntry.browserURL(
            targetId: "target-browser",
            targetEpoch: 2,
            url: "https://example.com"
        )
        let clearedEntry = SurfAcePaneEntry.empty(revision: 3)

#if os(visionOS)
        XCTAssertTrue(surfAceShowsSpatialEmptyPaneChrome(entry: emptyEntry))
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: pushedEntry))
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: browserEntry))
        XCTAssertTrue(surfAceShowsSpatialEmptyPaneChrome(entry: clearedEntry))
#else
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: emptyEntry))
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: pushedEntry))
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: browserEntry))
        XCTAssertFalse(surfAceShowsSpatialEmptyPaneChrome(entry: clearedEntry))
#endif
    }

    func testSpatialWindowContentCornerMaskUsesResolvedPaneAndSurfaceGeometry() {
        let surfaceBounds = CGRect(x: 0, y: 0, width: 1000, height: 700)

        XCTAssertEqual(
            surfAceSpatialWindowContentCorners(
                paneFrame: CGRect(x: 0, y: 0, width: 400, height: 300),
                surfaceBounds: surfaceBounds,
                tolerance: 0.5
            ),
            SurfAceSpatialWindowContentCorners(
                topLeading: true,
                topTrailing: false,
                bottomLeading: false,
                bottomTrailing: false
            )
        )
        XCTAssertEqual(
            surfAceSpatialWindowContentCorners(
                paneFrame: CGRect(x: 400, y: 0, width: 600, height: 700),
                surfaceBounds: surfaceBounds,
                tolerance: 0.5
            ),
            SurfAceSpatialWindowContentCorners(
                topLeading: false,
                topTrailing: true,
                bottomLeading: false,
                bottomTrailing: true
            )
        )
        XCTAssertEqual(
            surfAceSpatialWindowContentCorners(
                paneFrame: CGRect(x: 100, y: 100, width: 500, height: 300),
                surfaceBounds: surfaceBounds,
                tolerance: 0.5
            ),
            SurfAceSpatialWindowContentCorners(
                topLeading: false,
                topTrailing: false,
                bottomLeading: false,
                bottomTrailing: false
            )
        )
    }

    func testSpatialEmptyPaneMarkerFramesOffsetOutwardFromContentBounds() throws {
        let paneSize = CGSize(width: 300, height: 200)
        let markerSize: CGFloat = 48
        let cornerInset = surfAceSpatialEmptyPaneCornerInset()
        let outwardOffset: CGFloat = 32
        let lineWidth: CGFloat = 3
        let paneBounds = CGRect(origin: .zero, size: paneSize)
        let expandedChromeBounds = CGRect(
            x: 0,
            y: 0,
            width: paneSize.width + outwardOffset * 2,
            height: paneSize.height + outwardOffset * 2
        )

        let topLeading = try XCTUnwrap(surfAceSpatialEmptyPaneMarkerFrame(
            size: paneSize,
            markerSize: markerSize,
            cornerInset: cornerInset,
            outwardOffset: outwardOffset,
            lineWidth: lineWidth,
            corner: .topLeading
        ))
        XCTAssertEqual(topLeading.origin, CGPoint(x: -32, y: -32))
        XCTAssertEqual(paneBounds.intersection(topLeading).size, CGSize(width: 16, height: 16))
        XCTAssertTrue(expandedChromeBounds.contains(topLeading.offsetBy(dx: outwardOffset, dy: outwardOffset)))

        let topTrailing = try XCTUnwrap(surfAceSpatialEmptyPaneMarkerFrame(
            size: paneSize,
            markerSize: markerSize,
            cornerInset: cornerInset,
            outwardOffset: outwardOffset,
            lineWidth: lineWidth,
            corner: .topTrailing
        ))
        XCTAssertEqual(topTrailing.origin, CGPoint(x: 284, y: -32))
        XCTAssertGreaterThan(topTrailing.maxX, paneSize.width)
        XCTAssertEqual(paneBounds.intersection(topTrailing).size, CGSize(width: 16, height: 16))
        XCTAssertTrue(expandedChromeBounds.contains(topTrailing.offsetBy(dx: outwardOffset, dy: outwardOffset)))

        let bottomLeading = try XCTUnwrap(surfAceSpatialEmptyPaneMarkerFrame(
            size: paneSize,
            markerSize: markerSize,
            cornerInset: cornerInset,
            outwardOffset: outwardOffset,
            lineWidth: lineWidth,
            corner: .bottomLeading
        ))
        XCTAssertEqual(bottomLeading.origin, CGPoint(x: -32, y: 184))
        XCTAssertGreaterThan(bottomLeading.maxY, paneSize.height)
        XCTAssertEqual(paneBounds.intersection(bottomLeading).size, CGSize(width: 16, height: 16))
        XCTAssertTrue(expandedChromeBounds.contains(bottomLeading.offsetBy(dx: outwardOffset, dy: outwardOffset)))

        let bottomTrailing = try XCTUnwrap(surfAceSpatialEmptyPaneMarkerFrame(
            size: paneSize,
            markerSize: markerSize,
            cornerInset: cornerInset,
            outwardOffset: outwardOffset,
            lineWidth: lineWidth,
            corner: .bottomTrailing
        ))
        XCTAssertEqual(bottomTrailing.origin, CGPoint(x: 284, y: 184))
        XCTAssertGreaterThan(bottomTrailing.maxX, paneSize.width)
        XCTAssertGreaterThan(bottomTrailing.maxY, paneSize.height)
        XCTAssertEqual(paneBounds.intersection(bottomTrailing).size, CGSize(width: 16, height: 16))
        XCTAssertTrue(expandedChromeBounds.contains(bottomTrailing.offsetBy(dx: outwardOffset, dy: outwardOffset)))
    }

    func testSpatialEmptyPaneMarkerFrameStaysVisibleInSmallPanes() throws {
        let paneSize = CGSize(width: 40, height: 32)
        let paneBounds = CGRect(origin: .zero, size: paneSize)

        for corner in SurfAceSpatialPaneChromeCorner.allCases {
            let frame = try XCTUnwrap(surfAceSpatialEmptyPaneMarkerFrame(
                size: paneSize,
                markerSize: 58,
                cornerInset: surfAceSpatialEmptyPaneCornerInset(),
                outwardOffset: 32,
                lineWidth: 3,
                corner: corner
            ))
            let visibleFrame = paneBounds.intersection(frame)
            XCTAssertGreaterThanOrEqual(visibleFrame.width, 16)
            XCTAssertGreaterThanOrEqual(visibleFrame.height, 16)
        }
    }

    func testClearAfterPushedContentRendersEmptyPaneState() async throws {
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults())
        let surface = runtime.registerSurface(sceneKey: "pushed-clear-empty-pane")
        let pane = try XCTUnwrap(surface.panes.first)
        let bridge = RecordingPaneBridge()
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: bridge)

        let pushResponse = await runtime.handleContentApply(
            id: "rq_push_then_clear",
            payload: htmlApplyPayload(paneId: pane.paneId, revision: 1),
            surfaceId: surface.surfaceId
        )
        XCTAssertEqual(pushResponse["ok"] as? Bool, true)
        XCTAssertFalse(surfAceEntryIsVisibleEmpty(pane.currentEntry))
        XCTAssertEqual(bridge.renderedEntries.map(\.contentId), ["ct_1234abcd"])

        let clearResponse = await runtime.handleContentApply(
            id: "rq_clear_after_push",
            payload: [
                "clear": true,
                "paneId": pane.paneId,
                "revision": 2,
            ],
            surfaceId: surface.surfaceId
        )
        XCTAssertEqual(clearResponse["ok"] as? Bool, true)
        XCTAssertTrue(surfAceEntryIsVisibleEmpty(pane.currentEntry))
        XCTAssertTrue(bridge.renderCallEntries.contains { $0?.contentId == "ct_1234abcd" })
        let lastRenderCall = try XCTUnwrap(bridge.renderCallEntries.last)
        XCTAssertNil(lastRenderCall)
    }

    func testLocklessBackgroundForegroundRestoresAuthorityBeforeSceneAdmission() async throws {
        let stateURL = try locklessStateURL()
        let runtime = SurfAceRuntime(userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL)
        XCTAssertFalse(runtime.isSceneAuthorityReady)

        await runtime.restoreLocklessAuthority(reason: "test_process_start")
        let registeredSurface = await runtime.registerSurfaceForScene(sceneKey: "scene-lifecycle")
        let surface = try XCTUnwrap(registeredSurface)
        let beforeBackground = try await runtime.locklessReadinessSnapshot()
        XCTAssertTrue(beforeBackground.fullGenerationLoaded)
        XCTAssertTrue(beforeBackground.readyForAdmission)

        await runtime.handleDidEnterBackground()
        await runtime.restoreLocklessAuthority(reason: "test_foreground")

        let foreground = try await runtime.locklessReadinessSnapshot()
        XCTAssertTrue(foreground.fullGenerationLoaded)
        XCTAssertTrue(foreground.targetWorkRecovered)
        XCTAssertTrue(foreground.readyForAdmission)
        XCTAssertEqual(foreground.state.liveSurfaces[surface.surfaceId]?.surfaceId, surface.surfaceId)
    }

    func testConfiguredSourceCommitsFrameWithoutDirectControllerDelivery() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: try locklessStateURL(),
            configuredRegistryURL: try XCTUnwrap(URL(string: "ws://127.0.0.1:29999")),
            annotationClientId: "client-ios-fixture", enableFleetDiscovery: false,
            isolatedTestLoopback: true
        )
        addTeardownBlock { await runtime.stop() }
        await runtime.start()
        let registered = await runtime.registerSurfaceForScene(sceneKey: "annotation-source-test")
        let surface = try XCTUnwrap(registered)
        let pane = try XCTUnwrap(surface.panes.first)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let configuredState = await adapter.snapshot()
        XCTAssertNotNil(configuredState.annotationPublisher,
                        "Configured publisher unavailable: \(runtime.endpointError ?? "no endpoint error")")
        let surfaceId = surface.surfaceId
        let paneId = pane.paneId
        _ = try await adapter.commitLocalMutation(operation: "test.annotation.content") { state, _ in
            _ = try SurfAceLocklessContentOperations.set(state: &state, intent: .init(
                content: .object(["html": .string("<p>Annotate</p>")]),
                contentId: "content-source", contentType: "html", controllerProductName: "test",
                friendlyChatName: "test", paneId: Int64(paneId), surfaceId: surfaceId))
            return .object([:])
        }
        await runtime.restoreLocklessAuthority(reason: "annotation-source-content")
        let bridge = RecordingPaneBridge()
        let image = UIGraphicsImageRenderer(size: CGSize(width: 100, height: 80)).pngData { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: 100, height: 80))
        }.base64EncodedString()
        bridge.annotationBackground = SurfAceSurfaceSnapshot(
            viewport: SurfAceViewport(
                scrollOffset: .init(x: 3, y: 7),
                visibleRect: .init(x: 0, y: 0, width: 100, height: 80),
                contentSize: .init(width: 100, height: 80), zoomLevel: 1
            ), selection: nil, imageBase64: image
        )
        runtime.attachPaneBridge(surfaceId: surfaceId, paneId: paneId, bridge: bridge)
        runtime.handleNewStrokes(surfaceId: surfaceId, paneId: paneId, strokes: [
            SurfAceStroke(strokeId: "stroke-source", points: [
                .init(x: 10, y: 20, pressure: 0.5, timestamp: 1_000),
                .init(x: 12, y: 24, pressure: 0.7, timestamp: 1_010),
            ], tool: "pencil"),
        ], drawingData: annotationDrawingData(strokeCount: 1))
        await runtime.awaitAnnotationStrokeCapture(surfaceId: surfaceId, paneId: paneId)
        let openedState = await adapter.snapshot()
        let open = try XCTUnwrap(openedState.annotationPublisher?
            .openFrame(surfaceId: surfaceId, paneId: paneId))
        XCTAssertEqual(open.image, image)
        XCTAssertEqual(open.scrollOffset.x, 3)
        runtime.setAnnotationMode(surfaceId: surfaceId, paneId: paneId,
                                  enabled: false, fingerDrawEnabled: false)
        await runtime.awaitAnnotationModeTransition(surfaceId: surfaceId, paneId: paneId)
        await runtime.awaitAnnotationDirectCompletion(surfaceId: surfaceId, paneId: paneId)
        let finalState = await adapter.snapshot()
        let publisher = try XCTUnwrap(finalState.annotationPublisher)
        let entries = try XCTUnwrap(publisher.surfaces[surfaceId]?.fifo)
        XCTAssertEqual(entries.map(\.kind), ["payload", "payload"])
        let records = try entries.map { entry -> [String: Any] in
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(entry.canonical.utf8)) as? [String: Any])
        }
        XCTAssertEqual(records.map { $0["kind"] as? String }, ["live_delta", "frame_commit"])
        let commit = try XCTUnwrap(records.last?["payload"] as? [String: Any])
        let closed = try XCTUnwrap(commit["frame"] as? [String: Any])
        XCTAssertEqual(closed["image"] as? String, image)
        XCTAssertEqual((closed["strokes"] as? [[String: Any]])?.count, 1)
        XCTAssertNil(publisher.openFrame(surfaceId: surfaceId, paneId: paneId))
        for entry in entries {
            print("SURF_ACE_IOS_ANNOTATION_RECORD_BASE64:\(Data(entry.canonical.utf8).base64EncodedString())")
        }
    }

    func testInterruptedDirectFlushResumesBeforeSourceCommit() async throws {
        let defaults = isolatedUserDefaults()
        let stateURL = try locklessStateURL()
        let registry = try XCTUnwrap(URL(string: "ws://127.0.0.1:29999"))
        let firstRuntime = SurfAceRuntime(
            userDefaults: defaults, locklessStateURL: stateURL,
            configuredRegistryURL: registry, annotationClientId: "client-ios-restart",
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        await firstRuntime.start()
        let registered = await firstRuntime.registerSurfaceForScene(sceneKey: "restart")
        let surface = try XCTUnwrap(registered)
        let paneId = try XCTUnwrap(surface.panes.first?.paneId)
        let surfaceId = surface.surfaceId
        let adapter = try firstRuntime.locklessAuthorityForLocalMutation()
        let image = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: 2, height: 2))
        }.base64EncodedString()
        _ = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
            _ = try outbox.beginFrame(
                surfaceId: surfaceId, paneId: paneId,
                contextKey: "content-restart", contentId: "content-restart",
                contentType: "html", revision: 1, url: nil,
                scrollOffset: .init(x: 0, y: 0),
                viewport: .init(width: 2, height: 2, scale: 1), openedAt: 1, image: image
            )
            try outbox.recordStroke(surfaceId: surfaceId, paneId: paneId, stroke: .init(
                strokeId: "stroke-restart", points: [.init(x: 1, y: 1, pressure: nil)],
                bbox: .init(x: 1, y: 1, width: 0, height: 0), startedAt: 1, endedAt: 2
            ))
            outbox.setFrameCommitRequested(surfaceId: surfaceId, paneId: paneId, requested: true)
            try outbox.stageDirectFlush(surfaceId: surfaceId, paneId: paneId, event: .init(
                eventId: "ev_restart", payload: "{\"strokes\":[{\"strokeId\":\"stroke-restart\"}]}",
                sentAt: 3, throughStrokeCount: 1,
                sourceViewport: "{\"scrollOffset\":{\"x\":0,\"y\":0},\"visibleRect\":{\"x\":0,\"y\":0,\"width\":2,\"height\":2},\"contentSize\":{\"width\":2,\"height\":2},\"zoomLevel\":1}"
            ))
        }
        let interrupted = await adapter.snapshot().annotationPublisher
        XCTAssertEqual(interrupted?.surfaces[surfaceId]?.fifo.count, 0)
        XCTAssertEqual(interrupted?.openFrame(surfaceId: surfaceId, paneId: paneId)?.directCommitDelivered, nil)
        await firstRuntime.stop()

        let restartedRuntime = SurfAceRuntime(
            userDefaults: defaults, locklessStateURL: stateURL,
            configuredRegistryURL: registry, annotationClientId: "client-ios-restart",
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await restartedRuntime.stop() }
        await restartedRuntime.start()
        let recoveredAdapter = try restartedRuntime.locklessAuthorityForLocalMutation()
        await restartedRuntime.awaitAnnotationRecovery()
        let recovered = await recoveredAdapter.snapshot().annotationPublisher
        let records = try XCTUnwrap(recovered?.surfaces[surfaceId]?.fifo).map { entry in
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(entry.canonical.utf8))
                as? [String: Any])
        }
        XCTAssertEqual(records.map { $0["kind"] as? String }, ["live_delta", "frame_commit"])
        XCTAssertNil(recovered?.openFrame(surfaceId: surfaceId, paneId: paneId))
    }

    func testCommitRequestBeforeFlushStagingRecoversDurableStroke() async throws {
        let defaults = isolatedUserDefaults()
        let stateURL = try locklessStateURL()
        let registry = try XCTUnwrap(URL(string: "ws://127.0.0.1:29999"))
        let first = SurfAceRuntime(
            userDefaults: defaults, locklessStateURL: stateURL,
            configuredRegistryURL: registry, annotationClientId: "client-ios-unstaged",
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        await first.start()
        let registered = await first.registerSurfaceForScene(sceneKey: "unstaged")
        let surface = try XCTUnwrap(registered)
        let surfaceId = surface.surfaceId
        let paneId = try XCTUnwrap(surface.panes.first?.paneId)
        let adapter = try first.locklessAuthorityForLocalMutation()
        let stroke = SurfAceStroke(strokeId: "stroke-unstaged", points: [
            .init(x: 1, y: 1, pressure: 0.5, timestamp: 10),
            .init(x: 2, y: 2, pressure: 0.5, timestamp: 20),
        ], tool: "pencil")
        let strokeJSON = try JSONDecoder().decode(
            SurfAceLocklessJSON.self, from: JSONEncoder().encode(stroke)
        )
        let image = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: 2, height: 2))
        }.base64EncodedString()
        let viewport = "{\"scrollOffset\":{\"x\":0,\"y\":0},\"visibleRect\":{\"x\":0,\"y\":0,\"width\":2,\"height\":2},\"contentSize\":{\"width\":2,\"height\":2},\"zoomLevel\":1}"
        _ = try await adapter.commitLocalMutation(operation: "test.unstaged.frame") { state, _ in
            var live = try XCTUnwrap(state.liveSurfaces[surfaceId])
            var pane = try XCTUnwrap(live.panes[String(paneId)])
            pane.history.visible.contentId = "content-unstaged"
            pane.history.visible.contentType = "html"
            pane.history.visible.annotations = .object([
                "drawingData": .string(""),
                "strokesById": .object([stroke.strokeId: strokeJSON]),
            ])
            live.panes[String(paneId)] = pane
            state.liveSurfaces[surfaceId] = live
            var outbox = try XCTUnwrap(state.annotationPublisher)
            _ = try outbox.beginFrame(
                surfaceId: surfaceId, paneId: paneId,
                contextKey: "content-unstaged", contentId: "content-unstaged",
                contentType: "html", revision: 1, url: nil,
                scrollOffset: .init(x: 0, y: 0),
                viewport: .init(width: 2, height: 2, scale: 1), openedAt: 10, image: image
            )
            try outbox.recordStroke(surfaceId: surfaceId, paneId: paneId, stroke: .init(
                strokeId: stroke.strokeId, points: [.init(x: 1, y: 1, pressure: nil)],
                bbox: .init(x: 1, y: 1, width: 1, height: 1), startedAt: 10, endedAt: 20
            ), sourceViewport: viewport)
            outbox.setFrameCommitRequested(surfaceId: surfaceId, paneId: paneId, requested: true)
            state.annotationPublisher = outbox
            return .object([:])
        }
        let interrupted = await adapter.snapshot()
        XCTAssertNil(interrupted.annotationPublisher?
            .openFrame(surfaceId: surfaceId, paneId: paneId)?.pendingDirectFlush)
        await first.stop()

        let restarted = SurfAceRuntime(
            userDefaults: defaults, locklessStateURL: stateURL,
            configuredRegistryURL: registry, annotationClientId: "client-ios-unstaged",
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await restarted.stop() }
        await restarted.start()
        let recoveredAdapter = try restarted.locklessAuthorityForLocalMutation()
        await restarted.awaitAnnotationRecovery()
        let recovered = await recoveredAdapter.snapshot().annotationPublisher
        let records = try XCTUnwrap(recovered?.surfaces[surfaceId]?.fifo).map { entry in
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(entry.canonical.utf8))
                as? [String: Any])
        }
        XCTAssertEqual(records.map { $0["kind"] as? String }, ["live_delta", "frame_commit"])
        let delta = try XCTUnwrap(records.first?["payload"] as? [String: Any])
        XCTAssertEqual((delta["strokes"] as? [[String: Any]])?.first?["strokeId"] as? String,
                       stroke.strokeId)
        XCTAssertNil(recovered?.openFrame(surfaceId: surfaceId, paneId: paneId))
    }

    func testDirectCommitCrashWindowsCloseTheSameFrame() async throws {
        for directCommitDelivered in [false, true] {
            let defaults = isolatedUserDefaults()
            let stateURL = try locklessStateURL()
            let registry = try XCTUnwrap(URL(string: "ws://127.0.0.1:29999"))
            let first = SurfAceRuntime(
                userDefaults: defaults, locklessStateURL: stateURL,
                configuredRegistryURL: registry, annotationClientId: "client-ios-commit-window",
                enableFleetDiscovery: false, isolatedTestLoopback: true
            )
            await first.start()
            let registered = await first.registerSurfaceForScene(sceneKey: "commit-window")
            let surface = try XCTUnwrap(registered)
            let surfaceId = surface.surfaceId
            let paneId = try XCTUnwrap(surface.panes.first?.paneId)
            let adapter = try first.locklessAuthorityForLocalMutation()
            let image = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in
                UIColor.white.setFill()
                UIRectFill(CGRect(x: 0, y: 0, width: 2, height: 2))
            }.base64EncodedString()
            _ = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                _ = try outbox.beginFrame(
                    surfaceId: surfaceId, paneId: paneId,
                    contextKey: "content-commit-window", contentId: "content-commit-window",
                    contentType: "html", revision: 1, url: nil,
                    scrollOffset: .init(x: 0, y: 0),
                    viewport: .init(width: 2, height: 2, scale: 1), openedAt: 1, image: image
                )
                outbox.setFrameCommitRequested(surfaceId: surfaceId, paneId: paneId, requested: true)
                try outbox.stageDirectCommit(surfaceId: surfaceId, paneId: paneId, event: .init(
                    eventId: "ev_commit_window", payload: "{\"paneId\":\(paneId),\"contentId\":\"content-commit-window\",\"revision\":1,\"committedAt\":3}",
                    sentAt: 3, throughStrokeCount: 0
                ))
                try outbox.markDirectCommitAttempted(
                    surfaceId: surfaceId, paneId: paneId, eventId: "ev_commit_window"
                )
                if directCommitDelivered {
                    try outbox.markDirectCommitDelivered(
                        surfaceId: surfaceId, paneId: paneId, eventId: "ev_commit_window"
                    )
                }
            }
            await first.stop()
            let restarted = SurfAceRuntime(
                userDefaults: defaults, locklessStateURL: stateURL,
                configuredRegistryURL: registry, annotationClientId: "client-ios-commit-window",
                enableFleetDiscovery: false, isolatedTestLoopback: true
            )
            await restarted.start()
            let recoveredAdapter = try restarted.locklessAuthorityForLocalMutation()
            await restarted.awaitAnnotationRecovery()
            let recovered = await recoveredAdapter.snapshot().annotationPublisher
            let records = try XCTUnwrap(recovered?.surfaces[surfaceId]?.fifo).map { entry in
                try XCTUnwrap(JSONSerialization.jsonObject(with: Data(entry.canonical.utf8))
                    as? [String: Any])
            }
            XCTAssertEqual(records.map { $0["kind"] as? String }, ["frame_commit"])
            XCTAssertNil(recovered?.openFrame(surfaceId: surfaceId, paneId: paneId))
            await restarted.stop()
        }
    }

    func testFinalWindowCloseDoesNotRestoreTheClosedSurfaceIdentity() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(),
            locklessStateURL: try locklessStateURL()
        )
        await runtime.restoreLocklessAuthority(reason: "test_process_start")
        let registeredOriginal = await runtime.registerSurfaceForScene(sceneKey: "scene-zero-live")
        let original = try XCTUnwrap(registeredOriginal)
        let originalPaneIds = original.panes.map(\.paneId)

        await runtime.unregisterSurfaceForScene(sceneKey: "scene-zero-live")
        let closed = try await runtime.locklessReadinessSnapshot()
        XCTAssertTrue(closed.state.liveSurfaces.isEmpty)
        XCTAssertTrue(closed.state.surfaceTombstones.isEmpty)
        XCTAssertNil(closed.state.sceneSurfaceIds["scene-zero-live"])
        XCTAssertTrue(closed.state.terminalCloseRecords?.contains {
            $0.allocationKind == .surface && $0.surfaceId == original.surfaceId
        } == true)

        let registeredRestored = await runtime.registerSurfaceForScene(sceneKey: "scene-zero-live")
        let opened = try XCTUnwrap(registeredRestored)
        XCTAssertNotEqual(opened.surfaceId, original.surfaceId)
        XCTAssertEqual(opened.panes.map(\.paneId), originalPaneIds)
        let restoredState = try await runtime.locklessReadinessSnapshot()
        XCTAssertTrue(restoredState.state.surfaceTombstones.isEmpty)
    }

    func testLocklessSceneDisconnectDetachesProjectionAndKeepsLiveAuthorityForReconnect() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(),
            locklessStateURL: try locklessStateURL()
        )
        await runtime.restoreLocklessAuthority(reason: "test_process_start")
        let registered = await runtime.registerSurfaceForScene(sceneKey: "scene-involuntary-loss")
        let original = try XCTUnwrap(registered)
        let before = try await runtime.locklessReadinessSnapshot().state
        let originalMaterial = try XCTUnwrap(before.liveSurfaces[original.surfaceId])

        runtime.detachSurfaceForScene(sceneKey: "scene-involuntary-loss")

        XCTAssertTrue(runtime.surfaces.isEmpty)
        let detached = try await runtime.locklessReadinessSnapshot().state
        XCTAssertEqual(detached.liveSurfaces[original.surfaceId], originalMaterial)
        XCTAssertEqual(detached.sceneSurfaceIds["scene-involuntary-loss"], original.surfaceId)
        XCTAssertTrue(detached.surfaceTombstones.isEmpty)

        let registeredAgain = await runtime.registerSurfaceForScene(sceneKey: "scene-involuntary-loss")
        let reconnected = try XCTUnwrap(registeredAgain)
        XCTAssertEqual(reconnected.surfaceId, original.surfaceId)
        XCTAssertEqual(reconnected.windowLabel, original.windowLabel)
        XCTAssertEqual(reconnected.panes.map(\.paneId), original.panes.map(\.paneId))
        let restored = try await runtime.locklessReadinessSnapshot().state
        XCTAssertEqual(restored.liveSurfaces[original.surfaceId], originalMaterial)
        XCTAssertTrue(restored.surfaceTombstones.isEmpty)
    }

    func testDiscardingOneOfSeveralWindowSessionsFinalClosesOnlyThatWindow() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: try locklessStateURL(),
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await runtime.stop() }
        await runtime.start()
        let firstRegistered = await runtime.registerSurfaceForScene(sceneKey: "scene-explicit-one")
        let secondRegistered = await runtime.registerSurfaceForScene(sceneKey: "scene-remains-live")
        let first = try XCTUnwrap(firstRegistered)
        let second = try XCTUnwrap(secondRegistered)

        await runtime.finalizeDiscardedSceneSessions(["scene-explicit-one"])

        let state = try await runtime.locklessReadinessSnapshot().state
        XCTAssertNil(state.liveSurfaces[first.surfaceId])
        XCTAssertNotNil(state.liveSurfaces[second.surfaceId])
        XCTAssertTrue(state.surfaceTombstones.isEmpty)
        XCTAssertNil(state.sceneSurfaceIds["scene-explicit-one"])
        XCTAssertEqual(state.sceneSurfaceIds["scene-remains-live"], second.surfaceId)
    }

    func testDiscardingOnlyWindowSessionFinalClosesWindow() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: try locklessStateURL(),
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await runtime.stop() }
        await runtime.start()
        let registered = await runtime.registerSurfaceForScene(sceneKey: "scene-exit-only")
        let onlyWindow = try XCTUnwrap(registered)
        let surfaceId = onlyWindow.surfaceId
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let clientId = String(repeating: "a", count: 64)
        _ = try await adapter.commitLocalMutation(operation: "test.seed_discarded_scene_allocations") { state, _ in
            state.registryBinding = .init(
                allocatorId: "alloc_test", clientId: clientId, fleetId: "fleet-test"
            )
            try SurfAceLocklessTopologyOperations.applyWindowLabels(
                state: &state,
                assignments: [(surfaceId: surfaceId, windowLabel: "a")]
            )
            guard var surface = state.liveSurfaces[surfaceId],
                  var pane = surface.panes["1"] else {
                throw SurfAceLocklessAuthorityError.invalidState("test_discarded_scene_allocation")
            }
            surface.allocationGeneration = 30
            pane.paneLabel = 1
            pane.allocationGeneration = 41
            surface.panes["1"] = pane
            state.liveSurfaces[surfaceId] = surface
            return .object([:])
        }
        let before = try await adapter.snapshot()
        XCTAssertEqual(before.liveSurfaces[surfaceId]?.topologyRevision, 0)

        await runtime.finalizeDiscardedSceneSessions(["scene-exit-only"])

        let after = try await adapter.snapshot()
        XCTAssertNil(after.liveSurfaces[surfaceId])
        XCTAssertNil(after.sceneSurfaceIds["scene-exit-only"])
        XCTAssertTrue(after.surfaceTombstones.isEmpty)
        let closeRecords = try XCTUnwrap(after.terminalCloseRecords)
        XCTAssertEqual(closeRecords.count, 2)
        XCTAssertEqual(closeRecords.filter { $0.allocationKind == .surface }.count, 1)
        XCTAssertEqual(closeRecords.filter { $0.allocationKind == .pane }.count, 1)
        XCTAssertEqual(Set(closeRecords.map(\.surfaceId)), Set([surfaceId]))
        XCTAssertTrue(closeRecords.allSatisfy { $0.closeTopologyRevision == 1 })
        XCTAssertTrue(closeRecords.allSatisfy { $0.sourceTombstoneKind == .surface })

        let releaseIntents = try XCTUnwrap(after.allocationReleaseIntents)
        XCTAssertEqual(releaseIntents.count, 2)
        XCTAssertEqual(releaseIntents.filter { $0.allocationKind == .surface }.compactMap(\.windowLabel), ["a"])
        XCTAssertEqual(
            Set(releaseIntents.filter { $0.allocationKind == .pane }.map(\.surfaceId)),
            Set([surfaceId])
        )
        XCTAssertTrue(releaseIntents.allSatisfy { $0.closeTopologyRevision == 1 })
        XCTAssertTrue(releaseIntents.allSatisfy { $0.sourceTombstoneKind == .surface })
        XCTAssertTrue(releaseIntents.allSatisfy { $0.status == .pending })
    }

    func testProcessRestartRestoresLiveWindowHistoryAndDeliveredRecords() async throws {
        let stateURL = try locklessStateURL()
        let firstRuntime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL,
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await firstRuntime.stop() }
        await firstRuntime.start()
        let registered = await firstRuntime.registerSurfaceForScene(sceneKey: "scene-process-restart")
        let original = try XCTUnwrap(registered)
        let surfaceId = original.surfaceId
        let adapter = try firstRuntime.locklessAuthorityForLocalMutation()

        _ = try await adapter.commitLocalMutation(operation: "test.persist_surface_history") { state, _ in
            _ = try SurfAceLocklessContentOperations.set(
                state: &state,
                intent: .init(
                    content: .object(["html": .string("<p>first</p>")]),
                    contentId: "content-first", contentType: "html",
                    controllerProductName: nil, friendlyChatName: nil,
                    paneId: 1, surfaceId: surfaceId
                )
            )
            _ = try SurfAceLocklessContentOperations.set(
                state: &state,
                intent: .init(
                    content: .object(["html": .string("<p>second</p>")]),
                    contentId: "content-second", contentType: "html",
                    controllerProductName: nil, friendlyChatName: nil,
                    paneId: 1, surfaceId: surfaceId
                )
            )
            _ = try SurfAceLocklessConsumableOperations.appendCommittedRecord(
                in: &state,
                scopeId: "surface:\(surfaceId)",
                scopeKind: "surface",
                recordId: "record:process-restart-history",
                recordClass: .content,
                payload: .object(["contentId": .string("content-second")])
            )
            return .object(["surfaceId": .string(surfaceId)])
        }
        let beforeRestart = await adapter.snapshot()
        let originalMaterial = try XCTUnwrap(beforeRestart.liveSurfaces[surfaceId])
        let originalScope = try XCTUnwrap(beforeRestart.scopes["surface:\(surfaceId)"])
        XCTAssertTrue(originalScope.records.contains {
            $0.recordId == "record:process-restart-history" && $0.recordClass == .content
        })
        await firstRuntime.stop()

        let restartedRuntime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL,
            enableFleetDiscovery: false, isolatedTestLoopback: true
        )
        addTeardownBlock { await restartedRuntime.stop() }
        await restartedRuntime.start()
        let afterRestart = try await restartedRuntime.locklessReadinessSnapshot().state
        XCTAssertEqual(afterRestart.liveSurfaces[surfaceId], originalMaterial)
        XCTAssertEqual(afterRestart.scopes["surface:\(surfaceId)"], originalScope)
        let pane = try XCTUnwrap(afterRestart.liveSurfaces[surfaceId]?.panes["1"])
        XCTAssertEqual(pane.history.visible.contentId, "content-second")
        XCTAssertEqual(pane.history.back.compactMap(\.contentId), ["content-first"])

        let registeredAgain = await restartedRuntime.registerSurfaceForScene(sceneKey: "scene-process-restart")
        let restored = try XCTUnwrap(registeredAgain)
        XCTAssertEqual(restored.surfaceId, original.surfaceId)
        XCTAssertEqual(restored.windowLabel, original.windowLabel)
        XCTAssertEqual(restored.panes.map(\.paneId), original.panes.map(\.paneId))
    }

    func testLocklessProcessRestartRestoresLiveSceneIdentityAndAllocationGenerations() async throws {
        let stateURL = try locklessStateURL()
        let firstRuntime = SurfAceRuntime(userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL)
        await firstRuntime.restoreLocklessAuthority(reason: "test_process_start")
        let registeredOriginal = await firstRuntime.registerSurfaceForScene(sceneKey: "scene-restart")
        let original = try XCTUnwrap(registeredOriginal)
        let originalSurfaceId = original.surfaceId
        let originalPaneIds = original.panes.map(\.paneId)
        let firstAdapter = try firstRuntime.locklessAuthorityForLocalMutation()
        _ = try await firstAdapter.commitLocalMutation(operation: "test.record-allocation-generations") { state, _ in
            guard var surface = state.liveSurfaces[originalSurfaceId] else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            surface.allocationGeneration = 73
            for paneId in Array(surface.panes.keys) {
                surface.panes[paneId]?.allocationGeneration = 90 + (Int64(paneId) ?? 0)
            }
            state.liveSurfaces[originalSurfaceId] = surface
            return .object(["surfaceId": .string(originalSurfaceId)])
        }
        let beforeTermination = await firstAdapter.snapshot()
        let materialBeforeTermination = try XCTUnwrap(beforeTermination.liveSurfaces[original.surfaceId])
        firstRuntime.detachSurfaceForScene(sceneKey: "scene-restart")
        await firstRuntime.stop()

        let restartedRuntime = SurfAceRuntime(userDefaults: isolatedUserDefaults(),
                                              locklessStateURL: stateURL,
                                              enableFleetDiscovery: false,
                                              isolatedTestLoopback: true)
        addTeardownBlock { await restartedRuntime.stop() }
        XCTAssertFalse(restartedRuntime.isSceneAuthorityReady)
        await restartedRuntime.start()
        XCTAssertTrue(restartedRuntime.isSceneAuthorityReady)
        let readiness = try await restartedRuntime.locklessReadinessSnapshot()
        XCTAssertTrue(readiness.fullGenerationLoaded)
        XCTAssertTrue(readiness.readyForAdmission)
        XCTAssertEqual(readiness.state.liveSurfaces[original.surfaceId], materialBeforeTermination)
        XCTAssertTrue(readiness.state.surfaceTombstones.isEmpty)
        XCTAssertEqual(readiness.state.sceneSurfaceIds["scene-restart"], original.surfaceId)

        let registeredRestored = await restartedRuntime.registerSurfaceForScene(sceneKey: "scene-restart")
        let restored = try XCTUnwrap(registeredRestored)
        XCTAssertEqual(restored.surfaceId, original.surfaceId)
        XCTAssertEqual(restored.panes.map(\.paneId), originalPaneIds)
    }

    func testLocklessProcessRestartRecoversPendingTargetWorkWithoutLiveSceneBeforeAdmission() async throws {
        let stateURL = try locklessStateURL()
        let firstRuntime = SurfAceRuntime(userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL)
        await firstRuntime.restoreLocklessAuthority(reason: "test_process_start")
        let registeredSurface = await firstRuntime.registerSurfaceForScene(
            sceneKey: "scene-pending-target"
        )
        let surface = try XCTUnwrap(registeredSurface)
        let pane = try XCTUnwrap(surface.panes.first)
        let firstAdapter = try firstRuntime.locklessAuthorityForLocalMutation()
        _ = try await firstAdapter.admit(
            controllerInstanceId: "controller-target-recovery",
            controllerProductName: "surf-ace",
            connectionToken: "connection-target-recovery",
            projectionCapacityBytes: 8 * 1_024 * 1_024,
            protocolFeatures: [surfAceLocklessCapability],
            surfaceId: surface.surfaceId
        )
        _ = try await firstAdapter.commitTargetIntent(
            connectionToken: "connection-target-recovery",
            operationRequestId: "operation-target-recovery",
            targetRequestId: "target-request-recovery",
            surfaceId: surface.surfaceId,
            targetId: "target-recovery",
            targetEpoch: 1,
            request: .object([
                "paneId": .integer(Int64(pane.paneId)),
                "surfaceId": .string(surface.surfaceId),
                "targetHeader": .object([
                    "replaySemantics": .string("navigate"),
                    "requiredCapabilities": .array([.string("target.browser_url.v1")]),
                ]),
                "targetKind": .string("browser_url"),
                "targetPayload": .object(["url": .string("https://example.com")]),
            ])
        )

        let restartedRuntime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL
        )
        await restartedRuntime.restoreLocklessAuthority(reason: "test_pending_target_restart")
        let recovered = try await restartedRuntime.locklessReadinessSnapshot()
        XCTAssertTrue(recovered.readyForAdmission)
        XCTAssertTrue(recovered.targetWorkRecovered)
        XCTAssertTrue(recovered.state.targetApplyWorkItems.isEmpty)
        let identity = SurfAceLocklessTargetOperationIdentity(
            controllerInstanceId: "controller-target-recovery",
            operationRequestId: "operation-target-recovery"
        )
        let result = try XCTUnwrap(recovered.state.targetApplyResults[identity.storageKey])
        XCTAssertEqual(result.status, "failed")
        XCTAssertEqual(result.errorCode, "pane_lineage_missing")
        XCTAssertGreaterThan(result.consumableSequence, 0)

        let terminalRestart = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(), locklessStateURL: stateURL
        )
        await terminalRestart.restoreLocklessAuthority(reason: "test_terminal_target_restart")
        let terminal = try await terminalRestart.locklessReadinessSnapshot()
        XCTAssertEqual(terminal.state.targetApplyResults[identity.storageKey], result)
        XCTAssertTrue(terminal.state.targetApplyWorkItems.isEmpty)
    }

    func testLocalPaneFinalCloseCannotRestoreItsRemovedIdentity() async throws {
        let runtime = SurfAceRuntime(
            userDefaults: isolatedUserDefaults(),
            locklessStateURL: try locklessStateURL()
        )
        await runtime.restoreLocklessAuthority(reason: "test_process_start")
        let registeredSurface = await runtime.registerSurfaceForScene(sceneKey: "scene-pane-close")
        let surface = try XCTUnwrap(registeredSurface)
        let surfaceId = surface.surfaceId
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let split = try await adapter.commitLocalMutation(operation: "testing.pane.split") { state, _ in
            let result = try TestRegistryTopology.paneSplit(
                state: &state,
                surfaceId: surfaceId,
                paneId: 1,
                count: 2,
                direction: "horizontal",
                expectedTopologyRevision: state.liveSurfaces[surfaceId]?.topologyRevision ?? -1
            )
            return .integer(result.newPaneIds[0])
        }
        guard case .integer(let createdPaneId) = split.result else {
            return XCTFail("missing split pane identity")
        }

        let tombstoneId = try await runtime.closePaneLocally(
            surfaceId: surfaceId,
            paneId: Int(createdPaneId)
        )
        let closedState = try await runtime.locklessReadinessSnapshot()
        let closed = closedState.state.liveSurfaces[surfaceId]
        XCTAssertNil(closed?.panes[String(createdPaneId)])
        XCTAssertTrue(closed?.paneTombstones.isEmpty == true)
        XCTAssertTrue(closedState.state.terminalCloseRecords?.contains {
            $0.allocationKind == .pane && $0.paneId == Int64(createdPaneId)
                && $0.sourceTombstoneId == tombstoneId
        } == true)

        do {
            _ = try await runtime.restorePaneLocally(
                surfaceId: surfaceId,
                tombstoneId: tombstoneId,
                anchorPaneId: 1,
                direction: "vertical"
            )
            XCTFail("a final-closed pane must not restore")
        } catch { }
        let afterRejectedRestore = try await runtime.locklessReadinessSnapshot()
        XCTAssertEqual(afterRejectedRestore.state, closedState.state)
    }

    private func isolatedUserDefaults() -> UserDefaults {
        let suiteName = "SurfAceRenderAndAnnotationDiagnosticsTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func locklessStateURL() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("SurfAceLifecycleTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory.appendingPathComponent("authority-v1.json")
    }

    private func htmlApplyPayload(paneId: Int, revision: Int, title: String? = nil) -> [String: Any] {
        var payload: [String: Any] = [
            "content": ["html": "<p>Hello render</p>"],
            "contentId": "ct_1234abcd",
            "contentType": "html",
            "historyOwnerToken": "hot_test",
            "paneId": paneId,
            "revision": revision,
        ]
        if let title {
            payload["display"] = ["title": title]
        }
        return payload
    }

    private func imageApplyPayload(paneId: Int, revision: Int) -> [String: Any] {
        [
            "content": [
                "data": "iVBORw0KGgo=",
                "mediaType": "image/png",
            ],
            "contentId": "ct_1234abce",
            "contentType": "image",
            "historyOwnerToken": "hot_test",
            "paneId": paneId,
            "revision": revision,
        ]
    }

    private func contentScaleEntry(
        index: Int,
        contentType: SurfAceContentType,
        payload: SurfAceFramePayload
    ) -> SurfAcePaneEntry {
        .from(frame: SurfAceFrame(
            contentId: String(format: "ct_%08x", index + 1),
            revision: 1,
            contentType: contentType,
            payload: payload,
            reloadSource: nil,
            title: nil,
            scrollable: true,
            interactive: true
        ))
    }
}

@MainActor
private final class RecordingPaneBridge: SurfAcePaneBridging {
    var renderedEntries: [SurfAcePaneEntry] = []
    var renderCallEntries: [SurfAcePaneEntry?] = []
    var interactionStates: [(annotationMode: Bool, fingerDrawEnabled: Bool)] = []
    var contentScales: [CGFloat] = []
    var clearDrawingsCallCount = 0
    var annotationBackground: SurfAceSurfaceSnapshot?

    func render(entry: SurfAcePaneEntry?, restoreViewport: SurfAceViewport?) {
        renderCallEntries.append(entry)
        if let entry {
            renderedEntries.append(entry)
        }
    }

    func renderBrowserURL(entry: SurfAcePaneEntry) async -> SurfAceBrowserNavigationResult {
        SurfAceBrowserNavigationResult(errorMessage: nil, status: "applied", url: entry.url ?? "")
    }

    func setInteraction(annotationMode: Bool, fingerDrawEnabled: Bool) {
        interactionStates.append((annotationMode: annotationMode, fingerDrawEnabled: fingerDrawEnabled))
    }

    func setContentScale(_ scale: CGFloat) {
        contentScales.append(scale)
    }

    func restoreDrawing(from drawingData: Data, strokes: [SurfAceStroke]) -> Bool {
        true
    }

    func restoreDrawingStrokes(_ strokes: [SurfAceStroke]) -> Bool {
        true
    }

    func captureDrawingData() -> Data {
        Data()
    }

    func fetchSnapshot() async -> SurfAceSurfaceSnapshot? {
        nil
    }

    func fetchAnnotationBackgroundSnapshot() async -> SurfAceSurfaceSnapshot? {
        annotationBackground
    }

    func fetchSnapshotMetadata() async -> SurfAceSurfaceSnapshot? {
        nil
    }

    func applyHTMLPatch(_ patch: SurfAceFramePatchRequest) async -> SurfAceHTMLPatchResult {
        .failed("not implemented")
    }

    func removeDrawingStrokeIDs(_ strokeIDs: [String]) {}

    func clearDrawings() {
        clearDrawingsCallCount += 1
    }
}


private enum LegacySurfAceLocklessUIProjection {
    static func topologies(
        from state: SurfAceLocklessAuthorityState
    ) throws -> [String: SurfAcePersistedSurfaceTopology] {
        try state.validate()
        var values: [String: SurfAceLocklessJSON] = [:]
        for surface in state.liveSurfaces.values.sorted(by: { $0.surfaceId < $1.surfaceId }) {
            values[surface.surfaceId] = try surfaceTopology(surface)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try JSONDecoder().decode(
            [String: SurfAcePersistedSurfaceTopology].self,
            from: encoder.encode(SurfAceLocklessJSON.object(values))
        )
    }

    private static func surfaceTopology(
        _ surface: SurfAceLocklessSurfaceMaterial
    ) throws -> SurfAceLocklessJSON {
        let panes: [SurfAceLocklessJSON] = surface.panes.values
            .sorted { $0.paneId < $1.paneId }
            .map { pane in
                .object([
                    "annotationMode": .bool(pane.annotationMode),
                    "backStack": .array(pane.history.back.map(entry)),
                    "currentEntry": entry(pane.history.visible),
                    "currentTarget": pane.target ?? .null,
                    "forwardStack": .array(pane.history.forward.map(entry)),
                    "name": pane.name.map(SurfAceLocklessJSON.string) ?? .null,
                    "paneId": .integer(pane.paneId),
                    "paneLabel": .integer(pane.paneLabel),
                    "paneLineageId": .string(pane.paneLineageId),
                ])
            }
        return .object([
            "name": .string(surface.name),
            "paneLayout": try SurfAceLocklessTopologyCodec.persistedProjection(surface.topology),
            "panes": .array(panes),
            "windowLabel": .string(surface.windowLabel),
        ])
    }

    private static func entry(_ value: SurfAceLocklessHistoryEntry) -> SurfAceLocklessJSON {
        var object: [String: SurfAceLocklessJSON]
        if case .object(let content) = value.content {
            if content["payload"] != nil || value.contentType == nil {
                object = content
            } else {
                var payload = content
                payload["kind"] = value.contentType.map(SurfAceLocklessJSON.string)
                if let baseURL = payload.removeValue(forKey: "baseUrl") {
                    payload["baseURL"] = baseURL
                }
                object = [
                    "interactive": .bool(true),
                    "payload": .object(payload),
                    "scrollable": .bool(true),
                ]
            }
        } else {
            object = ["payload": value.content]
        }
        object["interactive"] = object["interactive"] ?? .bool(true)
        object["scrollable"] = object["scrollable"] ?? .bool(true)
        object["contentId"] = value.contentId.map(SurfAceLocklessJSON.string) ?? .null
        object["contentType"] = value.contentType.map(SurfAceLocklessJSON.string) ?? .null
        object["revision"] = .integer(value.revision)
        object["provenanceDisplayName"] = value.provenance.friendlyChatName.map(SurfAceLocklessJSON.string) ?? .null
        object["provenanceControllerProductName"] = value.provenance.controllerProductName.map(SurfAceLocklessJSON.string) ?? .null
        if case .object(let annotations) = value.annotations {
            object["drawingData"] = annotations["drawingData"] ?? .string("")
            object["strokesById"] = annotations["strokesById"] ?? .object([:])
        }
        return .object(object)
    }
}

// Rendering acceptance: real WebKit content in the production pane host, with
// the unmodified browser canvas as the reference. No registry or user panes.
@MainActor
final class SurfAceWebCanvasRenderingTests: XCTestCase {
    func testBrowserCanvasMatchesWebKit() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 900, height: 700)
        let controller = UIViewController()
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKey() }
        let host = SurfAceSurfaceHostView(frame: window.bounds)
        controller.view.addSubview(host)
        host.setContentScale(1 / 0.85)
        let web = try XCTUnwrap(host.subviews.compactMap { $0 as? WKWebView }.first)
        let reference = WKWebView(frame: window.bounds)
        let plain = "<!doctype html><html><head><meta name='viewport' content='width=device-width'></head><body><h1>Ordinary document</h1><p>Dark text with no author background.</p></body></html>"
        let dark = "<!doctype html><html><head><meta name='viewport' content='width=device-width'><style>:root { color-scheme: dark; }</style></head><body><h1>Dark canvas</h1><p>No author background.</p></body></html>"
        var pages: [(String, String, Bool)] = [("plain", plain, false), ("dark-scheme", dark, false)]
        if let url = ProcessInfo.processInfo.environment["SURF_ACE_CANVAS_STANDARD_SITE_URL"] {
            pages.append(("standard-site", url, true))
        }
        if let url = ProcessInfo.processInfo.environment["SURF_ACE_CANVAS_ACCEPTANCE_URL"] {
            pages.append(("sign-in", url, true))
        }
        for style in [UIUserInterfaceStyle.light, .dark] {
            window.overrideUserInterfaceStyle = style
            for (name, value, isURL) in pages {
                let label = "\(style == .dark ? "dark" : "light")-\(name)"
                reference.removeFromSuperview()
                host.isHidden = false
                let payload: SurfAceFramePayload = isURL ? .browserURL(url: value, allowedSnapshotFallback: nil, fallbackSnapshotTargetId: nil) : .html(html: value, baseURL: nil)
                let entry = isURL ? SurfAcePaneEntry.browserURL(targetId: label, targetEpoch: 1, url: value) : SurfAcePaneEntry.from(frame: SurfAceFrame(contentId: label, revision: 1,
                    contentType: .html, payload: payload,
                    reloadSource: nil, title: label, scrollable: true, interactive: true))
                if isURL {
                    let result = await host.renderBrowserURL(entry: entry)
                    XCTAssertEqual(result.status, "applied", "\(label): \(String(describing: result.errorMessage))")
                } else {
                    host.render(entry: entry, restoreViewport: nil)
                    _ = await host.fetchSnapshotMetadata()
                }
                try await Task.sleep(for: .seconds(2))
                let paneImage = try await web.takeSnapshot(configuration: nil)
                let paneAttachment = XCTAttachment(image: paneImage)
                paneAttachment.name = "pane-\(label)"; paneAttachment.lifetime = .keepAlways; add(paneAttachment)
                host.isHidden = true
                controller.view.addSubview(reference)
                if isURL { reference.load(URLRequest(url: try XCTUnwrap(URL(string: value)))) }
                else { reference.loadHTMLString(value, baseURL: nil) }
                for _ in 0..<100 {
                    try await Task.sleep(for: .milliseconds(100))
                    if !reference.isLoading, (try? await reference.evaluateJavaScript("document.readyState") as? String) == "complete" { break }
                }
                try await Task.sleep(for: .seconds(2))
                let referenceImage = try await reference.takeSnapshot(configuration: nil)
                let attachment = XCTAttachment(image: referenceImage)
                attachment.name = "browser-\(label)"; attachment.lifetime = .keepAlways; add(attachment)
                // The lower-right canvas is free of text in these documents.
                func canvasPixel(_ image: UIImage) throws -> [UInt8] {
                    let cg = try XCTUnwrap(image.cgImage)
                    var pixel = [UInt8](repeating: 0, count: 4)
                    let context = try XCTUnwrap(CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8,
                        bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                    context.translateBy(x: CGFloat(1 - cg.width), y: 0)
                    context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
                    return pixel
                }
                let actual = try canvasPixel(paneImage)
                XCTAssertEqual(actual, try canvasPixel(referenceImage), label)
                if name == "plain" { XCTAssertGreaterThan(actual[0], 240, label) }
                if name == "dark-scheme" { XCTAssertLessThan(actual[0], 60, label) }
            }
        }
        reference.removeFromSuperview()
        host.render(entry: nil, restoreViewport: nil)
        XCTAssertFalse(web.isOpaque, "idle retains its transparent presentation")
    }
}

// Incident reproduction through the production pane, using a loopback HTTP
// fixture that sends CSP frame-ancestors 'none' and X-Frame-Options: DENY.
@MainActor
final class SurfAceFrameAncestorsRenderingTests: XCTestCase {
    func testDocumentedCLIWebsitePath() async throws {
        // Skip before creating a runtime or mounting UI when the companion is absent.
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SURF_ACE_WEBSITE_CLI_PROOF"] == "1",
                         "Run scripts/run-website-cli-proof.py with the actual Rust CLI")
        let fixture = try FrameAncestorsHTTPFixture()
        let url = try await fixture.start() + "documented-cli"
        defer { fixture.stop() }
        let name = "SurfAceWebsiteCLI-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(name, isDirectory: true)
        let runtime = SurfAceRuntime(userDefaults: defaults,
            locklessStateURL: directory.appendingPathComponent("state.json"),
            configuredRegistryURL: URL(string: "ws://127.0.0.1:1/ws")!,
            annotationClientId: name, enableFleetDiscovery: false, isolatedTestLoopback: true)
        await runtime.start()
        addTeardownBlock { await runtime.stop() }
        addTeardownBlock {
            defaults.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
        let registered = await runtime.registerSurfaceForScene(sceneKey: name)
        let surface = try XCTUnwrap(registered)
        let pane = try XCTUnwrap(surface.panes.first)
        let controller = UIHostingController(rootView: SurfAceWindowView(runtime: runtime, surface: surface))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 1000, height: 800)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKey() }
        let completion = directory.appendingPathComponent("cli-result.json")
        let ready: [String: Any] = ["endpoint": "ws://127.0.0.1:\(runtime.serverPort)/ws",
            "surfaceId": surface.surfaceId, "paneId": pane.paneId,
            "url": url, "completionPath": completion.path]
        print("WEBSITE_CLI_READY " + String(decoding: try JSONSerialization.data(withJSONObject: ready), as: UTF8.self))
        let claim = completion.appendingPathExtension("claimed")
        for _ in 0..<30 {
            if FileManager.default.fileExists(atPath: claim.path) { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        try XCTSkipUnless(FileManager.default.fileExists(atPath: claim.path),
                         "Run scripts/run-website-cli-proof.py with the actual Rust CLI")
        for _ in 0..<300 {
            if FileManager.default.fileExists(atPath: completion.path) { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        let result = try Data(contentsOf: completion)
        let report = try XCTUnwrap(try JSONSerialization.jsonObject(with: result) as? [String: Any])
        XCTAssertEqual(report["ok"] as? Bool, true, String(decoding: result, as: UTF8.self))
        func findWeb(_ view: UIView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            return view.subviews.lazy.compactMap { findWeb($0) }.first
        }
        var rendered: WKWebView?
        for _ in 0..<100 {
            if let web = findWeb(controller.view),
               (try? await web.evaluateJavaScript("window.top === window && location.href === '\(url)' && document.getElementById('proof')?.textContent === 'Standard site loaded'") as? Bool) == true {
                rendered = web; break
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        let web = try XCTUnwrap(rendered, "Documented CLI request must display the protected site in the actual pane")
        let attachment = XCTAttachment(image: try await web.takeSnapshot(configuration: nil))
        attachment.name = "documented-cli-protected-site"; attachment.lifetime = .keepAlways
        add(attachment)
        print("WEBSITE_CLI_VISIBLE passed=true")
    }


    func testTopLevelNavigationAndFramedNegativeControl() async throws {
        let fixture = try FrameAncestorsHTTPFixture()
        let baseURL = try await fixture.start()
        defer { fixture.stop() }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 900, height: 700)
        let controller = UIViewController()
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKey() }
        let host = SurfAceSurfaceHostView(frame: window.bounds)
        controller.view.addSubview(host)
        let web = try XCTUnwrap(host.subviews.compactMap { $0 as? WKWebView }.first)
        defer {
            web.stopLoading()
            web.configuration.userContentController.removeAllScriptMessageHandlers()
            web.removeFromSuperview()
            host.removeFromSuperview()
        }
        for name in ["browser-url", "meta-refresh", "location-replace", "framed-negative-control"] {
            let url = baseURL + name
            let html: String?
            switch name {
            case "meta-refresh": html = "<meta http-equiv='refresh' content='0;url=\(url)'>"
            case "location-replace": html = "<script>location.replace('\(url)')</script>"
            case "framed-negative-control": html = "<iframe src='\(url)'></iframe>"
            default: html = nil
            }
            if let html {
                let frame = SurfAceFrame(contentId: name, revision: 1, contentType: .html,
                    payload: .html(html: html, baseURL: url), reloadSource: nil,
                    title: name, scrollable: true, interactive: true)
                host.render(entry: SurfAcePaneEntry.from(frame: frame), restoreViewport: nil)
            } else {
                let result = await host.renderBrowserURL(entry: .browserURL(targetId: name, targetEpoch: 1, url: url))
                XCTAssertEqual(result.status, "applied", String(describing: result.errorMessage))
            }
            var loaded = false
            for _ in 0..<100 {
                try await Task.sleep(for: .milliseconds(100))
                loaded = (try? await web.evaluateJavaScript("document.getElementById('proof')?.textContent === 'Standard site loaded' && window.top === window && location.href === '\(url)'") as? Bool) == true
                if loaded { break }
                if name == "framed-negative-control", !web.isLoading { break }
            }
            if name == "framed-negative-control" {
                try await Task.sleep(for: .seconds(1))
                let blocked = try await web.evaluateJavaScript("document.querySelector('iframe').contentDocument?.getElementById('proof') == null") as? Bool
                XCTAssertEqual(blocked, true)
                XCTAssertFalse(loaded)
            } else {
                XCTAssertTrue(loaded, name)
            }
            let attachment = XCTAttachment(image: try await web.takeSnapshot(configuration: nil))
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
            print("FRAME_ANCESTORS_PROOF \(name) loaded=\(loaded)")
        }
    }
}

// A real HTTP response is necessary: frame-ancestors in a meta tag does not
// exercise the browser's response-header enforcement.
private final class FrameAncestorsHTTPFixture: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "frame-ancestors-fixture")

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> String {
        listener.newConnectionHandler = { connection in
            connection.start(queue: self.queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, error in
                guard error == nil else { connection.cancel(); return }
                let body = "<!doctype html><title>Unframed site</title><h1 id='proof'>Standard site loaded</h1>"
                let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Security-Policy: frame-ancestors 'none'\r\nX-Frame-Options: DENY\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n" + body
                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        return try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    self.listener.stateUpdateHandler = nil
                    continuation.resume(returning: "http://localhost:\(self.listener.port!.rawValue)/")
                case .failed(let error):
                    self.listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel(); listener.newConnectionHandler = nil }
}
