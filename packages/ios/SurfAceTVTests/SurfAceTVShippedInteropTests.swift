import Darwin
import Observation
import SwiftUI
import UIKit
import XCTest
@testable import SurfAce

/// Optional qualification against a disposable fleet and the shipped CLI.
@MainActor
final class SurfAceTVShippedInteropTests: XCTestCase {
    func testShippedCLIAndFleetPreserveNativeContentHistoryAndIdentity() async throws {
        guard let address = ProcessInfo.processInfo.environment["SURF_ACE_TEST_ALLOCATOR"],
              let service = URL(string: address), service.scheme == "ws",
              service.host == "127.0.0.1", service.port != nil,
              service.user == nil, service.password == nil else {
            throw XCTSkip("requires an explicitly supplied disposable loopback fleet and shipped CLI companion")
        }
        continueAfterFailure = false
        let name = "SurfAceTVInterop-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let runtime = SurfAceRuntime(userDefaults: defaults,
            locklessStateURL: directory.appendingPathComponent("state.json"),
            configuredRegistryURL: service, isolatedTestLoopback: true)
        addTeardownBlock {
            await runtime.stop()
            UserDefaults(suiteName: name)?.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
        await runtime.start()
        let location = await runtime.checkOutboundFleetURL(service.absoluteString)
        let selected = try XCTUnwrap(location)
        runtime.chooseOutboundFleet(url: selected.url, expectedFleet: selected.fleetId)
        let registered = await runtime.registerSurfaceForScene(sceneKey: name)
        let surface = try XCTUnwrap(registered)
        let original = try XCTUnwrap(surface.panes.first)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let surfaceID = surface.surfaceId
        let originalID = Int64(original.paneId)
        try await adapter.outboundEdit { state in
            _ = try SurfAceLocklessContentOperations.set(state: &state, intent: .init(
                content: .object(["markdown": .string("Retain the original pane")]),
                contentId: "retained-\(UUID())", contentType: "markdown", controllerProductName: nil,
                friendlyChatName: nil, paneId: originalID, surfaceId: surfaceID))
        }
        await runtime.restoreLocklessAuthority(reason: "tv_interop_fixture")
        let mount = try TVTestMount(UIHostingController(rootView: SurfAceTVRoot(runtime: runtime)))
        defer { mount.close() }

        let confirmation = expectation(description: "Display confirmed its inventory with the disposable fleet")
        Self.observeConfirmation(surface, expectation: confirmation)
        await fulfillment(of: [confirmation], timeout: 240)
        let initial = await adapter.snapshot()
        let membership = try XCTUnwrap(initial.outbound?.current)
        XCTAssertEqual(membership.binding.fleetId, selected.fleetId)
        let originalSurface = try XCTUnwrap(initial.liveSurfaces[surface.surfaceId])
        let originalMaterial = try XCTUnwrap(originalSurface.panes[String(original.paneId)])
        let refs = try XCTUnwrap(initial.outbound?.windows[surface.surfaceId])
        let originalRef = try XCTUnwrap(refs.panes[originalMaterial.paneLineageId])
        let initialName = try XCTUnwrap(membership.name(for: originalRef))
        let initialLabel = try XCTUnwrap(initialName.paneLabel)

        let png = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 160)).pngData { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 80, height: 160))
        }
        let bounds = CGRect(x: 0, y: 0, width: 300, height: 400)
        let pdf = UIGraphicsPDFRenderer(bounds: bounds).pdfData { context in
            for color in [UIColor.red, UIColor.blue] {
                context.beginPage()
                color.setFill()
                context.cgContext.fill(bounds)
            }
        }
        try png.write(to: directory.appendingPathComponent("sample.png"))
        try pdf.write(to: directory.appendingPathComponent("sample.pdf"))
        try Data("# Native Markdown".utf8).write(to: directory.appendingPathComponent("sample.md"))

        let completion = directory.appendingPathComponent("result.json")
        let available = expectation(description: "Shipped CLI companion returned its fleet results")
        let descriptor = open(directory.path, O_EVTONLY)
        XCTAssertGreaterThanOrEqual(descriptor, 0)
        guard descriptor >= 0 else { throw POSIXError(.ENOENT) }
        let files = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: .write, queue: .main)
        files.setCancelHandler { close(descriptor) }
        files.setEventHandler {
            if FileManager.default.fileExists(atPath: completion.path) { available.fulfill() }
        }
        files.resume()
        defer { files.cancel() }

        let ready: [String: Any] = ["serviceURL": address, "paneLabel": initialLabel,
            "completionPath": completion.path, "fleetId": membership.binding.fleetId]
        let line = "TV_INTEROP_READY " + String(decoding: try JSONSerialization.data(withJSONObject: ready), as: UTF8.self)
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
        await fulfillment(of: [available], timeout: 240)
        let bytes = try Data(contentsOf: completion)
        let attachment = XCTAttachment(data: bytes, uniformTypeIdentifier: "public.json")
        attachment.name = "shipped-cli-fleet-results"
        attachment.lifetime = .keepAlways
        add(attachment)
        let report = try JSONDecoder().decode(CompanionReport.self, from: bytes)
        guard report.ok else { throw SurfAceFleetError("test_failed", report.error ?? "CLI companion failed") }
        XCTAssertEqual(report.refusedCode, "unsupported_content_kind")
        let accepted = try XCTUnwrap(report.entryIDs)
        XCTAssertEqual(accepted.count, 3)

        let final = await adapter.snapshot()
        let finalSurface = try XCTUnwrap(final.liveSurfaces[surface.surfaceId])
        XCTAssertEqual(final.outbound?.current?.binding, membership.binding)
        XCTAssertEqual(final.outbound?.current?.name(for: originalRef), initialName)
        XCTAssertEqual(finalSurface.topologyRevision, originalSurface.topologyRevision + 1)
        XCTAssertEqual(finalSurface.panes[String(original.paneId)]?.history, originalMaterial.history)
        XCTAssertEqual(finalSurface.panes[String(original.paneId)]?.paneLineageId, originalMaterial.paneLineageId)
        let added = try XCTUnwrap(finalSurface.panes.values.first { $0.paneLineageId != originalMaterial.paneLineageId })
        let history = (added.history.back + [added.history.visible]).filter { $0.contentId != nil }
        XCTAssertEqual(history.map(\.historyEntryId), accepted)
        XCTAssertEqual(history.compactMap(\.contentType), ["image", "markdown", "pdf"])
        XCTAssertTrue(added.history.forward.isEmpty)

        mount.window.layoutIfNeeded()
        let pane = try XCTUnwrap(surface.panes.first { $0.paneId == Int(added.paneId) })
        let view = try XCTUnwrap(pane.retainedHostView)
        let first = await view.fetchSnapshot()
        view.changePage(1)
        let second = await view.fetchSnapshot()
        let firstPNG = try XCTUnwrap(first?.imageBase64)
        let secondPNG = try XCTUnwrap(second?.imageBase64)
        XCTAssertNotEqual(firstPNG, secondPNG, "The shipped CLI PDF renders both native pages")

        await runtime.stop()
        let restarted = SurfAceRuntime(userDefaults: defaults,
            locklessStateURL: directory.appendingPathComponent("state.json"),
            configuredRegistryURL: service, isolatedTestLoopback: true)
        addTeardownBlock { await restarted.stop() }
        await restarted.start()
        restarted.chooseOutboundFleet(url: selected.url, expectedFleet: selected.fleetId)
        let restoredModel = await restarted.registerSurfaceForScene(sceneKey: name)
        let restoredSurface = try XCTUnwrap(restoredModel)
        let reconfirmed = expectation(description: "Restart confirms the same fleet enrollment")
        Self.observeConfirmation(restoredSurface, expectation: reconfirmed)
        await fulfillment(of: [reconfirmed], timeout: 240)
        let restored = await (try restarted.locklessAuthorityForLocalMutation()).snapshot()
        XCTAssertEqual(restoredSurface.surfaceId, surface.surfaceId)
        XCTAssertEqual(restored.outbound?.current?.binding, membership.binding)
        XCTAssertEqual(restored.outbound?.current?.name(for: originalRef), initialName)
        XCTAssertEqual(restored.liveSurfaces[surface.surfaceId]?.panes.mapValues(\.history),
                       finalSurface.panes.mapValues(\.history))
    }

    private static func observeConfirmation(_ surface: SurfAceSurfaceModel, expectation: XCTestExpectation) {
        if surface.connectionBarState == .connected {
            expectation.fulfill()
        } else {
            withObservationTracking { _ = surface.connectionBarState } onChange: {
                Task { @MainActor in SurfAceTVShippedInteropTests.observeConfirmation(surface, expectation: expectation) }
            }
        }
    }

    private struct CompanionReport: Decodable {
        let ok: Bool
        let error: String?
        let entryIDs: [String]?
        let refusedCode: String?
    }
}
