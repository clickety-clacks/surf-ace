import Foundation
import dnssd
import UIKit
import XCTest
@testable import SurfAce

@MainActor
final class SurfAceCentralRegistrationTests: XCTestCase {
    func testXCTestHostIsolationFlag() {
        XCTAssertEqual(ProcessInfo.processInfo.environment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"], "1")
    }

    func testConfiguredAndDiscoveredHostNamesCanonicalizeToTheSameFleetLocation() throws {
        let advertised = try XCTUnwrap(URL(string: "WS://Example.test.:43867"))
        let configured = try XCTUnwrap(URL(string: "ws://example.test:43867/ws"))
        XCTAssertEqual(SurfAceFleetSession.normalize(advertised), configured)
        XCTAssertEqual(SurfAceFleetSession.normalize(try XCTUnwrap(URL(string: "wss://example.test:443/ws"))),
                       URL(string: "wss://example.test/ws"))
        XCTAssertNil(SurfAceFleetSession.normalize(try XCTUnwrap(URL(string: "http://example.test/ws"))))
    }

    func testDiscoversLocalOnlyFleetAndConfirmsItsInventoryWithoutAHint() async throws {
        let fleet = try await startTestFleet()
        let unrelated = try await startTestFleet()
        let serviceName = "Surf Ace XCTest \(fleet.fleetId)"
        let registration = try fleet.advertiseLocally(name: serviceName)
        let unrelatedRegistration = try unrelated.advertiseLocally(name: "Surf Ace XCTest \(unrelated.fleetId)")
        defer { DNSServiceRefDeallocate(registration) }
        defer { DNSServiceRefDeallocate(unrelatedRegistration) }

        let runtime = try makeOutboundTestInstallation().runtime(
            fleetDiscoveryFixture: .bonjour(name: serviceName, endpoint: fleet.location))
        guard runtime.outboundServiceLocations.isEmpty, runtime.outboundFleetId == nil else {
            XCTFail("The discovery test must start without a configured or saved fleet")
            return
        }
        let surface = try await openOutboundTestSurface(runtime)
        let pane = try XCTUnwrap(surface.panes.first)
        let mounted = try SurfAceMountedTestPane(runtime: runtime, surface: surface)
        defer { mounted.close() }
        try await fleet.waitForDisplay(in: self)
        XCTAssertEqual(runtime.outboundFleetId, fleet.fleetId)
        let target = try XCTUnwrap(fleet.targets.first)
        XCTAssertEqual(target.fleetId, fleet.fleetId)
        let show = try await fleet.show(path: "/discovered", in: self)
        let entryId = try XCTUnwrap(show.fields["entryId"]?.fleetString)
        let image: UIImage = try await eventually("the discovered entry paints in the foreground pane") {
            guard pane.currentEntry.contentId == entryId else { return nil }
            return await mounted.paintedFixture(title: "Surf Ace /discovered")
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = "bonjour-show-mounted-visible"
        attachment.lifetime = .keepAlways
        add(attachment)
        await fleet.stop()
        await fleet.disconnectDisplay()
        _ = try await eventually("chosen Bonjour endpoint goes offline") {
            surface.connectionBarState == .disconnected && runtime.outboundConnectionDescription != nil ? true : nil
        }
        XCTAssertEqual(runtime.outboundFleetId, fleet.fleetId)
        XCTAssertEqual(pane.currentEntry.contentId, entryId)
        XCTAssertEqual(unrelated.agentHelloCount, 0)
        XCTAssertTrue(unrelated.displayHellos.isEmpty)
        await runtime.stop()
    }

    func testOutboundRejoinKeepsConfirmedNamesContentAndReceipt() async throws {
        let fleet = try await startTestFleet()
        let runtime = try makeOutboundTestRuntime(location: fleet.location)
        let surface = try await openOutboundTestSurface(runtime)
        try await fleet.waitForDisplay(in: self)
        let original = try XCTUnwrap(fleet.targets.first)
        let offered = try XCTUnwrap(fleet.inventories.last)
        let requestId = UUID().uuidString
        let show = try await fleet.show(path: "/rejoin", requestId: requestId, in: self)
        let entry = try XCTUnwrap(show.fields["entryId"])
        let hellos = fleet.displayHellos.count
        await fleet.disconnectDisplay()
        try await fleet.waitForRejoin(after: hellos, target: original, in: self)
        let resumed = try XCTUnwrap(fleet.displayHellos.last)
        XCTAssertEqual(resumed.fields["installationId"], .string(original.installationId))
        XCTAssertEqual(resumed.fields["fleetId"], .string(original.fleetId))
        XCTAssertEqual(fleet.inventories.last, offered)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let state = await adapter.snapshot()
        let member = try XCTUnwrap(state.outbound?.current)
        let claim = try XCTUnwrap(offered.windows.first)
        let paneClaim = try XCTUnwrap(claim.panes.first)
        XCTAssertEqual(member.confirmedRevision, offered.revision)
        XCTAssertEqual(member.names[claim.ref]?.assignment,
                       SurfAceFleetAssignment(id: original.windowId, generation: original.windowGeneration))
        XCTAssertEqual(member.names[paneClaim.ref]?.assignment,
                       SurfAceFleetAssignment(id: original.paneId, generation: original.paneGeneration))
        let status = try await fleet.invoke("show", args: ["kind": .string("url"), "url": .string(fleet.page("/rejoin"))],
                                            target: original, requestId: requestId, type: "status", in: self)
        XCTAssertEqual(status.fields["entryId"], entry)
        let pane = try XCTUnwrap(surface.panes.first)
        XCTAssertEqual(pane.currentEntry.contentId, entry.fleetString)
    }

    func testSavedFleetRejectsAnotherHintAndReturnsThroughSavedAddress() async throws {
        let original = try await startTestFleet()
        let other = try await startTestFleet()
        let unrelated = try await startTestFleet()
        let unrelatedRegistration = try unrelated.advertiseLocally(name: "Surf Ace XCTest \(unrelated.fleetId)")
        defer { DNSServiceRefDeallocate(unrelatedRegistration) }
        let installation = try makeOutboundTestInstallation()
        let first = installation.runtime(location: original.location)
        let sceneKey = "saved-fleet"
        let surface = try await openOutboundTestSurface(first, sceneKey: sceneKey)
        try await original.waitForDisplay(in: self)
        let target = try XCTUnwrap(original.targets.first)
        let shown = try await original.show(path: "/saved", in: self)
        await first.stop()
        let store = SurfAceLocklessGenerationStore(stateURL: installation.stateURL)
        let publisherId = try XCTUnwrap(store.load()?.annotationPublisher?.clientId)
        XCTAssertEqual(publisherId, installation.identity.clientId)
        let hellos = original.displayHellos.count
        let restored = installation.runtime(location: other.location,
            fleetDiscoveryFixture: .endpoints([other.location, original.location]))
        let recovered = try await openOutboundTestSurface(restored, sceneKey: sceneKey)
        XCTAssertEqual(recovered.surfaceId, surface.surfaceId)
        try await original.waitForRejoin(after: hellos, target: target, in: self)
        XCTAssertTrue(other.displayHellos.isEmpty)
        XCTAssertEqual(restored.outboundFleetId, original.fleetId)
        XCTAssertEqual(recovered.panes.first?.currentEntry.contentId, shown.fields["entryId"]?.fleetString)
        let saved = try XCTUnwrap(restored.outboundBinding)
        let adapter = try restored.locklessAuthorityForLocalMutation()
        let beforeOutage = await adapter.snapshot()
        XCTAssertEqual(beforeOutage.annotationPublisher?.clientId, publisherId)
        let previousForeignProbes = other.agentHelloCount
        await original.stop()
        await original.disconnectDisplay()
        _ = try await eventually("only the foreign fleet answers and the saved binding stays offline") {
            restored.outboundConnectionDescription == "Saved fleet is unavailable; another fleet answered" ? true : nil
        }
        let duringOutage = await adapter.snapshot()
        XCTAssertGreaterThan(other.agentHelloCount, previousForeignProbes)
        let unlistedProbe = await restored.checkOutboundFleetURL(unrelated.location.absoluteString)
        XCTAssertNil(unlistedProbe)
        XCTAssertEqual(unrelated.agentHelloCount, 0)
        XCTAssertTrue(unrelated.displayHellos.isEmpty)
        XCTAssertEqual(restored.outboundBinding, saved)
        XCTAssertTrue(other.displayHellos.isEmpty)
        XCTAssertEqual(duringOutage.liveSurfaces[recovered.surfaceId], beforeOutage.liveSurfaces[recovered.surfaceId])
        XCTAssertEqual(recovered.panes.first?.currentEntry.contentId, shown.fields["entryId"]?.fleetString)
        let probed = await restored.checkOutboundFleetURL(other.location.absoluteString)
        XCTAssertEqual(probed?.fleetId, other.fleetId)
        XCTAssertEqual(restored.outboundFleetId, original.fleetId)
        restored.chooseOutboundFleet(url: other.location, expectedFleet: other.fleetId)
        try await other.waitForDisplay(in: self)
        XCTAssertEqual(restored.outboundFleetId, other.fleetId)
        XCTAssertEqual(recovered.panes.first?.currentEntry.contentId, shown.fields["entryId"]?.fleetString)
    }

    func testFinalWindowCloseAnnouncesBothExactReferences() async throws {
        let fleet = try await startTestFleet()
        let runtime = try makeOutboundTestRuntime(location: fleet.location)
        let sceneKey = "explicit-final-close"
        let surface = try await openOutboundTestSurface(runtime, sceneKey: sceneKey)
        try await fleet.waitForDisplay(in: self)
        let before = try XCTUnwrap(fleet.inventories.last?.windows.first)
        let pane = try XCTUnwrap(before.panes.first)
        let target = try XCTUnwrap(fleet.targets.first)
        let adapter = try runtime.locklessAuthorityForLocalMutation()
        let state = await adapter.snapshot()
        let outbound = try XCTUnwrap(state.outbound)
        let member = try XCTUnwrap(outbound.current)
        let committed = try XCTUnwrap(outbound.windows[surface.surfaceId])
        let lineage = try XCTUnwrap(surface.panes.first?.paneLineageId)
        let paneRef = try XCTUnwrap(committed.panes[lineage])
        XCTAssertEqual(member.wireRef(committed.ref), before.ref)
        XCTAssertEqual(member.wireRef(paneRef), pane.ref)
        let windowAssignment = SurfAceFleetAssignment(id: target.windowId, generation: target.windowGeneration)
        let paneAssignment = SurfAceFleetAssignment(id: target.paneId, generation: target.paneGeneration)
        XCTAssertEqual(member.name(for: committed.ref)?.assignment, windowAssignment)
        XCTAssertEqual(member.name(for: paneRef)?.assignment, paneAssignment)
        await runtime.finalizeDiscardedSceneSessions([sceneKey])
        try await fleet.waitForDisplay(paneCount: 0, in: self)
        let releases = try XCTUnwrap(fleet.inventories.last?.releases)
        let expected = [SurfAceFleetRelease(ref: before.ref, assignment: windowAssignment),
                        SurfAceFleetRelease(ref: pane.ref, assignment: paneAssignment)]
        XCTAssertEqual(releases.sorted { $0.ref < $1.ref }, expected.sorted { $0.ref < $1.ref })
        XCTAssertTrue(fleet.inventories.last?.windows.isEmpty == true)
        XCTAssertTrue(runtime.surfaces.isEmpty)
    }

    func testConfiguredLocalNumericEndpointUsesNarrowTransportPolicy() throws {
        let local = try XCTUnwrap(URL(string: "ws://100.64.12.34:43867/"))
        let remote = try XCTUnwrap(URL(string: "ws://203.0.113.9:43867/"))
        let hostname = try XCTUnwrap(URL(string: "ws://example.test:43867/"))
        let secure = try XCTUnwrap(URL(string: "wss://192.168.1.9:43867/"))

        XCTAssertTrue(SurfAceRegistrationEndpoint.usesLocalNumericTransport(local))
        XCTAssertFalse(SurfAceRegistrationEndpoint.usesLocalNumericTransport(remote))
        XCTAssertFalse(SurfAceRegistrationEndpoint.usesLocalNumericTransport(hostname))
        XCTAssertFalse(SurfAceRegistrationEndpoint.usesLocalNumericTransport(secure))

        let localTransport = SurfAceRegistrationTransportFactory.make(url: local)
        let remoteTransport = SurfAceRegistrationTransportFactory.make(url: remote)
        let hostnameTransport = SurfAceRegistrationTransportFactory.make(url: hostname)
        let secureTransport = SurfAceRegistrationTransportFactory.make(url: secure)
        XCTAssertTrue(localTransport is SurfAceRegistrationWebSocket)
        XCTAssertTrue(remoteTransport is SurfAceRegistrationWebSocket)
        XCTAssertTrue(hostnameTransport is SurfAceRegistrationWebSocket)
        XCTAssertTrue(secureTransport is SurfAceRegistrationWebSocket)
        localTransport.close()
        remoteTransport.close()
        hostnameTransport.close()
        secureTransport.close()
    }

    func testPartiallyUnreadableSavedStateKeepsEveryOtherReadableSurface() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("registry-partial-state-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SurfAceLocklessGenerationStore(stateURL: root.appendingPathComponent("state.json"))
        var state = try SurfAceLocklessAuthorityState.empty()
        let first = try addSavedSurface(to: &state, windowLabel: "a", paneLabel: 1)
        let unreadable = try addSavedSurface(to: &state, windowLabel: "b", paneLabel: 2)
        let third = try addSavedSurface(to: &state, windowLabel: "c", paneLabel: 3)
        try store.save(state)

        let data = try Data(contentsOf: store.stateURL)
        var document = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        var surfaces = try XCTUnwrap(document["liveSurfaces"] as? [String: Any])
        var damagedSurface = try XCTUnwrap(surfaces[unreadable] as? [String: Any])
        var damagedPanes = try XCTUnwrap(damagedSurface["panes"] as? [String: Any])
        damagedPanes["1"] = "unreadable pane record"
        damagedSurface["panes"] = damagedPanes
        surfaces[unreadable] = damagedSurface
        document["liveSurfaces"] = surfaces
        try JSONSerialization.data(withJSONObject: document, options: [.sortedKeys]).write(to: store.stateURL, options: .atomic)

        let recovered = try XCTUnwrap(store.load())
        XCTAssertNil(recovered.liveSurfaces[unreadable])
        XCTAssertEqual(recovered.liveSurfaces[first]?.panes["1"]?.history.visible.contentId, "content-\(first)")
        XCTAssertEqual(recovered.liveSurfaces[third]?.panes["1"]?.history.visible.contentId, "content-\(third)")
        XCTAssertEqual(recovered.liveSurfaces[first]?.panes["1"]?.history.visible.content,
                       state.liveSurfaces[first]?.panes["1"]?.history.visible.content)
        XCTAssertEqual(recovered.liveSurfaces[third]?.panes["1"]?.target,
                       state.liveSurfaces[third]?.panes["1"]?.target)

        try Data("unreadable state".utf8).write(to: store.stateURL, options: .atomic)
        XCTAssertTrue(try XCTUnwrap(store.load()).liveSurfaces.isEmpty)
    }


    private func addSavedSurface(
        to state: inout SurfAceLocklessAuthorityState,
        windowLabel: String,
        paneLabel: Int64
    ) throws -> String {
        let surfaceId = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(
            state: &state, expectedSurfaceSetRevision: state.surfaceSetRevision
        ).surface.surfaceId
        try SurfAceLocklessTopologyOperations.applyWindowLabels(
            state: &state, assignments: [(surfaceId: surfaceId, windowLabel: windowLabel)]
        )
        var surface = try XCTUnwrap(state.liveSurfaces[surfaceId])
        surface.allocationGeneration = 30
        var pane = try XCTUnwrap(surface.panes["1"])
        pane.paneLabel = paneLabel
        pane.allocationGeneration = paneLabel + 100
        pane.history.visible.contentId = "content-\(surfaceId)"
        pane.history.visible.contentType = "html"
        pane.history.visible.content = .object([
            "html": .string("<h1>retained \(surfaceId)</h1>"),
            "paneId": .integer(999),
            "nested": .object(["surfaceId": .string("content-metadata")]),
        ])
        pane.history.visible.revision = 3
        pane.target = .object([
            "paneId": .integer(999),
            "surfaceId": .string("target-metadata"),
            "nested": .object(["paneLineageId": .string("user-data")]),
        ])
        surface.panes["1"] = pane
        state.liveSurfaces[surfaceId] = surface
        return surfaceId
    }

    private func registrySettingDefaults() -> UserDefaults {
        let suiteName = "SurfAceRegistrySettingTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    func testRegistryURLValidationAcceptsOnlyAbsoluteWsAndWssURLsWithAHost() throws {
        for text in ["ws://registry.example:9000/", "wss://registry.example/ws", " WS://100.64.0.2:43867 ", "ws://[fd7a::1]:9000/"] {
            guard case .success = SurfAceRegistryURLValidation.validate(text) else {
                return XCTFail("expected \(text) to validate")
            }
        }
        for text in ["", "   ", "registry.example:9000", "http://registry.example/", "https://registry.example/",
                     "ftp://registry.example/", "ws://", "ws:///ws", "ws://:9000/", "wss:", "/relative/path"] {
            guard case .failure(let error) = SurfAceRegistryURLValidation.validate(text) else {
                return XCTFail("expected \(text) to be rejected")
            }
            XCTAssertFalse(error.message.isEmpty)
        }
    }

    func testSavedRegistryURLPersistsAcrossRestartAndInvalidEditKeepsLastValidValue() throws {
        let defaults = registrySettingDefaults()
        let first = SurfAceRuntime(userDefaults: defaults)
        XCTAssertNil(first.registrySavedURL)

        XCTAssertFalse(first.saveRegistryURL("not a url"))
        XCTAssertNotNil(first.registryURLValidationError, "invalid edit is visible")
        XCTAssertNil(first.registrySavedURL, "no valid value was saved, so the setting stays unset")
        XCTAssertEqual(SurfAceRegistrySettingStore(defaults: defaults).value, .unset)

        XCTAssertTrue(first.saveRegistryURL("ws://registry.example:9000/"))
        XCTAssertNil(first.registryURLValidationError)
        XCTAssertFalse(first.saveRegistryURL("http://registry.example/"))
        XCTAssertNotNil(first.registryURLValidationError)
        XCTAssertEqual(first.registrySavedURL, "ws://registry.example:9000/")
        XCTAssertEqual(
            SurfAceRegistrySettingStore(defaults: defaults).value,
            .valid(try XCTUnwrap(URL(string: "ws://registry.example:9000/")))
        )

        let relaunched = SurfAceRuntime(userDefaults: defaults)
        XCTAssertEqual(relaunched.registrySavedURL, "ws://registry.example:9000/")

        relaunched.clearRegistryURL()
        XCTAssertNil(relaunched.registrySavedURL)
        XCTAssertEqual(SurfAceRegistrySettingStore(defaults: defaults).value, .unset)
        XCTAssertNil(SurfAceRuntime(userDefaults: defaults).registrySavedURL)
    }

    func testStoredRegistryValueThatIsNotAValidURLReadsAsInvalid() {
        let defaults = registrySettingDefaults()
        defaults.set("http://registry.example/", forKey: SurfAceRegistrySettingStore.defaultsKey)
        guard case .invalid(let raw, let reason) = SurfAceRegistrySettingStore(defaults: defaults).value else {
            return XCTFail("expected invalid stored value")
        }
        XCTAssertEqual(raw, "http://registry.example/")
        XCTAssertFalse(reason.isEmpty)
    }

}

@MainActor
private extension SurfAceTestFleet {
    func advertiseLocally(name: String) throws -> DNSServiceRef {
        let port = try XCTUnwrap(location.port.flatMap(UInt16.init(exactly:)))
        let text = NetService.data(fromTXTRecord: [
            "v": Data("1".utf8), "path": Data("/ws".utf8), "scheme": Data("ws".utf8),
            "fleetId": Data(fleetId.utf8),
        ])
        var registration: DNSServiceRef?
        let status = text.withUnsafeBytes { bytes in
            DNSServiceRegister(&registration, 0, kDNSServiceInterfaceIndexLocalOnly, name, "_surf-ace-fleet._tcp",
                               "local.", "localhost.", port.bigEndian, UInt16(bytes.count), bytes.baseAddress, nil, nil)
        }
        XCTAssertEqual(status, DNSServiceErrorType(kDNSServiceErr_NoError))
        return try XCTUnwrap(registration)
    }
}
