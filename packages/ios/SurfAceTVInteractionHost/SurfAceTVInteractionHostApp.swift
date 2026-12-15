import SwiftUI
import Observation
import UIKit

/// This executable belongs only to the Remote test scheme. It never starts the
/// shipping app or connects to discovery/registry services.
@main
struct SurfAceTVInteractionHostApp: App {
    @State private var fixture = RemoteInteractionFixture()

    var body: some Scene {
        WindowGroup {
            RemoteInteractionContent(fixture: fixture)
                .task { await fixture.run() }
        }
    }
}

private struct RemoteInteractionContent: View {
    let fixture: RemoteInteractionFixture

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            if fixture.ready, let runtime = fixture.runtime {
                SurfAceTVRoot(runtime: runtime)
            } else {
                Text(verbatim: fixture.status)
                    .accessibilityIdentifier("remote-fixture-status")
            }
            // Passive test-only readback; never participates in Remote focus.
            TimelineView(.periodic(from: .now, by: 0.1)) { _ in
                Text("Interaction telemetry")
                    .font(.system(size: 10))
                    .accessibilityLabel(Text(verbatim: fixture.telemetry))
                    .accessibilityIdentifier("remote-fixture-telemetry")
                    .allowsHitTesting(false)
            }
        }
    }
}

@MainActor
@Observable
private final class RemoteInteractionFixture {
    var runtime: SurfAceRuntime?
    var ready = false
    var status = "Preparing isolated Remote fixture"
    private var surface: SurfAceSurfaceModel?
    private var firstPane: SurfAcePaneModel?

    var telemetry: String {
        guard ready, let runtime, let surface, let firstPane else { return "{}" }
        let points = surface.panes.flatMap { $0.currentEntry.strokesById.values.flatMap(\.points) }
        let values: [String: Any] = [
            "ready": true,
            "revision": surface.topologyEpoch,
            "surfaceNames": runtime.surfaces.map(\.name),
            "surfaceIDs": runtime.surfaces.map(\.surfaceId),
            "mountedSurfaces": runtime.surfaces.filter { $0.panes.contains { $0.retainedHostView?.window != nil } }.map(\.surfaceId),
            "allContentIDs": runtime.surfaces.flatMap { $0.panes.compactMap { $0.currentEntry.contentId } },
            "scrollY": firstPane.retainedHostView?.scroll.contentOffset.y ?? 0,
            "layout": String(describing: surface.paneLayout),
            "paneIDs": surface.panes.map(\.paneId),
            "contentIDs": surface.panes.compactMap { $0.currentEntry.contentId }.sorted(),
            "annotationMode": surface.panes.contains { $0.annotationMode },
            "annotationSave": firstPane.annotationDeliveryStatus ?? "",
            "strokeCount": surface.panes.reduce(0) { $0 + $1.currentEntry.strokesById.count },
            "pointCount": points.count,
            "distinctPointCount": Set(points.map { "\($0.x),\($0.y)" }).count,
            "scale": firstPane.contentScale,
            "page": firstPane.lastPage?.page ?? 0,
            "viewportWidth": firstPane.retainedHostView?.bounds.width ?? 0,
            "viewportHeight": firstPane.retainedHostView?.bounds.height ?? 0,
            "diagnostic": firstPane.htmlDiagnostic != nil,
            "nativeStrokeCount": surface.panes.reduce(0) { $0 + ($1.retainedHostView?.strokes.count ?? 0) }
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: values, options: [.sortedKeys]) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    func run() async {
        guard runtime == nil else { return }
        let name = "SurfAceTVRemote-\(UUID().uuidString)"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        guard let defaults = UserDefaults(suiteName: name) else {
            status = "Fixture failed: cannot create isolated defaults"
            return
        }
        let runtime = SurfAceRuntime(userDefaults: defaults,
            locklessStateURL: directory.appendingPathComponent("state.json"),
            enableFleetDiscovery: false, isolatedTestLoopback: true)
        self.runtime = runtime
        do {
            await runtime.start()
            guard let surface = await runtime.registerSurfaceForScene(sceneKey: name),
                  let firstPane = surface.panes.first else { throw FixtureError.failed("No initial pane") }
            self.surface = surface
            self.firstPane = firstPane
            let adapter = try runtime.locklessAuthorityForLocalMutation()
            let scenario = ProcessInfo.processInfo.environment["REMOTE_FIXTURE_SCENARIO"]
            let type = ProcessInfo.processInfo.environment["REMOTE_FIXTURE_CONTENT"] ?? "terminal"
            let surfaceID = surface.surfaceId
            let firstID = Int64(firstPane.paneId)
            if scenario == "arrangement" {
                try await adapter.outboundEdit { state in
                    guard let revision = state.liveSurfaces[surfaceID]?.topologyRevision else {
                        throw FixtureError.failed("No authority surface")
                    }
                    _ = try SurfAceLocklessTopologyOperations.paneSplit(state: &state,
                        surfaceId: surfaceID, paneId: firstID, count: 2, direction: "horizontal",
                        expectedTopologyRevision: revision)
                }
            }
            let state = await adapter.snapshot()
            guard let authoritySurface = state.liveSurfaces[surfaceID] else {
                throw FixtureError.failed("No seeded authority surface")
            }
            for pane in authoritySurface.panes.values {
                try await seed(adapter, surfaceID, pane.paneId, type: type, fields: try content(type))
            }
            if scenario == "history" {
                try await seed(adapter, surfaceID, firstID, type: "terminal", id: "history-second", fields: [
                    "lines": (1...80).map { "Scrollable line \($0)" }, "scrollback": 200,
                ])
            }
            if scenario == "surfaces" {
                guard let second = await runtime.registerSurfaceForScene(sceneKey: name + "-second"),
                      let pane = second.panes.first else { throw FixtureError.failed("No second surface") }
                try await seed(adapter, second.surfaceId, Int64(pane.paneId), type: "markdown",
                               fields: ["markdown": "# Second surface"])
            }
            await runtime.restoreLocklessAuthority(reason: "remote_fixture")
            surface.name = "Remote test surface"
            if scenario == "surfaces" {
                runtime.surfaces.first { $0.surfaceId != surfaceID }?.name = "Second test surface"
            }
            if scenario == "diagnostic" {
                firstPane.htmlDiagnostic = SurfAceTVHTMLDiagnostic(
                    html: "<h1>Readable diagnostic</h1><p>Previous image stays accepted.</p><script>notShown()</script>")
            }
            ready = true
        } catch {
            status = "Fixture failed: \(error)"
            await runtime.stop()
            defaults.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
    }

    // Seed durable local material for the Remote controls. Terminal material
    // is restored locally by this fixture and exercised by the native viewer.
    private func seed(_ adapter: SurfAceLocklessRuntimeAdapter, _ surfaceID: String, _ paneID: Int64,
                      type: String, id: String = UUID().uuidString, fields: [String: Any]) async throws {
        let bytes = try JSONSerialization.data(withJSONObject: fields)
        let content = try JSONDecoder().decode(SurfAceLocklessJSON.self, from: bytes)
        try await adapter.outboundEdit { state in
            _ = try SurfAceLocklessContentOperations.set(state: &state, intent: .init(
                content: content, contentId: id, contentType: type, controllerProductName: nil,
                friendlyChatName: nil, paneId: paneID, surfaceId: surfaceID))
        }
    }

    private func content(_ type: String) throws -> [String: Any] {
        switch type {
        case "terminal": return ["lines": ["Remote annotation fixture", "Second line"], "scrollback": 200]
        case "markdown": return ["markdown": "# Remote annotation\n\n**Readable content** and `code`."]
        case "image":
            let data = UIGraphicsImageRenderer(size: CGSize(width: 160, height: 320)).pngData { context in
                UIColor.systemBlue.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 160, height: 320))
            }
            return ["data": data.base64EncodedString(), "mediaType": "image/png"]
        case "pdf":
            let data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 300, height: 400)).pdfData { context in
                for color in [UIColor.systemBlue, UIColor.systemRed] {
                    context.beginPage()
                    color.setFill()
                    context.cgContext.fill(CGRect(x: 0, y: 0, width: 300, height: 400))
                }
            }
            return ["data": data.base64EncodedString()]
        default: throw FixtureError.failed("Unsupported fixture content")
        }
    }

    private enum FixtureError: Error { case failed(String) }
}
