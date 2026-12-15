import CryptoKit
import Network
import UIKit
import XCTest
@testable import SurfAce

@MainActor
final class SurfAceTVRuntimeTests: XCTestCase {
    @MainActor
    private struct Fixture {
        let runtime: SurfAceRuntime
        let surface: SurfAceSurfaceModel
        let pane: SurfAcePaneModel
        let adapter: SurfAceLocklessRuntimeAdapter
        let view: SurfAceTVPaneView
        let peer: TVFleetPeer
        let target: SurfAceFleetTarget

        func command(_ action: String, _ args: SurfAceFleetFields = [:],
                     file: (Data, String)? = nil) async throws -> SurfAceFleetFields {
            try await peer.invoke(action, args: args, target: target, file: file)
        }
    }

    private func fixture() async throws -> Fixture {
        let name = "SurfAceTVRuntime-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        let runtime = SurfAceRuntime(userDefaults: defaults,
            locklessStateURL: directory.appendingPathComponent("state.json"),
            enableFleetDiscovery: false, isolatedTestLoopback: true)
        let peer = try await TVFleetPeer()
        addTeardownBlock {
            await peer.stop()
            await runtime.stop()
            UserDefaults(suiteName: name)?.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
        await runtime.start()
        let registered = await runtime.registerSurfaceForScene(sceneKey: name)
        let surface = try XCTUnwrap(registered)
        let pane = try XCTUnwrap(surface.panes.first)
        let controller = UIViewController()
        let mount = try TVTestMount(controller)
        let view = SurfAceTVPaneView(frame: controller.view.bounds)
        controller.view.addSubview(view)
        pane.retainedHostView = view
        runtime.attachPaneBridge(surfaceId: surface.surfaceId, paneId: pane.paneId, bridge: view)
        runtime.updateViewport(surfaceId: surface.surfaceId, size: view.bounds.size, scale: mount.window.screen.scale)
        runtime.updatePaneGeometrySnapshot(surfaceId: surface.surfaceId, paneId: pane.paneId,
            paneFrame: view.frame, contentViewport: view.frame, splitSpacing: 0)
        addTeardownBlock { await mount.close() }

        // Seed a witnessed assignment at the display boundary. The peer sends
        // actual fleet commands and file parts over a private loopback socket.
        let binding = SurfAceFleetBinding(fleetId: "test-fleet", installationId: "test-display")
        try await runtime.selectOutboundFleet(binding.fleetId, deliberately: false)
        try await runtime.saveOutboundEnrollment(binding, location: peer.url, highestRef: 0)
        let inventory = try await runtime.outboundAnnouncement(for: binding)
        let window = try XCTUnwrap(inventory.windows.first)
        let paneRef = try XCTUnwrap(window.panes.first?.ref)
        let fields: SurfAceFleetFields = [
            "revision": .integer(inventory.revision), "released": .array([]),
            "windows": .array([.object([
                "ref": .string(window.ref), "windowId": .string("w1"), "windowLabel": .string("a"),
                "windowGeneration": .integer(1), "panes": .array([.object([
                    "ref": .string(paneRef), "paneId": .string("p2"),
                    "paneLabel": .integer(1), "paneGeneration": .integer(2),
                ])]),
            ])]),
        ]
        try await runtime.applyOutboundAssignment(
            try SurfAceLocklessJSON.object(fields).fleetDecode(SurfAceFleetAssignmentReply.self),
            binding: binding, session: "test-session")
        try await runtime.confirmOutboundInventory(inventory.revision, binding: binding)
        try await peer.connect(runtime)
        let target = SurfAceFleetTarget(fleetId: binding.fleetId, installationId: binding.installationId,
            windowId: "w1", windowGeneration: 1, paneId: "p2", paneGeneration: 2)
        return Fixture(runtime: runtime, surface: surface, pane: pane,
                       adapter: try runtime.locklessAuthorityForLocalMutation(), view: view, peer: peer, target: target)
    }

    func testUnsupportedFleetContentPreservesAcceptedImageAndAnnotations() async throws {
        let f = try await fixture()
        let accepted = try await f.command("show", ["kind": .string("image")], file: (testImage(), "image/png"))
        XCTAssertEqual(accepted["state"], .string("committed"))
        try await annotate(f, id: "saved-stroke")
        let before = await f.adapter.snapshot()
        let screenshot = await f.view.fetchSnapshot()
        let capture = try XCTUnwrap(screenshot?.imageBase64)
        for kind in ["html", "url", "canvas", "video"] {
            let refusal = try await f.command("show", ["kind": .string(kind)])
            XCTAssertEqual(refusal["state"], .string("failed"))
            XCTAssertEqual(refusal["code"], .string("unsupported_content_kind"))
        }
        let captured = await f.view.fetchSnapshot()
        XCTAssertEqual(captured?.imageBase64, capture)
        let after = await f.adapter.snapshot()
        XCTAssertEqual(after.liveSurfaces[f.surface.surfaceId]?.panes, before.liveSurfaces[f.surface.surfaceId]?.panes)
        XCTAssertTrue(f.pane.annotationMode)
        XCTAssertNotNil(f.pane.currentEntry.strokesById["saved-stroke"])
    }

    func testEveryAcceptedFleetTypeStagesDoneInDurableOutbox() async throws {
        let f = try await fixture()
        let examples = [
            ("image", testImage(), "image/png"), ("markdown", Data("# Document\n\n**Readable**".utf8), "text/markdown"),
            ("pdf", testPDF(), "application/pdf"),
        ]
        for (kind, bytes, mediaType) in examples {
            let reply = try await f.command("show", ["kind": .string(kind)], file: (bytes, mediaType))
            XCTAssertEqual(reply["state"], .string("committed"))
            let entry = try XCTUnwrap(reply["entryId"]?.fleetString)
            let id = "stroke-\(kind)"
            try await annotate(f, id: id)
            XCTAssertTrue(f.pane.annotationMode)
            XCTAssertNotNil(f.pane.currentEntry.strokesById[id])
            let drawing = await f.adapter.snapshot()
            XCTAssertTrue(drawing.outbound?.drawingDrafts?.values.contains { $0.entryId == entry } == true)
            f.runtime.setAnnotationMode(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId,
                                        enabled: false, fingerDrawEnabled: false, source: "remote_done")
            await f.runtime.awaitAnnotationModeTransition(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId)
            await f.runtime.awaitAnnotationCommit(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId)
            let saved = await f.adapter.snapshot()
            XCTAssertNotNil(saved.outbound?.annotationReferences?[entry], "Done preserves a durable journal reference")
            XCTAssertFalse(f.pane.annotationMode)
            XCTAssertNotNil(f.pane.currentEntry.strokesById[id])
        }
    }

    func testResizePreviewDoesNotMutateAndConfirmCommitsOncePreservingContent() async throws {
        let f = try await fixture()
        let show = try await f.command("show", ["kind": .string("markdown")], file: (Data("Retain me".utf8), "text/markdown"))
        XCTAssertEqual(show["state"], .string("committed"))
        let inspected = try await f.command("inspect")
        let topology = try XCTUnwrap(inspected["topologyRevision"])
        let split = try await f.command("split", ["expectedTopologyRevision": topology,
                                                 "direction": .string("horizontal"), "count": .integer(2)])
        XCTAssertEqual(split["state"], .string("committed"))
        let surfaceID = f.surface.surfaceId
        let before = await f.adapter.snapshot()
        let material = try XCTUnwrap(before.liveSurfaces[surfaceID])
        let sibling = try XCTUnwrap(f.surface.panes.first { $0.paneId != f.pane.paneId })
        var preview = SurfAceTVArrangement(original: f.surface.paneLayout, expectedRevision: material.topologyRevision,
                                           paneId: f.pane.paneId, targetPaneId: sibling.paneId)
        preview.action = .resize
        preview.fraction = 0.7
        _ = preview.preview
        let during = await f.adapter.snapshot()
        XCTAssertEqual(during.liveSurfaces[surfaceID], material)
        try await f.runtime.confirmTVArrangement(surfaceId: surfaceID, preview: preview)
        let after = await f.adapter.snapshot()
        XCTAssertEqual(after.liveSurfaces[surfaceID]?.topologyRevision, material.topologyRevision + 1)
        XCTAssertEqual(after.liveSurfaces[surfaceID]?.panes, material.panes)
        XCTAssertNotEqual(after.liveSurfaces[surfaceID]?.topology, material.topology)
    }

    func testNativeHistoryRestoresIdenticalEntries() async throws {
        let f = try await fixture()
        let args: SurfAceFleetFields = ["kind": .string("markdown")]
        let first = try await f.command("show", args, file: (Data("# First".utf8), "text/markdown"))
        let second = try await f.command("show", args, file: (Data("# Second".utf8), "text/markdown"))
        let revision = try XCTUnwrap(second["contentRevision"])
        let back = try await f.command("history.move", ["expectedContentRevision": revision, "direction": .string("back")])
        XCTAssertEqual(back["entryId"], first["entryId"])
        XCTAssertTrue(f.view.visibleText.contains("First"))
        let forward = try await f.command("history.move", [
            "expectedContentRevision": try XCTUnwrap(back["contentRevision"]), "direction": .string("forward"),
        ])
        XCTAssertEqual(forward["entryId"], second["entryId"])
        XCTAssertTrue(f.view.visibleText.contains("Second"))
    }

    func testExplicitLocalWindowCloseRetiresOnlyThatWindowAndItsPanes() async throws {
        let f = try await fixture()
        let result = try await f.command("show", ["kind": .string("markdown")],
                                         file: (Data("Retained surface".utf8), "text/markdown"))
        XCTAssertEqual(result["state"], .string("committed"))
        let key = "second-\(UUID())"
        let opened = await f.runtime.registerSurfaceForScene(sceneKey: key)
        let sibling = try XCTUnwrap(opened)
        let before = await f.adapter.snapshot()
        let refs = try XCTUnwrap(before.outbound?.windows[sibling.surfaceId])
        XCTAssertEqual(f.runtime.surfaces.count, 2)

        await f.runtime.unregisterSurfaceForScene(sceneKey: key)
        let after = await f.adapter.snapshot()
        XCTAssertEqual(f.runtime.surfaces.map(\.surfaceId), [f.surface.surfaceId])
        XCTAssertEqual(after.liveSurfaces[f.surface.surfaceId]?.panes, before.liveSurfaces[f.surface.surfaceId]?.panes)
        XCTAssertNil(after.liveSurfaces[sibling.surfaceId])
        XCTAssertFalse(after.surfaceTombstones.contains { $0.surface.surfaceId == sibling.surfaceId })
        let announced = try await f.runtime.outboundAnnouncement(for: .init(
            fleetId: f.target.fleetId, installationId: f.target.installationId))
        XCTAssertTrue(Set([refs.ref] + Array(refs.panes.values)).isSubset(of: Set(announced.releases.map(\.ref))))
        XCTAssertTrue(f.view.visibleText.contains("Retained surface"))
    }

    func testRestoredTerminalAppendKeepsANSIOrderAndContentIdentity() async throws {
        let f = try await fixture()
        let surfaceID = f.surface.surfaceId
        let paneID = Int64(f.pane.paneId)
        let contentID = UUID().uuidString
        let initial = try await f.adapter.outboundEdit { state in
            try SurfAceLocklessContentOperations.set(state: &state, intent: .init(
                content: .object(["lines": .array([.string("First")]), "scrollback": .integer(200)]),
                contentId: contentID, contentType: "terminal", controllerProductName: nil,
                friendlyChatName: nil, paneId: paneID, surfaceId: surfaceID))
        }
        let appended = try await f.adapter.outboundEdit { state in
            try SurfAceLocklessContentOperations.append(state: &state, surfaceId: surfaceID, paneId: paneID,
                contentId: contentID, expectedRevision: initial.currentRevision, lines: ["\u{001B}[31mSecond red\u{001B}[0m", "Third"])
        }
        await f.runtime.restoreLocklessAuthority(reason: "terminal_fixture")
        XCTAssertEqual(appended.contentId, initial.contentId)
        XCTAssertGreaterThan(appended.currentRevision, initial.currentRevision)
        XCTAssertEqual(f.pane.currentEntry.contentId, contentID)
        XCTAssertEqual(f.view.visibleText, "First\nSecond red\nThird")
    }

    private func annotate(_ f: Fixture, id: String) async throws {
        f.view.layoutIfNeeded()
        f.runtime.setAnnotationMode(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId,
                                    enabled: true, fingerDrawEnabled: false, source: "remote")
        await f.runtime.awaitAnnotationModeTransition(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId)
        let mark = SurfAceStroke(strokeId: id, points: [
            .init(x: 20, y: 30, pressure: nil, timestamp: 1000),
            .init(x: 70, y: 80, pressure: nil, timestamp: 1001)], tool: "pen")
        _ = f.view.restoreDrawingStrokes(f.view.strokes + [mark])
        f.runtime.handleNewStrokes(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId,
                                   strokes: [mark], drawingData: f.view.captureDrawingData())
        await f.runtime.awaitAnnotationStrokeCapture(surfaceId: f.surface.surfaceId, paneId: f.pane.paneId)
    }

    private func testImage() -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 40, height: 80)).pngData { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 80))
        }
    }

    private func testPDF() -> Data {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)
        return UIGraphicsPDFRenderer(bounds: bounds).pdfData { context in
            context.beginPage()
            UIColor.blue.setFill()
            context.cgContext.fill(bounds)
        }
    }
}

@MainActor
private final class TVFleetPeer {
    private let listener: NWListener
    private let connections: AsyncStream<NWConnection>
    private let queue: DispatchQueue
    private var socket: NWConnection?
    private var display: SurfAceFleetConnection?
    private var dispatch: Task<Void, Never>?
    let url: URL

    init() async throws {
        let queue = DispatchQueue(label: "tvOS test fleet")
        self.queue = queue
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        options.setClientRequestHandler(queue) { _, _ in
            .init(status: .accept, subprotocol: nil, additionalHeaders: nil)
        }
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        let (connections, handoffs) = AsyncStream<NWConnection>.makeStream()
        self.connections = connections
        listener.newConnectionHandler = { connection in handoffs.yield(connection) }
        let states = AsyncStream<NWListener.State> { events in
            listener.stateUpdateHandler = { state in events.yield(state) }
        }
        listener.start(queue: queue)
        var iterator = states.makeAsyncIterator()
        while let state = await iterator.next() {
            switch state {
            case .ready:
                let port = try XCTUnwrap(listener.port?.rawValue)
                url = try XCTUnwrap(URL(string: "ws://127.0.0.1:\(port)/ws"))
                listener.stateUpdateHandler = nil
                return
            case .failed(let error): throw error
            case .cancelled: throw CancellationError()
            default: break
            }
        }
        throw CancellationError()
    }

    func connect(_ runtime: SurfAceRuntime) async throws {
        let display = SurfAceFleetConnection(location: url)
        self.display = display
        async let started: Void = display.start()
        var incoming = connections.makeAsyncIterator()
        let accepted = await incoming.next()
        let socket = try XCTUnwrap(accepted)
        self.socket = socket
        socket.start(queue: queue)
        try await started
        dispatch = Task {
            do {
                for try await message in display.events { runtime.receiveOutboundCommand(message, on: display) }
            } catch { }
        }
    }

    func stop() async {
        dispatch?.cancel()
        listener.cancel()
        socket?.cancel()
        await display?.close()
    }

    func invoke(_ action: String, args: SurfAceFleetFields, target: SurfAceFleetTarget,
                file: (Data, String)?) async throws -> SurfAceFleetFields {
        var args = args
        let id = UUID().uuidString
        let requestId = UUID().uuidString
        var upload: SurfAceFleetBlob?
        if let (bytes, mediaType) = file {
            let blob = SurfAceFleetBlob(transferId: UUID(), byteLength: String(bytes.count), mediaType: mediaType,
                sha256: SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(), name: nil)
            args["file"] = try .fleetEncode(blob)
            upload = blob
        }
        try await send(SurfAceFleetMessage("invoke", id: id, fields: [
            "controllerId": .string("tv-test"), "requestId": .string(requestId), "action": .string(action),
            "args": .object(args), "target": try .fleetEncode(target),
        ]).encoded(), opcode: .text)
        var offset = 0
        while true {
            let message = try await receive()
            if message.type == "transfer.ready", let upload, let (bytes, _) = file {
                XCTAssertEqual(message.fields["transferId"]?.fleetString, upload.transferId.uuidString.lowercased())
                XCTAssertEqual(message.fields["nextOffset"]?.fleetString, String(offset))
                let credit = try XCTUnwrap(message.fields["bytes"]?.fleetString.flatMap(Int.init))
                let end = min(offset + credit, bytes.count)
                var identifier = upload.transferId.uuid
                var position = UInt64(offset).bigEndian
                var part = withUnsafeBytes(of: &identifier) { Data($0) }
                withUnsafeBytes(of: &position) { part.append(contentsOf: $0) }
                part.append(bytes[offset..<end])
                try await send(part, opcode: .binary)
                offset = end
            } else if message.type == "transfer.complete" {
                XCTAssertEqual(message.fields["byteLength"]?.fleetString, upload?.byteLength)
            } else {
                try message.require("result")
                XCTAssertEqual(message.id, id)
                XCTAssertEqual(message.fields["requestId"], .string(requestId))
                return message.fields
            }
        }
    }

    private func send(_ bytes: Data, opcode: NWProtocolWebSocket.Opcode) async throws {
        let socket = try XCTUnwrap(socket)
        let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: "fixture", metadata: [metadata])
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            socket.send(content: bytes, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }

    private func receive() async throws -> SurfAceFleetMessage {
        let socket = try XCTUnwrap(socket)
        return try await withCheckedThrowingContinuation { continuation in
            socket.receiveMessage { data, _, _, error in
                do {
                    if let error { throw error }
                    let bytes = try XCTUnwrap(data)
                    continuation.resume(returning: try SurfAceFleetMessage(data: bytes))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }
}
