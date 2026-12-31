import CryptoKit
import Foundation
import UIKit
import SwiftUI
import WebKit
import XCTest
@testable import SurfAce

@MainActor
final class SurfAceLocklessWebSocketIntegrationTests: XCTestCase {
    func testOutboundShowReachesMountedVisiblePixels() async throws {
        let fleet = try await startTestFleet()
        let runtime = try makeOutboundTestRuntime(location: fleet.location)
        let surface = try await openOutboundTestSurface(runtime)
        let pane = try XCTUnwrap(surface.panes.first)
        let mounted = try SurfAceMountedTestPane(runtime: runtime, surface: surface)
        defer { mounted.close() }
        let web = try XCTUnwrap(mounted.webView)
        try await fleet.waitForDisplay(in: self)
        var history: [SurfAceLocklessJSON] = []
        for index in 0..<4 {
            let result = try await fleet.show(path: "/history-\(index)", in: self)
            history.append(try XCTUnwrap(result.fields["entryId"]))
        }
        let result = try await fleet.show(path: "/paint", in: self)
        let entryId = try XCTUnwrap(result.fields["entryId"]?.fleetString)
        let image: UIImage = try await eventually("mounted WebKit paints the commanded page") {
            guard pane.currentEntry.contentId == entryId else { return nil }
            return await mounted.paintedFixture(title: "Surf Ace /paint")
        }
        XCTAssertTrue(mounted.webView === web, "HTML and history stay in the mounted native viewer")
        XCTAssertEqual(pane.currentEntry.contentId, entryId)
        let inspection = try await fleet.invoke("history", in: self)
        let entries = try XCTUnwrap(inspection.fields["history"]?.fleetArray)
        XCTAssertEqual(entries.compactMap { $0.fleetObject?["entryId"] }, history + [.string(entryId)])
        let attachment = XCTAttachment(image: image)
        attachment.name = "outbound-show-mounted-visible"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testSevenPaneInventoryAndTargetedMutationPreserveOtherPanesAndReceipt() async throws {
        let fleet = try await startTestFleet()
        let runtime = try makeOutboundTestRuntime(location: fleet.location)
        let surface = try await openOutboundTestSurface(runtime)
        try await fleet.waitForDisplay(in: self)
        let state = try runtime.locklessAuthorityForLocalMutation()
        let initial = try await fleet.invoke("inspect", in: self)
        _ = try await fleet.invoke("split", args: [
            "count": .integer(7), "direction": .string("vertical"),
            "expectedTopologyRevision": try XCTUnwrap(initial.fields["topologyRevision"]),
            "expectedInventoryRevision": try XCTUnwrap(initial.fields["inventoryRevision"]),
        ], in: self)
        try await fleet.waitForDisplay(paneCount: 7, in: self)
        let originalNames = fleet.targets
        for index in 0..<7 {
            _ = try await fleet.show(path: "/before-\(index)", pane: index, in: self)
        }
        let before = await state.snapshot()
        let publicationCount = fleet.inventories.count
        let target = try XCTUnwrap(originalNames.last)
        let old = try XCTUnwrap(before.liveSurfaces[surface.surfaceId])
        let outbound = try XCTUnwrap(before.outbound)
        let member = try XCTUnwrap(outbound.current)
        let localWindow = try XCTUnwrap(outbound.windows[surface.surfaceId])
        XCTAssertEqual(member.name(for: localWindow.ref)?.assignment,
                       SurfAceFleetAssignment(id: target.windowId, generation: target.windowGeneration))
        let targetedLineage = try XCTUnwrap(localWindow.panes.first { _, ref in
            member.name(for: ref)?.assignment == SurfAceFleetAssignment(id: target.paneId,
                                                                         generation: target.paneGeneration)
        }?.key)
        let key = try XCTUnwrap(old.panes.first { $0.value.paneLineageId == targetedLineage }?.key)
        let predecessor = try XCTUnwrap(old.panes[key]?.history.visible)
        let requestId = UUID().uuidString
        let result = try await fleet.show(path: "/new", pane: 6, requestId: requestId, in: self)
        let entry = try XCTUnwrap(result.fields["entryId"]?.fleetString)
        XCTAssertNotEqual(entry, predecessor.contentId)
        let duplicate = try await fleet.invoke("show", args: ["kind": .string("url"), "url": .string(fleet.page("/new"))],
                                               target: target, requestId: requestId, in: self)
        let replay = try await fleet.invoke("show", args: ["kind": .string("url"), "url": .string(fleet.page("/new"))],
                                            target: target, requestId: requestId, type: "status", in: self)
        XCTAssertEqual(duplicate.fields["entryId"]?.fleetString, entry)
        XCTAssertEqual(replay.fields["entryId"]?.fleetString, entry)
        XCTAssertEqual(fleet.targets, originalNames)
        XCTAssertEqual(fleet.inventories.count, publicationCount, "content and reads do not publish topology")
        let after = await state.snapshot()
        let updated = try XCTUnwrap(after.liveSurfaces[surface.surfaceId])
        XCTAssertEqual(updated.panes[key]?.history.visible.contentId, entry)
        XCTAssertEqual(updated.panes[key]?.history.back.last, predecessor)
        XCTAssertEqual(old.panes.filter { $0.key != key }.count, 6)
        XCTAssertEqual(updated.panes.filter { $0.key != key }, old.panes.filter { $0.key != key })
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        XCTAssertEqual(try encoder.encode(before.outbound?.annotationOutbox),
                       try encoder.encode(after.outbound?.annotationOutbox))
    }

    func testDistinctControllerReceiptsAndStaleTargetDoNotChangeAnotherPane() async throws {
        let fleet = try await startTestFleet()
        let runtime = try makeOutboundTestRuntime(location: fleet.location)
        let surface = try await openOutboundTestSurface(runtime)
        try await fleet.waitForDisplay(in: self)
        let inspect = try await fleet.invoke("inspect", in: self)
        _ = try await fleet.invoke("split", args: [
            "count": .integer(2), "direction": .string("horizontal"),
            "expectedTopologyRevision": try XCTUnwrap(inspect.fields["topologyRevision"]),
            "expectedInventoryRevision": try XCTUnwrap(inspect.fields["inventoryRevision"]),
        ], in: self)
        try await fleet.waitForDisplay(paneCount: 2, in: self)
        let first = fleet.targets[0], second = fleet.targets[1]
        let requestId = UUID().uuidString
        let firstArgs: SurfAceFleetFields = ["kind": .string("url"), "url": .string(fleet.page("/first"))]
        let secondArgs: SurfAceFleetFields = ["kind": .string("url"), "url": .string(fleet.page("/second"))]
        let one = try await fleet.invoke("show", args: firstArgs, target: first, requestId: requestId,
                                         controllerId: "fixture-first", in: self)
        let two = try await fleet.invoke("show", args: secondArgs, target: second, requestId: requestId,
                                         controllerId: "fixture-second", in: self)
        XCTAssertNotEqual(one.fields["entryId"], two.fields["entryId"])
        let replay = try await fleet.invoke("show", args: firstArgs, target: first, requestId: requestId,
                                           controllerId: "fixture-first", in: self)
        XCTAssertEqual(replay.fields["entryId"], one.fields["entryId"])
        let stale = SurfAceFleetTarget(fleetId: first.fleetId, installationId: first.installationId,
            windowId: first.windowId, windowGeneration: first.windowGeneration, paneId: first.paneId,
            paneGeneration: first.paneGeneration + 1)
        let refused = try await fleet.invoke("show", args: secondArgs, target: stale, expectsFailure: true, in: self)
        XCTAssertEqual(refused.fields["code"], .string("stale_target"))
        let begin = try XCTUnwrap(surface.panes.first)
        let end = try XCTUnwrap(surface.panes.last)
        XCTAssertEqual(begin.currentEntry.contentId, one.fields["entryId"]?.fleetString)
        XCTAssertEqual(end.currentEntry.contentId, two.fields["entryId"]?.fleetString)
        let history = try await fleet.invoke("history", target: first, in: self)
        XCTAssertEqual(history.fields["history"]?.fleetArray?.compactMap { $0.fleetObject?["entryId"] },
                       [try XCTUnwrap(one.fields["entryId"])])
    }

    func testMountedPixelSamplerRejectsWrongOrAbsentContent() throws {
        let green: [UInt8] = [20, 220, 80, 255]
        let red: [UInt8] = [220, 20, 80, 255]
        func image(background: [UInt8], center: [UInt8]) throws -> CGImage {
            // Padded source rows ensure the sample is an image coordinate, not a byte-count assumption.
            var bytes = [UInt8](repeating: 0, count: 3 * 16)
            for y in 0..<3 {
                for x in 0..<3 {
                    let offset = y * 16 + x * 4
                    bytes.replaceSubrange(offset..<(offset + 4), with: x == 1 && y == 1 ? center : background)
                }
            }
            let provider = try XCTUnwrap(CGDataProvider(data: Data(bytes) as CFData))
            return try XCTUnwrap(CGImage(width: 3, height: 3, bitsPerComponent: 8, bitsPerPixel: 32,
                bytesPerRow: 16, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue
                    | CGBitmapInfo.byteOrder32Big.rawValue), provider: provider, decode: nil,
                shouldInterpolate: false, intent: .defaultIntent))
        }
        XCTAssertTrue(SurfAceMountedTestPane.hasExpectedVisiblePixel(in: try image(background: red, center: green)))
        XCTAssertFalse(SurfAceMountedTestPane.hasExpectedVisiblePixel(in: try image(background: green, center: red)))
        XCTAssertFalse(SurfAceMountedTestPane.hasExpectedVisiblePixel(in: try image(background: green, center: [0, 0, 0, 0])))
        XCTAssertFalse(SurfAceMountedTestPane.hasExpectedVisiblePixel(in: nil))
    }

    func testForegroundRestoreInTestHostDoesNotPublishBonjour() async throws {
        XCTAssertEqual(ProcessInfo.processInfo.environment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"], "1")
        let suiteName = "SurfAceIsolatedForeground-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let stateURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(suiteName).json")
        var createdServices = 0
        var observeForegroundCompletion = false
        let foregroundHandled = expectation(description: "isolated foreground notification handled")
        let publisher = SurfAceBonjourPublisher(
            serviceFactory: { _, port in
                createdServices += 1
                return SurfAceNoNetworkTestService(port: port)
            },
            permissionPromptTrigger: {},
            diagnosticLog: { _ in }
        )
        let runtime = SurfAceRuntime(
            userDefaults: defaults,
            locklessStateURL: stateURL,
            enableFleetDiscovery: false, isolatedTestLoopback: true, bonjourPublisher: publisher,
            foregroundCompletion: {
                if observeForegroundCompletion { foregroundHandled.fulfill() }
            }
        )
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: stateURL)
        }
        addTeardownBlock { await runtime.stop() }

        await runtime.start()
        observeForegroundCompletion = true
        NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        await fulfillment(of: [foregroundHandled], timeout: 2)
        XCTAssertEqual(createdServices, 0)
    }

}

@MainActor
final class SurfAceOutboundDrawingRecoveryTests: XCTestCase {
    func testDoneHeldLocalFailurePreservesAuthorityAndHistory() async throws {
        try await assertDoneLocalFailure(storageFault: false)
    }

    func testDoneActualStoreWriteFailurePreservesModeHistoryAndAuthority() async throws {
        try await assertDoneLocalFailure(storageFault: true)
    }

    func testHeldDoneBlocksOutboundShowThenPreservesSavedDrawingAfterReplacement() async throws {
        let fleet = try await startTestFleet()
        // Keep the first delta unacknowledged so Done's frame cannot race the durable readback.
        fleet.holdAnnotationAppends = true
        let gate = SurfAceAnnotationDoneMutationGate(failAfterRelease: false)
        addTeardownBlock { await gate.release() }
        let installation = try makeOutboundTestInstallation()
        let runtime = installation.runtime(location: fleet.location,
            annotationModeMutationPreparation: { enabled in try await gate.prepare(enabled: enabled) })
        let surface = try await openOutboundTestSurface(runtime)
        let pane = try XCTUnwrap(surface.panes.first)
        let mounted = try SurfAceMountedTestPane(runtime: runtime, surface: surface)
        defer { mounted.close() }
        try await fleet.waitForDisplay(in: self)
        let initial = try await fleet.show(path: "/paint", in: self)
        _ = try await eventually("first entry is available to Draw") {
            guard mounted.webView?.title == "Surf Ace /paint", pane.geometrySnapshot != nil,
                  let snapshot = await pane.bridge?.fetchAnnotationBackgroundSnapshot(),
                  snapshot.imageBase64 != nil else { return nil as Bool? }
            return true
        }
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: true, fingerDrawEnabled: true)
        await runtime.awaitAnnotationModeTransition(surfaceId: surface.surfaceId, paneId: pane.paneId)
        XCTAssertTrue(pane.annotationMode)
        let stroke = SurfAceStroke(strokeId: "held-done-stroke", points: [
            .init(x: 10, y: 20, pressure: 0.5, timestamp: 1_000),
            .init(x: 12, y: 24, pressure: 0.7, timestamp: 1_010),
        ], tool: "pencil")
        runtime.handleNewStrokes(surfaceId: surface.surfaceId, paneId: pane.paneId,
                                 strokes: [stroke], drawingData: Data())
        await runtime.awaitAnnotationStrokeCapture(surfaceId: surface.surfaceId, paneId: pane.paneId)
        _ = try await eventually("the fleet holds the first delta receipt") {
            fleet.heldAnnotationAppends.first
        }
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let originalState = await adapter.snapshot()
        let paneRef = try XCTUnwrap(originalState.outbound?.windows[surface.surfaceId]?.panes[pane.paneLineageId])
        let draft = try XCTUnwrap(originalState.outbound?.drawingDrafts?[paneRef])
        XCTAssertEqual(draft.strokes.map(\.strokeId), [stroke.strokeId])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let originalEntry = try encoder.encode(pane.currentEntry)
        let originalHistory = try encoder.encode(pane.backStack)

        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: false, fingerDrawEnabled: false)
        let held = expectation(description: "Done waits before writing its original annotation mode")
        Task { await gate.waitUntilHeld(); held.fulfill() }
        await fulfillment(of: [held], timeout: 10)
        // Step 1 keeps the drawing lock until Done has durably committed.
        let refused = try await fleet.invoke("show", args: [
            "kind": .string("url"), "url": .string(fleet.page("/replacement")),
        ], expectsFailure: true, in: self)
        XCTAssertEqual(refused.fields["code"], .string("annotation_mode_active"))
        XCTAssertEqual(pane.toast, "Finish annotation (Done) to navigate")
        XCTAssertTrue(pane.annotationMode)
        XCTAssertTrue(pane.annotationDonePending)
        XCTAssertEqual(try encoder.encode(pane.currentEntry), originalEntry)
        XCTAssertEqual(try encoder.encode(pane.backStack), originalHistory)
        let heldState = await adapter.snapshot()
        XCTAssertEqual(heldState.outbound?.drawingDrafts?[paneRef], draft)
        XCTAssertEqual(try encoder.encode(heldState.liveSurfaces), try encoder.encode(originalState.liveSurfaces))

        await gate.release()
        await runtime.awaitAnnotationModeTransition(surfaceId: surface.surfaceId, paneId: pane.paneId)
        XCTAssertFalse(pane.annotationMode)
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertNil(pane.annotationDoneError)
        XCTAssertEqual(pane.currentEntry.contentId, initial.fields["entryId"]?.fleetString)
        let savedStroke = try XCTUnwrap(pane.currentEntry.strokesById[stroke.strokeId])
        XCTAssertEqual(savedStroke.strokeId, stroke.strokeId)
        XCTAssertEqual(savedStroke.points, stroke.points)
        let saved = try XCTUnwrap(SurfAceLocklessGenerationStore(stateURL: installation.stateURL).load())
        let outbound = try XCTUnwrap(saved.outbound)
        let reference = try XCTUnwrap(outbound.annotationReferences?[draft.entryId])
        XCTAssertEqual(reference.frameId, draft.frameId)
        var queued = outbound.annotationOutbox
        while let earlier = queued.nextPending(fleetId: fleet.fleetId),
              earlier.record.kind == "live_delta" {
            queued.recordAcceptance(fleetId: fleet.fleetId, sourceEventId: earlier.record.sourceEventId,
                                    cursor: .init(epoch: "inspection", sequence: earlier.record.sourceSequence))
        }
        let completed = try XCTUnwrap(queued.nextPending(fleetId: fleet.fleetId))
        XCTAssertEqual(completed.record.kind, "frame_commit")
        XCTAssertEqual(completed.record.sourceEventId, reference.eventId)
        XCTAssertEqual(completed.record.entryId, draft.entryId)
        XCTAssertEqual(completed.record.frame?.frameId, draft.frameId)
        XCTAssertEqual(completed.record.frame?.strokes.map(\.strokeId), [stroke.strokeId])
        XCTAssertFalse(try XCTUnwrap(completed.bytes).isEmpty)
        XCTAssertNil(outbound.drawingDrafts?[paneRef])
        XCTAssertEqual(saved.liveSurfaces[surface.surfaceId]?.panes[String(pane.paneId)]?.annotationMode, false)

        // Only a later Show may replace the entry. Done must not stamp its status onto it.
        let replacement = try await fleet.show(path: "/replacement", in: self)
        XCTAssertEqual(pane.currentEntry.contentId, replacement.fields["entryId"]?.fleetString)
        let before = pane.annotationDeliveryStatus
        await runtime.awaitAnnotationModeTransition(surfaceId: surface.surfaceId, paneId: pane.paneId)
        XCTAssertTrue(surface.panes.first === pane, "projection reuses the pane model")
        XCTAssertEqual(pane.currentEntry.contentId, replacement.fields["entryId"]?.fleetString)
        XCTAssertEqual(pane.annotationDeliveryStatus, before)
        XCTAssertNotEqual(pane.annotationDeliveryStatus, "Saved on device")
        XCTAssertEqual(pane.backStack.last?.contentId, initial.fields["entryId"]?.fleetString)
        let historicalStroke = try XCTUnwrap(pane.backStack.last?.strokesById[stroke.strokeId])
        XCTAssertEqual(historicalStroke.strokeId, stroke.strokeId)
        XCTAssertEqual(historicalStroke.points, stroke.points)

    }

    private func assertDoneLocalFailure(storageFault: Bool) async throws {
        let fleet = try await startTestFleet()
        let gate = SurfAceAnnotationDoneMutationGate(failAfterRelease: !storageFault)
        addTeardownBlock { await gate.release() }
        let installation = try makeOutboundTestInstallation()
        let runtime = installation.runtime(location: fleet.location,
            annotationModeMutationPreparation: { enabled in try await gate.prepare(enabled: enabled) })
        let stateURL = installation.stateURL
        let surface = try await openOutboundTestSurface(runtime)
        let pane = try XCTUnwrap(surface.panes.first)
        let mounted = try SurfAceMountedTestPane(runtime: runtime, surface: surface)
        defer { mounted.close() }
        try await fleet.waitForDisplay(in: self)
        _ = try await fleet.show(path: "/first", in: self)
        let result = try await fleet.show(path: "/paint", in: self)
        let entryId = try XCTUnwrap(result.fields["entryId"]?.fleetString)
        _ = try await eventually("WebKit has loaded the drawing background") {
            guard pane.currentEntry.contentId == entryId, pane.geometrySnapshot != nil,
                  mounted.webView?.title == "Surf Ace /paint",
                  let snapshot = await pane.bridge?.fetchAnnotationBackgroundSnapshot(),
                  snapshot.imageBase64 != nil else { return nil as Bool? }
            return true
        }
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: true, fingerDrawEnabled: true)
        await runtime.awaitAnnotationModeTransition(surfaceId: surface.surfaceId, paneId: pane.paneId)
        XCTAssertTrue(pane.annotationMode)
        XCTAssertFalse(pane.backStack.isEmpty)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let before = try encoder.encode(await adapter.snapshot().liveSurfaces)
        let history = try encoder.encode(pane.currentEntry)
        let previousHistory = try encoder.encode(pane.backStack)
        let lineage = pane.paneLineageId
        let instance = pane.paneInstanceId
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: false, fingerDrawEnabled: false)
        XCTAssertTrue(pane.annotationDonePending)
        let held = expectation(description: "Done entered the durable mutation")
        Task { await gate.waitUntilHeld(); held.fulfill() }
        await fulfillment(of: [held], timeout: 10)
        let saved = try Data(contentsOf: stateURL)
        let storage = stateURL.deletingLastPathComponent()
        let backup = storage.appendingPathExtension("preserved")
        if storageFault {
            try FileManager.default.moveItem(at: storage, to: backup)
            try Data("write failure".utf8).write(to: storage)
        }
        defer {
            if storageFault {
                try? FileManager.default.removeItem(at: storage)
                try? FileManager.default.moveItem(at: backup, to: storage)
            }
        }
        let generation = pane.annotationDoneGeneration
        runtime.setAnnotationMode(surfaceId: surface.surfaceId, paneId: pane.paneId, enabled: false, fingerDrawEnabled: false)
        XCTAssertEqual(pane.annotationDoneGeneration, generation)
        pane.annotationDoneWaitExpired(generation: generation)
        XCTAssertFalse(pane.annotationDoneSpinning)
        XCTAssertTrue(pane.annotationDonePending)
        await gate.release()
        await runtime.awaitAnnotationModeTransition(surfaceId: surface.surfaceId, paneId: pane.paneId)
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertFalse(pane.annotationDoneSpinning)
        XCTAssertTrue(pane.annotationMode)
        XCTAssertNotNil(pane.annotationDoneError)
        XCTAssertEqual(try encoder.encode(pane.currentEntry), history)
        XCTAssertEqual(try encoder.encode(pane.backStack), previousHistory)
        XCTAssertEqual(pane.paneLineageId, lineage)
        XCTAssertEqual(pane.paneInstanceId, instance)
        let after = try encoder.encode(await adapter.snapshot().liveSurfaces)
        XCTAssertEqual(after, before)
        let attempts = await gate.attemptCount()
        XCTAssertEqual(attempts, 1)
        XCTAssertEqual(try Data(contentsOf: storageFault
            ? backup.appendingPathComponent(stateURL.lastPathComponent) : stateURL), saved)
    }


}

private final class SurfAceNoNetworkTestService: NetService {
    init(port: Int) {
        super.init(domain: "local.", type: "_surf-ace._tcp.", name: "isolated-test", port: Int32(port))
    }

    override func publish(options: NetService.Options = []) {}
    override func stop() {}
}

private actor SurfAceAnnotationDoneMutationGate {
    private enum Injected: Error { case storageUnavailable }
    private let gate = SurfAceTestReleaseGate()
    private var held = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var attempts = 0
    private let failAfterRelease: Bool
    init(failAfterRelease: Bool = true) { self.failAfterRelease = failAfterRelease }
    func prepare(enabled: Bool) async throws {
        guard !enabled else { return }
        attempts += 1
        held = true
        let pending = waiters; waiters.removeAll()
        pending.forEach { $0.resume() }
        await gate.wait()
        if failAfterRelease { throw Injected.storageUnavailable }
    }
    func waitUntilHeld() async {
        if held { return }
        await withCheckedContinuation { waiters.append($0) }
    }
    func release() async { await gate.openGate() }
    func attemptCount() -> Int { attempts }
}


private actor SurfAceTestReleaseGate {
    private var open = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        guard !open else { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func openGate() {
        open = true
        let ready = waiters
        waiters.removeAll()
        ready.forEach { $0.resume() }
    }
}

@MainActor
struct SurfAceOutboundTestInstallation {
    let defaults: UserDefaults
    let stateURL: URL
    let identity: SurfAceIdentity

    func runtime(location: URL? = nil, enableFleetDiscovery: Bool = true,
                 fleetDiscoveryFixture: SurfAceFleetDiscoveryFixture? = nil,
                 annotationModeMutationPreparation: (@Sendable (Bool) async throws -> Void)? = nil) -> SurfAceRuntime {
        SurfAceRuntime(userDefaults: defaults, locklessStateURL: stateURL, configuredRegistryURL: location,
            enableFleetDiscovery: enableFleetDiscovery,
            fleetDiscoveryFixture: fleetDiscoveryFixture ?? .endpoints(location.map { [$0] } ?? []),
            isolatedTestLoopback: true, isolatedTestIdentity: identity,
            annotationModeMutationPreparation: annotationModeMutationPreparation)
    }
}

@MainActor
extension XCTestCase {
    func startTestFleet(fleetId: String = UUID().uuidString.lowercased()) async throws -> SurfAceTestFleet {
        let fleet = SurfAceTestFleet(fleetId: fleetId)
        try await fleet.start()
        addTeardownBlock { await fleet.stop() }
        return fleet
    }

    func makeOutboundTestInstallation() throws -> SurfAceOutboundTestInstallation {
        let suite = "SurfAceOutboundTest-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(suite, isDirectory: true)
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: directory)
        }
        let key = Curve25519.Signing.PrivateKey()
        let publicKey = key.publicKey.rawRepresentation
        let fingerprint = SHA256.hash(data: publicKey).prefix(4).map { String(format: "%02x", $0) }.joined()
        let identity = SurfAceIdentity(privateKey: key, publicKeyRaw: publicKey, fingerprint: fingerprint)
        return SurfAceOutboundTestInstallation(defaults: defaults,
            stateURL: directory.appendingPathComponent("authority.json"), identity: identity)
    }

    func makeOutboundTestRuntime(location: URL) throws -> SurfAceRuntime {
        try makeOutboundTestInstallation().runtime(location: location)
    }

    func openOutboundTestSurface(_ runtime: SurfAceRuntime, sceneKey: String = UUID().uuidString) async throws
        -> SurfAceSurfaceModel {
        await runtime.start()
        addTeardownBlock { await runtime.stop() }
        let surface = await runtime.registerSurfaceForScene(sceneKey: sceneKey)
        return try XCTUnwrap(surface)
    }

    func eventually<T>(_ description: String, _ observed: @MainActor () async throws -> T?) async throws -> T {
        let deadline = ContinuousClock.now + .seconds(15)
        repeat {
            if let value = try await observed() { return value }
            try await Task.sleep(for: .milliseconds(20))
        } while ContinuousClock.now < deadline
        return try XCTUnwrap(nil as T?, description)
    }
}

@MainActor
final class SurfAceMountedTestPane {
    private let window: UIWindow
    private weak var previousWindow: UIWindow?
    private let host: UIHostingController<SurfAceWindowView>

    init(runtime: SurfAceRuntime, surface: SurfAceSurfaceModel) throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        previousWindow = scene.windows.first(where: \.isKeyWindow)
        host = UIHostingController(rootView: SurfAceWindowView(runtime: runtime, surface: surface))
        window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.frame = window.bounds
        host.view.layoutIfNeeded()
    }

    var webView: WKWebView? {
        func find(_ view: UIView) -> WKWebView? {
            (view as? WKWebView) ?? view.subviews.lazy.compactMap(find).first
        }
        return find(host.view)
    }

    func paintedFixture(title: String) async -> UIImage? {
        guard window.isKeyWindow, !window.isHidden, window.windowScene?.activationState == .foregroundActive,
              let web = webView, web.title == title,
              let snapshot = try? await web.takeSnapshot(configuration: nil),
              Self.hasExpectedVisiblePixel(in: snapshot.cgImage) else { return nil }
        return snapshot
    }

    static func hasExpectedVisiblePixel(in image: CGImage?) -> Bool {
        guard let image,
              let context = CGContext(data: nil, width: image.width, height: image.height,
                bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
        else { return false }
        // Preserve image pixels instead of reducing the entire snapshot to one pixel.
        context.setBlendMode(.copy)
        context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(image.width), height: CGFloat(image.height)))
        return withExtendedLifetime(context) {
            guard let data = context.data else { return false }
            let offset = (image.height / 2) * context.bytesPerRow + (image.width / 2) * 4
            let pixel = data.assumingMemoryBound(to: UInt8.self).advanced(by: offset)
            return pixel[3] > 240 && pixel[1] > 180 && pixel[0] < 80 && pixel[2] < 130
        }
    }

    func close() {
        window.isHidden = true
        window.rootViewController = nil
        previousWindow?.makeKey()
    }
}

// This server is the fleet peer in the test. The application opens the only display connection.
@MainActor
final class SurfAceTestFleet {
    private let server = SurfAceHTTPServer()
    private var display: SurfAceWebSocket?
    private var assigned: [SurfAceFleetTarget] = []
    private var replies: [String: SurfAceFleetMessage] = [:]
    private var knownAssignments: [String: SurfAceFleetAssignment] = [:]
    private var nextID: Int64 = 1
    private var confirmedDisplayHello = 0
    private var port: UInt16 = 0
    private var failure: Error?

    let fleetId: String
    let installationId = "1"
    private(set) var inventories: [SurfAceFleetInventory] = []
    private(set) var displayHellos: [SurfAceFleetMessage] = []
    private(set) var agentHelloCount = 0
    private(set) var targets: [SurfAceFleetTarget] = []
    // Opt-in receipt loss for local durability journeys; other tests still reject unexpected traffic.
    var holdAnnotationAppends = false
    private(set) var heldAnnotationAppends: [SurfAceFleetMessage] = []

    init(fleetId: String) { self.fleetId = fleetId }

    var location: URL { URL(string: "ws://127.0.0.1:\(port)/ws")! }
    func page(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    func start() async throws {
        port = try await server.startIsolatedLoopbackForTesting(
            httpHandler: { request in
                let html = """
                    <!doctype html><title>Surf Ace \(request.path)</title>
                    <style>html, body { margin: 0; width: 100%; height: 100%; background: rgb(20, 220, 80); }</style>
                    <p id="proof">Standard site loaded</p>
                    """
                return HTTPServerResponse(statusCode: 200, headers: [
                    "Content-Type": "text/html; charset=utf-8",
                    "Content-Security-Policy": "frame-ancestors 'none'",
                    "X-Frame-Options": "DENY",
                ], body: Data(html.utf8))
            },
            webSocketHandler: { [self] socket in await serve(socket) }
        )
    }

    func stop() async { await server.stop() }
    func disconnectDisplay() async { await display?.close() }

    func waitForDisplay(paneCount: Int = 1, in test: XCTestCase) async throws {
        _ = try await test.eventually("display joins and confirms \(paneCount) pane(s)") {
            if let failure = self.failure { throw failure }
            return self.display != nil && self.targets.count == paneCount ? true : nil
        }
    }

    func waitForRejoin(after helloCount: Int, target: SurfAceFleetTarget, in test: XCTestCase) async throws {
        _ = try await test.eventually("new display session confirms the saved target") {
            if let failure = self.failure { throw failure }
            return self.confirmedDisplayHello > helloCount && self.targets == [target] ? true : nil
        }
    }

    func show(path: String, pane: Int = 0, requestId: String = UUID().uuidString, in test: XCTestCase) async throws
        -> SurfAceFleetMessage {
        let target = try XCTUnwrap(targets.indices.contains(pane) ? targets[pane] : nil)
        return try await invoke("show", args: ["kind": .string("url"), "url": .string(page(path))],
                                target: target, requestId: requestId, in: test)
    }

    func invoke(_ action: String, args: SurfAceFleetFields = [:], target: SurfAceFleetTarget? = nil,
                requestId: String = UUID().uuidString, type: String = "invoke", controllerId: String = "unsigned-ipad-test",
                expectsFailure: Bool = false, in test: XCTestCase)
        async throws -> SurfAceFleetMessage {
        let socket = try XCTUnwrap(display)
        let destination = try XCTUnwrap(target ?? targets.first)
        let id = UUID().uuidString
        try await send(SurfAceFleetMessage(type, id: id, fields: [
            "requestId": .string(requestId), "controllerId": .string(controllerId),
            "target": try .fleetEncode(destination), "action": .string(action), "args": .object(args),
        ]), on: socket)
        let result = try await test.eventually("fleet receives \(action) response") {
            if let failure = self.failure { throw failure }
            return self.replies.removeValue(forKey: id)
        }
        try result.require("result")
        XCTAssertEqual(result.fields["state"] == .string("failed"), expectsFailure, "\(result.fields)")
        return result
    }

    private func send(_ message: SurfAceFleetMessage, on socket: SurfAceWebSocket) async throws {
        try await socket.send(text: String(decoding: try message.encoded(), as: UTF8.self))
    }

    private func serve(_ socket: SurfAceWebSocket) async {
        var role: String?
        var displayHello: Int?
        var connectionTargets: [SurfAceFleetTarget] = []
        defer {
            if display === socket {
                targets = []
                display = nil
            }
        }
        while true {
            let frame: SurfAceWebSocket.Message?
            do { frame = try await socket.receive() } catch { return }
            guard let frame, case .text(let text) = frame else { return }
            do {
                let message = try SurfAceFleetMessage(data: Data(text.utf8))
                let id = try XCTUnwrap(message.id)
                switch message.type {
                case "hello":
                    XCTAssertNil(role, "each connection opens with one hello")
                    role = message.fields["role"]?.fleetString
                    XCTAssertTrue(role == "agent" || role == "display")
                    if role == "display" {
                        displayHellos.append(message)
                        displayHello = displayHellos.count
                    } else if role == "agent" {
                        agentHelloCount += 1
                    }
                    try await send(SurfAceFleetMessage("welcome", id: id, fields: [
                        "fleetId": .string(fleetId), "installationId": .string(installationId),
                        "sessionId": .string(UUID().uuidString), "highestRef": .string("0"),
                    ]), on: socket)
                case "announce":
                    XCTAssertEqual(role, "display")
                    let inventory = try SurfAceLocklessJSON.object(message.fields).fleetDecode(SurfAceFleetInventory.self)
                    inventories.append(inventory)
                    connectionTargets = []
                    let windows = inventory.windows.map { window -> SurfAceLocklessJSON in
                        let named = assignment(window.ref, prefix: "w")
                        return .object(["ref": .string(window.ref), "windowId": .string(named.id),
                            "windowLabel": .string(String(UnicodeScalar(96 + Int(named.generation))!)),
                            "windowGeneration": .integer(named.generation), "panes": .array(window.panes.map { pane in
                                let name = assignment(pane.ref, prefix: "p")
                                connectionTargets.append(.init(fleetId: fleetId, installationId: installationId,
                                    windowId: named.id, windowGeneration: named.generation,
                                    paneId: name.id, paneGeneration: name.generation))
                                return .object(["ref": .string(pane.ref), "paneId": .string(name.id),
                                    "paneLabel": .integer(name.generation), "paneGeneration": .integer(name.generation)])
                            })])
                    }
                    try await send(SurfAceFleetMessage("assign", id: id, fields: [
                        "revision": .integer(inventory.revision), "windows": .array(windows),
                        "released": .array(inventory.releases.map { .object(["ref": .string($0.ref)]) }),
                    ]), on: socket)
                case "confirm":
                    XCTAssertEqual(role, "display")
                    let revision = try XCTUnwrap(message.fields["revision"]?.fleetInteger)
                    XCTAssertEqual(revision, inventories.last?.revision)
                    try await send(SurfAceFleetMessage("confirmed", id: id, fields: ["revision": .integer(revision)]), on: socket)
                    confirmedDisplayHello = try XCTUnwrap(displayHello)
                    targets = connectionTargets
                    display = socket
                case "result":
                    replies[id] = message
                case "annotation.append" where holdAnnotationAppends:
                    // Keep serving Show/confirm traffic without acknowledging or draining the outbox.
                    heldAnnotationAppends.append(message)
                default:
                    XCTFail("Unexpected fixture fleet message \(message.type)")
                    throw SurfAceFleetError("invalid_message", "Unexpected fixture fleet message")
                }
            } catch {
                failure = error
                await socket.close()
                return
            }
        }
    }

    private func assignment(_ ref: String, prefix: String) -> SurfAceFleetAssignment {
        if let existing = knownAssignments[ref] { return existing }
        let value = SurfAceFleetAssignment(id: "\(prefix)\(nextID)", generation: nextID)
        nextID += 1
        knownAssignments[ref] = value
        return value
    }
}
