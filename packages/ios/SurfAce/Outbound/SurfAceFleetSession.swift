import Foundation
import Network
import UIKit

/// Limits an isolated test to its own WebSocket listeners while exercising the real session.
enum SurfAceFleetDiscoveryFixture {
    case endpoints([URL])
    case bonjour(name: String, endpoint: URL)

    var endpoints: [URL] {
        let urls: [URL]
        switch self {
        case .endpoints(let locations): urls = locations
        case .bonjour(_, let endpoint): urls = [endpoint]
        }
        return urls.compactMap(Self.loopbackEndpoint)
    }

    private static func loopbackEndpoint(_ url: URL) -> URL? {
        guard let normalized = SurfAceFleetSession.normalize(url),
              let parts = URLComponents(url: normalized, resolvingAgainstBaseURL: false),
              SurfAceRegistrationEndpoint.usesLocalNumericTransport(normalized),
              let host = parts.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
              host == "127.0.0.1" || host == "::1",
              let port = parts.port, (1...65535).contains(port) else { return nil }
        return normalized
    }
}

@MainActor
final class SurfAceFleetSession {
    private weak var runtime: SurfAceRuntime?
    private let fixture: SurfAceFleetDiscoveryFixture?
    private let fixtureEndpoints: [URL]
    private let discovery: SurfAceFleetDiscovery?
    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private var wanted = false
    private var requestedFleet: (URL, String)?
    private var runner: Task<Void, Never>?
    private var publisher: Task<Void, Never>?
    private var connection: SurfAceFleetConnection?
    private var binding: SurfAceFleetBinding?
    private var sessionId: String?
    private var confirmed: Int64?
    private var notesSupported = false
    private var notesWatcher: Task<Void, Never>?

    init(runtime: SurfAceRuntime, fixture: SurfAceFleetDiscoveryFixture?) {
        self.runtime = runtime
        self.fixture = fixture
        fixtureEndpoints = fixture?.endpoints ?? []
        switch fixture {
        case .endpoints:
            discovery = nil
        case .bonjour(let name, _):
            discovery = fixtureEndpoints.first.map { SurfAceFleetDiscovery(fixture: (name, $0)) }
        case nil:
            discovery = SurfAceFleetDiscovery()
        }
        discovery?.changed = { [weak self] in
            guard let self, self.wanted, self.binding == nil, self.connection == nil else { return }
            self.reconnect()
        }
        monitor.pathUpdateHandler = { [weak self] update in
            Task { @MainActor in
                guard let self else { return }
                let previous = self.path
                self.path = update
                if let previous, update != previous, self.wanted { self.reconnect() }
            }
        }
        monitor.start(queue: DispatchQueue(label: "Surf Ace fleet network changes"))
    }

    deinit { monitor.cancel() }

    func setActive(_ active: Bool) {
        guard wanted != active else { return }
        wanted = active
        if active { discovery?.start() }
        else { discovery?.stop() }
        reconnect()
    }

    func reconnect() {
        runner?.cancel()
        endSession()
        runner = wanted ? Task { await run() } : nil
    }

    func probe(_ location: URL) async throws -> String {
        let endpoint: URL
        if fixture != nil {
            guard let normalized = Self.normalize(location), fixtureEndpoints.contains(normalized) else {
                throw SurfAceFleetError("offline", "Fleet endpoint is outside the test fixture")
            }
            endpoint = normalized
        } else {
            endpoint = location
        }
        let candidate = SurfAceFleetConnection(location: endpoint)
        return try await withTaskCancellationHandler {
            do {
                try await candidate.start()
                let reply = try await candidate.exchange("hello", fields: identity(role: "agent", saved: nil))
                try reply.require("welcome")
                guard let fleet = reply.fields["fleetId"]?.fleetString else {
                    throw SurfAceFleetError("invalid_message", "Fleet probe returned no identity")
                }
                await candidate.close()
                return fleet
            } catch {
                await candidate.close()
                throw error
            }
        } onCancel: {
            Task { await candidate.close() }
        }
    }

    func switchFleet(at location: URL, expectedFleet: String) {
        requestedFleet = (fixture == nil ? location : Self.normalize(location) ?? location, expectedFleet)
        reconnect()
    }

    func publishIfNeeded() {
        guard publisher == nil, let connection, binding != nil,
              runtime?.outboundInventoryRevision != confirmed else { return }
        publisher = Task { await publish(on: connection) }
    }

    private func exchangeNote(_ operation: String, note original: SurfAceLocalNote,
                              on socket: SurfAceFleetConnection) async throws -> SurfAceFleetFields {
        guard socket === connection, let runtime, let binding else { throw CancellationError() }
        var note = runtime.currentNotesRecord(original)
        if operation == "notes.recover" { return try await recoverNote(note, on: socket) }
        if operation == "notes.link" { return try await linkNote(note, on: socket) }
        if operation == "notes.save" {
            note = try await runtime.prepareNotesSave(note, installationId: binding.installationId)
            if let receipt = note.saveReceipt { return receipt }
        }
        var fields: SurfAceFleetFields
        var files: [URL] = []
        defer { for file in files { try? FileManager.default.removeItem(at: file) } }
        switch operation {
        case "notes.save":
            var uploads: [SurfAceLocklessJSON] = []
            let views = note.revision["views"]?.fleetArray?.compactMap(\.fleetObject) ?? []
            var descriptors = views.flatMap { [$0["cleanImage"], $0["markedPreview"]].compactMap { $0?.fleetObject } }
            if let clean = note.revision["legacy"]?.fleetObject?["cleanImage"]?.fleetObject { descriptors.append(clean) }
            for (hash, bytes) in note.assets {
                guard let descriptor = descriptors.first(where: { $0["sha256"]?.fleetString == hash }) else { continue }
                let file = runtime.outboundAnnotationTransferFile()
                files.append(file)
                try await Task.detached { try bytes.write(to: file, options: .atomic) }.value
                let mediaType = descriptor["mediaType"]?.fleetString ?? "image/png"
                let blob = try await socket.offerFile(file, mediaType: mediaType)
                uploads.append(try .fleetEncode(blob))
            }
            fields = ["revision": .object(note.revision), "uploads": .array(uploads)]
            if let source = note.saveJournalSource { fields["journalSource"] = .object(source) }
        case "notes.send":
            guard let request = note.requestId else { throw CancellationError() }
            fields = ["requestId": .string(request), "noteId": .string(note.noteId),
                "revisionId": .string(note.revisionId), "viewId": note.viewId.map(SurfAceLocklessJSON.string) ?? .null]
        default: fields = ["noteId": .string(note.noteId)]
        }
        let reply = try await socket.exchange(operation, fields: fields)
        try reply.require(operation == "notes.get" ? "notes.got" : "notes.committed")
        if operation == "notes.get" { return reply.fields }
        guard let receipt = reply.fields["receipt"]?.fleetObject else {
            throw SurfAceFleetError("invalid_message", "Notes write returned no durable receipt")
        }
        if operation == "notes.save" { try await runtime.recordNotesSaveReceipt(note, receipt: receipt) }
        return receipt
    }

    private func watchNotes(on socket: SurfAceFleetConnection) async {
        var after = "0"
        var ceiling = 0.25
        while !Task.isCancelled, socket === connection {
            do {
                let reply = try await socket.exchange("notes.changes", fields: ["after": .string(after), "wait": .bool(true)])
                try reply.require("notes.changed")
                guard let sequence = reply.fields["sequence"]?.fleetString else {
                    throw SurfAceFleetError("invalid_message", "Notes changes returned no sequence")
                }
                after = sequence
                runtime?.retryNotesSync()
                ceiling = 0.25
            } catch {
                if Task.isCancelled || socket !== connection { return }
                try? await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
                ceiling = min(30, ceiling * 2)
            }
        }
    }

    private func appendAnnotation(_ pending: PendingOutboundAnnotation, on socket: SurfAceFleetConnection)
        async throws -> OutboundAnnotationCursor {
        var ceiling = 0.25
        while socket === connection, !Task.isCancelled {
            do { return try await sendAnnotation(pending, on: socket) }
            catch let error as SurfAceFleetError where error.code == "notes_link_pending" {
                // Retry this exact original event; it is never a record rejection or source gap.
                try await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
                ceiling = min(30, ceiling * 2)
            }
        }
        throw CancellationError()
    }

    private func sendAnnotation(_ pending: PendingOutboundAnnotation, on socket: SurfAceFleetConnection)
        async throws -> OutboundAnnotationCursor {
        guard socket === connection, let runtime, let binding,
              confirmed == runtime.outboundInventoryRevision else {
            throw SurfAceFleetError("offline", "Waiting for the source inventory to be confirmed")
        }
        var record = pending.record
        var stagedFile: URL?
        defer { if let stagedFile { try? FileManager.default.removeItem(at: stagedFile) } }
        if let bytes = pending.bytes {
            let file = runtime.outboundAnnotationTransferFile()
            stagedFile = file
            try await Task.detached { try bytes.write(to: file, options: .atomic) }.value
            let blob = try await socket.offerFile(file, mediaType: "image/png")
            record.frame?.image.transferId = blob.transferId.uuidString.lowercased()
        }
        guard socket === connection, confirmed == runtime.outboundInventoryRevision else {
            throw SurfAceFleetError("offline", "Waiting for the source inventory to be confirmed")
        }
        let origin = try await runtime.reserveOutboundAnnotationOrigin(
            eventId: record.sourceEventId, kind: record.kind,
            source: SurfAceOutboundJournalOrigin(record.source), binding: binding)
        record.source = origin.wire
        guard socket === connection, confirmed == runtime.outboundInventoryRevision else {
            throw SurfAceFleetError("offline", "Waiting for the source inventory to be confirmed")
        }
        let encodedRecord = try SurfAceLocklessJSON.fleetEncode(record)
        if record.kind == "frame_commit", let fields = encodedRecord.fleetObject {
            try await runtime.retainOutboundJournalCapture(eventId: record.sourceEventId, fleetId: binding.fleetId,
                                                          installationId: binding.installationId, record: fields)
        }
        var appendFields: SurfAceFleetFields = ["record": encodedRecord]
        if notesSupported, let note = runtime.noteForJournalEvent(record.sourceEventId) {
            _ = try await exchangeNote("notes.save", note: note, on: socket)
            appendFields["notesRevision"] = .object(["noteId": .string(note.noteId), "revisionId": .string(note.revisionId),
                "viewId": note.viewId.map(SurfAceLocklessJSON.string) ?? .null])
        }
        let reply = try await socket.exchange("annotation.append", fields: appendFields)
        do {
            try reply.require("annotation.appended")
        } catch let error as SurfAceFleetError {
            if let rejected = OutboundAnnotationRecordRejected(rawValue: error.code) { throw rejected }
            if error.code == "service_unavailable", socket === connection {
                await socket.close()
            }
            throw error
        }
        guard let cursor = reply.fields["cursor"] else {
            throw SurfAceFleetError("invalid_message", "Annotation acceptance has no journal cursor")
        }
        let accepted = try cursor.fleetDecode(OutboundAnnotationCursor.self)
        let mapping: SurfAceFleetFields?
        if let noteId = reply.fields["noteId"]?.fleetString, let revisionId = reply.fields["revisionId"]?.fleetString {
            mapping = ["fleetId": .string(binding.fleetId), "noteId": .string(noteId), "revisionId": .string(revisionId)]
        } else { mapping = nil }
        try await runtime.recordOutboundAnnotationAcceptance(eventId: record.sourceEventId, kind: record.kind, noteMapping: mapping,
            journalReceipt: ["cursor": cursor, "sourceId": reply.fields["sourceId"] ?? .null])
        return accepted
    }

    private func run() async {
        var ceiling: Double = 1
        while wanted, !Task.isCancelled {
            do {
                let selection = try await findFleet()
                try Task.checkCancellation()
                try await join(selection.url, fleet: selection.fleet)
            } catch {
                if Task.isCancelled { return }
                runtime?.reportOutboundConnection(.disconnected, error: error.localizedDescription)
            }
            if confirmed != nil { ceiling = 1 }
            endSession()
            do { try await Task.sleep(for: .seconds(Double.random(in: 0...ceiling))) } catch { return }
            ceiling = min(30, ceiling * 2)
        }
    }

    private func findFleet() async throws -> (url: URL, fleet: String) {
        if let (location, expected) = requestedFleet {
            guard try await probe(location) == expected else {
                throw SurfAceFleetError("fleet_mismatch", "The selected URL no longer belongs to the confirmed fleet")
            }
            return (location, expected)
        }
        let saved = runtime?.outboundFleetId
        var seen = Set<URL>()
        let locations = (runtime?.outboundServiceLocations ?? []) + (discovery?.locations ?? [])
        let candidates = locations
            .compactMap(Self.normalize)
            .filter { (fixture == nil || fixtureEndpoints.contains($0)) && seen.insert($0).inserted }
        var mismatch = false
        var failure: any Error = SurfAceFleetError("offline", "Looking for a Surf Ace fleet")
        for url in candidates {
            try Task.checkCancellation()
            do {
                let fleet = try await probe(url)
                if saved == nil || fleet == saved { return (url, fleet) }
                mismatch = true
            } catch {
                failure = error
            }
        }
        if mismatch {
            throw SurfAceFleetError("fleet_mismatch", "Saved fleet is unavailable; another fleet answered")
        }
        throw failure
    }

    private func join(_ location: URL, fleet: String) async throws {
        guard let runtime else { throw CancellationError() }
        try await runtime.selectOutboundFleet(fleet, deliberately: requestedFleet?.1 == fleet)
        try Task.checkCancellation()
        let saved = runtime.outboundBinding
        let socket = SurfAceFleetConnection(location: location)
        connection = socket
        runtime.reportOutboundConnection(.connecting, error: nil)
        try await socket.start()
        let reply = try await socket.exchange("hello", fields: identity(role: "display", saved: saved))
        try reply.require("welcome")
        notesSupported = reply.fields["capabilities"]?.fleetObject?["notes"]?.fleetArray?.contains(.string("store-v1")) == true
        try Task.checkCancellation()
        guard reply.fields["fleetId"]?.fleetString == fleet,
              let id = reply.fields["installationId"]?.fleetString,
              let session = reply.fields["sessionId"]?.fleetString,
              let highest = reply.fields["highestRef"]?.fleetString.flatMap(UInt64.init),
              saved == nil || saved?.installationId == id else {
            throw SurfAceFleetError("invalid_message", "Welcome does not match the selected fleet enrollment")
        }
        let joined = SurfAceFleetBinding(fleetId: fleet, installationId: id)
        try await runtime.saveOutboundEnrollment(joined, location: location, highestRef: highest)
        try Task.checkCancellation()
        binding = joined
        sessionId = session
        requestedFleet = nil
        publishIfNeeded()
        for try await event in socket.events {
            try Task.checkCancellation()
            guard connection === socket else { throw CancellationError() }
            runtime.receiveOutboundCommand(event, on: socket)
        }
    }

    private func publish(on socket: SurfAceFleetConnection) async {
        defer {
            if socket === connection { publisher = nil }
        }
        guard let joined = binding, let publishingSession = sessionId else { return }
        var ceiling: Double = 1
        while socket === connection, !Task.isCancelled, let runtime {
            do {
                let inventory = try await runtime.outboundAnnouncement(for: joined)
                let fields = try SurfAceLocklessJSON.fleetEncode(inventory).fleetObject ?? [:]
                // Use the exact exchange ID at the socket send and for the received assignment trace.
                let reply = try await socket.exchange("announce", fields: fields) { [binding, sessionId] message in
                    Self.noteWire("sent", message, binding: binding, sessionId: sessionId)
                }
                Self.noteWire("received", reply, binding: binding, sessionId: sessionId)
                try reply.require("assign")
                let result = try SurfAceLocklessJSON.object(reply.fields).fleetDecode(SurfAceFleetAssignmentReply.self)
                guard result.revision == inventory.revision else {
                    throw SurfAceFleetError("invalid_message", "Fleet assigned a different inventory revision")
                }
                guard socket === connection, !Task.isCancelled else { return }
                try await runtime.applyOutboundAssignment(result, binding: joined, session: publishingSession)
                guard socket === connection, !Task.isCancelled else { return }
                if runtime.outboundInventoryRevision != result.revision { continue }
                let acknowledgement = try await socket.exchange("confirm", fields: ["revision": .integer(result.revision)])
                try acknowledgement.require("confirmed")
                guard acknowledgement.fields["revision"]?.fleetInteger == result.revision else {
                    throw SurfAceFleetError("invalid_message", "Fleet confirmed a different inventory revision")
                }
                guard socket === connection, !Task.isCancelled else { return }
                try await runtime.confirmOutboundInventory(result.revision, binding: joined)
                guard socket === connection, !Task.isCancelled else { return }
                confirmed = result.revision
                runtime.reportOutboundConnection(.connected, error: nil)
                if let sessionId, let binding {
                    runtime.setOutboundAnnotationSession(.init(id: sessionId, fleetId: binding.fleetId,
                        appendAnnotation: { [weak self] record in
                            guard let self else { throw CancellationError() }
                            return try await self.appendAnnotation(record, on: socket)
                        }))
                }
                if notesSupported, notesWatcher == nil, let binding {
                    runtime.setNotesSession(fleetId: binding.fleetId) { [weak self] operation, note in
                        guard let self, self.connection === socket else { throw CancellationError() }
                        return try await self.exchangeNote(operation, note: note, on: socket)
                    }
                    runtime.readNotesLibrary = { [weak self] in
                        guard let self, self.connection === socket else { throw CancellationError() }
                        return try await self.readNotesLibrary(on: socket)
                    }
                    notesWatcher = Task { [weak self] in await self?.watchNotes(on: socket) }
                }
                if runtime.outboundInventoryRevision == confirmed { return }
                ceiling = 1
            } catch let refusal as SurfAceFleetError where ["stale_inventory", "retired_ref", "invalid_inventory", "stale_assignment"].contains(refusal.code) {
                if socket === connection, !Task.isCancelled, await runtime.recoverOutboundInventory(refusal, binding: joined) {
                    do { try await Task.sleep(for: .seconds(Double.random(in: 0...ceiling))) } catch { return }
                    ceiling = min(30, ceiling * 2)
                    continue
                }
                if socket === connection, !Task.isCancelled {
                    await runtime.holdOutboundNames()
                    runtime.setOutboundAnnotationSession(nil)
                    runtime.reportOutboundConnection(.disconnected, error: refusal.message)
                }
                return
            } catch where (error as? SurfAceFleetError)?.code == "service_unavailable" || error is CocoaError {
                runtime.reportOutboundConnection(confirmed == nil ? .connecting : .connected, error: error.localizedDescription)
                do { try await Task.sleep(for: .seconds(Double.random(in: 0...ceiling))) } catch { return }
                ceiling = min(30, ceiling * 2)
            } catch {
                if socket === connection, !Task.isCancelled {
                    if let refusal = error as? SurfAceFleetError,
                       ["stale_inventory", "retired_ref", "unknown_installation"].contains(refusal.code) {
                        await runtime.holdOutboundNames()
                    }
                    runtime.reportOutboundConnection(.disconnected, error: error.localizedDescription)
                    await socket.close()
                }
                return
            }
        }
    }

    private func identity(role: String, saved: SurfAceFleetBinding?) -> SurfAceFleetFields {
        let info = Bundle.main
        #if os(visionOS)
        let platform = "visionos"
        #else
        let platform = UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios"
        #endif
        let commit = info.url(forResource: "surf-ace-source-revision", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
        let version = info.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        var fields: SurfAceFleetFields = [
            "role": .string(role),
            "fleetId": saved.map { .string($0.fleetId) } ?? .null,
            "build": .object(["version": .string(version), "commit": .string(commit), "platform": .string(platform)]),
        ]
        if role == "agent" {
            fields["controllerId"] = .string(UUID().uuidString)
            fields["capabilities"] = .object([
                "actions": .array([]), "contentKinds": .array([]),
                "annotations": .array([.string("consume")]), "binaryParts": .bool(true),
            ])
        } else {
            fields["installationId"] = saved.map { .string($0.installationId) } ?? .null
            fields["capabilities"] = .object(runtime?.outboundCapabilities ?? [:])
        }
        return fields
    }

    private func endSession() {
        notesWatcher?.cancel()
        notesWatcher = nil
        notesSupported = false
        runtime?.setNotesSession(fleetId: nil)
        publisher?.cancel()
        publisher = nil
        if binding != nil { runtime?.setOutboundAnnotationSession(nil) }
        if let socket = connection { Task { await socket.close() } }
        connection = nil
        binding = nil
        sessionId = nil
        confirmed = nil
    }

    nonisolated private static func noteWire(_ direction: String, _ message: SurfAceFleetMessage,
                                            binding: SurfAceFleetBinding?, sessionId: String?) {
        guard let binding, let sessionId, let id = message.id,
              let revision = message.fields["revision"] else { return }
        var fields: SurfAceFleetFields = [
            "type": .string(message.type), "id": .string(id), "revision": revision,
        ]
        fields["releases"] = message.fields["releases"]
        runtimeFleetTrace([
            "type": .string("wireTrace"), "direction": .string(direction),
            "installationId": .string(binding.installationId), "fleetId": .string(binding.fleetId),
            "sessionId": .string(sessionId), "message": .object(fields),
        ])
    }

    nonisolated static func normalize(_ url: URL) -> URL? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(), ["ws", "wss"].contains(scheme),
              let host = parts.host?.lowercased(), !host.isEmpty else { return nil }
        parts.scheme = scheme
        parts.host = host.hasSuffix(".") ? String(host.dropLast()) : host
        if parts.port == (scheme == "ws" ? 80 : 443) { parts.port = nil }
        if parts.path.isEmpty { parts.path = "/ws" }
        return parts.url
    }
}

func runtimeFleetTrace(_ fields: SurfAceFleetFields) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let data = try? encoder.encode(fields) { NSLog("%@", String(decoding: data, as: UTF8.self)) }
}

@MainActor
private final class SurfAceFleetDiscovery: NSObject, @preconcurrency NetServiceBrowserDelegate,
                                           @preconcurrency NetServiceDelegate {
    var changed: (() -> Void)?
    private let browser = NetServiceBrowser()
    private let fixture: (name: String, endpoint: URL)?
    private var services: [NetService] = []

    init(fixture: (name: String, endpoint: URL)? = nil) {
        self.fixture = fixture
        super.init()
        browser.delegate = self
    }

    var locations: [URL] {
        services.compactMap { service in
            guard let host = service.hostName, service.port > 0, let record = service.txtRecordData() else { return nil }
            let txt = NetService.dictionary(fromTXTRecord: record)
            guard txt["v"] == Data("1".utf8), txt["path"] == Data("/ws".utf8),
                  let scheme = txt["scheme"].flatMap({ String(data: $0, encoding: .utf8) }),
                  ["ws", "wss"].contains(scheme) else { return nil }
            if let fixture {
                let resolvedHost = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".[]"))
                let expectedHost = fixture.endpoint.host()?.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
                guard scheme == fixture.endpoint.scheme, service.port == fixture.endpoint.port,
                      resolvedHost == "localhost" || resolvedHost == expectedHost else { return nil }
                return fixture.endpoint
            }
            var parts = URLComponents()
            parts.scheme = scheme
            parts.host = host
            parts.port = service.port
            parts.path = "/ws"
            return parts.url
        }
    }

    func start() { browser.searchForServices(ofType: "_surf-ace-fleet._tcp.", inDomain: "local.") }

    func stop() {
        browser.stop()
        services.forEach { $0.stop() }
        services.removeAll()
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        if let fixture, service.name != fixture.name { return }
        services.append(service)
        service.delegate = self
        service.resolve(withTimeout: 0)
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        services.removeAll { $0 == service }
        changed?()
    }

    func netServiceDidResolveAddress(_ sender: NetService) { changed?() }
}

extension SurfAceFleetSession {
    private func recoverNote(_ note: SurfAceLocalNote, on socket: SurfAceFleetConnection) async throws -> SurfAceFleetFields {
        guard let runtime else { throw CancellationError() }
        let context = runtime.noteJournalContext(note)
        let capture = context["capture"]?.fleetObject
        let mapping = context["mapping"]?.fleetObject
        if context["pending"] == .bool(true), mapping == nil, capture?["receipt"] == nil {
            throw SurfAceFleetError("notes_source_pending", "Original drawing delivery pending; original event retained for retry")
        }
        let migration = try note.migration?.fleetDecode(SurfAceNoteMigration.self)
        let frameId = migration?.frame.frameId ?? note.legacyReference?["frameId"]?.fleetString
        guard let frameId else { throw SurfAceFleetError("notes_recovery_unavailable", "Original drawing identity is unavailable; work retained") }
        var ids = Set<String>()
        if let id = mapping?["noteId"]?.fleetString { ids.insert(id) }
        let listed = try await socket.exchange("notes.list", fields: ["filter": .object(["legacyFrameId": .string(frameId)])])
        try listed.require("notes.listed")
        for summary in listed.fields["notes"]?.fleetArray ?? [] {
            if let id = summary.fleetObject?["noteId"]?.fleetString { ids.insert(id) }
        }
        var matches: [String: SurfAceFleetFields] = [:]
        var candidates = 0
        for id in ids {
            let result = try await socket.exchange("notes.get", fields: ["noteId": .string(id)])
            do { try result.require("notes.got") }
            catch let error as SurfAceFleetError where error.code == "notes_not_found" { continue }
            candidates += 1
            for value in result.fields["revisions"]?.fleetArray ?? [] {
                guard let revision = value.fleetObject else { continue }
                let legacy = revision["legacy"]?.fleetObject
                let material = result.fields["journalRecords"]?.fleetArray?.compactMap(\.fleetObject).first(where: {
                    guard $0["revisionId"] == revision["revisionId"], let source = $0["record"]?.fleetObject else { return false }
                    let event = context["origin"]?.fleetObject?["sourceEventId"]
                    return event == nil || source["sourceEventId"] == event
                })
                let original = material?["record"]?.fleetObject ?? legacy?["record"]?.fleetObject
                let originalFrame = original?["frame"]?.fleetObject
                let view = revision["views"]?.fleetArray?.compactMap(\.fleetObject).first(where: {
                    $0["viewId"]?.fleetString == frameId || $0["origin"]?.fleetObject?["frameId"]?.fleetString == frameId
                })
                let entryId = original?["entryId"]?.fleetString ?? view?["origin"]?.fleetObject?["entryId"]?.fleetString
                let matched: Bool
                if let migration {
                    let local = migration.frame
                    let clean = material?["cleanImage"]?.fleetObject ?? legacy?["cleanImage"]?.fleetObject ?? view?["cleanImage"]?.fleetObject
                    let localClean = note.revision["legacy"]?.fleetObject?["cleanImage"]?.fleetObject
                    let expectedViewport = try SurfAceLocklessJSON.fleetEncode(local.viewport)
                    let expectedStrokes = try SurfAceLocklessJSON.fleetEncode(local.strokes)
                    matched = clean?["sha256"] == localClean?["sha256"] && clean != nil &&
                        entryId == local.entryId && (originalFrame?["contextKey"] ?? view?["context"]?.fleetObject?["contextKey"]) == .string(local.contextKey) &&
                        (originalFrame?["viewport"] ?? view?["viewport"]) == expectedViewport &&
                        (originalFrame?["strokes"] ?? view?["strokes"]) == expectedStrokes
                } else {
                    // A preserved delivered reference identifies the historical event, never current pane pixels.
                    matched = original?["sourceEventId"] == note.legacyReference?["sourceEventId"] &&
                        originalFrame?["frameId"]?.fleetString == frameId && entryId == note.legacyReference?["entryId"]?.fleetString
                }
                if matched {
                    let family = result.fields["note"]?.fleetObject?["canonicalNoteId"]?.fleetString ?? id
                    matches[family] = ["revision": .object(revision), "history": .object(result.fields)]
                }
            }
        }
        if matches.count > 1 { throw SurfAceFleetError("notes_recovery_ambiguous", "Several historical drawings match; original retained for reconciliation") }
        if let match = matches.values.first { return match }
        if candidates > 0 { throw SurfAceFleetError("notes_recovery_mismatch", "Historical candidates differ from original bytes or context; original retained") }
        if migration == nil { throw SurfAceFleetError("notes_recovery_unavailable", "Original saved drawing is not yet recoverable from the fleet; retry sync after service recovery") }
        return ["missing": .bool(true)]
    }

    private func readNotesLibrary(on socket: SurfAceFleetConnection) async throws -> [SurfAceLocalNote] {
        guard let runtime, let binding else { throw CancellationError() }
        let listing = try await socket.exchange("notes.list", fields: [:])
        try listing.require("notes.listed")
        var records: [SurfAceLocalNote] = []
        for summary in listing.fields["notes"]?.fleetArray ?? [] {
            guard socket === connection else { throw CancellationError() }
            guard let id = summary.fleetObject?["noteId"]?.fleetString else { continue }
            let result = try await socket.exchange("notes.get", fields: ["noteId": .string(id)])
            try result.require("notes.got")
            for value in result.fields["revisions"]?.fleetArray ?? [] {
                guard let revision = value.fleetObject, let revisionId = revision["revisionId"]?.fleetString else { continue }
                var assets: [String: Data] = [:]
                let views = revision["views"]?.fleetArray?.compactMap(\.fleetObject) ?? []
                var descriptors = views.flatMap { [$0["cleanImage"], $0["markedPreview"]].compactMap { $0?.fleetObject } }
                if let clean = revision["legacy"]?.fleetObject?["cleanImage"]?.fleetObject { descriptors.append(clean) }
                for asset in descriptors {
                    guard let hash = asset["sha256"]?.fleetString, assets[hash] == nil else { continue }
                    let answer = try await socket.exchange("notes.asset.get", fields: ["asset": .object(asset)])
                    try answer.require("notes.asset")
                    guard let value = answer.fields["asset"] else { throw SurfAceFleetError("invalid_transfer", "Saved image descriptor missing") }
                    let blob = try value.fleetDecode(SurfAceFleetBlob.self)
                    guard blob.sha256 == hash, blob.byteLength == asset["byteLength"]?.fleetString else {
                        throw SurfAceFleetError("invalid_transfer", "Saved image identity mismatch; original retained")
                    }
                    let directory = runtime.outboundAnnotationTransferFile()
                    defer { try? FileManager.default.removeItem(at: directory) }
                    let file = try await socket.receiveFile(blob, into: directory)
                    assets[hash] = try Data(contentsOf: file)
                }
                let history = result.fields
                let request = history["requests"]?.fleetArray?.compactMap(\.fleetObject).last {
                    $0["revisionId"]?.fleetString == revisionId
                }
                records.append(.init(localId: UUID().uuidString.lowercased(), remoteVerified: true, journalLinked: true,
                    sourceKey: "library/" + revisionId, fleetId: binding.fleetId, revision: revision, assets: assets,
                    requestViewId: request?["viewId"]?.fleetString, requestId: request?["requestId"]?.fleetString, history: history))
            }
        }
        guard socket === connection else { throw CancellationError() }
        return records
    }

    private func linkNote(_ note: SurfAceLocalNote, on socket: SurfAceFleetConnection) async throws -> SurfAceFleetFields {
        guard let runtime else { throw CancellationError() }
        if note.migration != nil || note.legacyReference != nil || note.journalLinked == true { return [:] }
        let context = runtime.noteJournalContext(note)
        guard let capture = context["capture"]?.fleetObject, capture["receipt"] != nil,
              var record = capture["record"]?.fleetObject, var frame = record["frame"]?.fleetObject,
              let descriptor = frame["image"]?.fleetObject, let hash = descriptor["sha256"]?.fleetString else { return [:] }
        guard let bytes = note.assets[hash] else { throw SurfAceFleetError("notes_link_bytes", "Original journal capture bytes unavailable; link retry retained") }
        let file = runtime.outboundAnnotationTransferFile()
        defer { try? FileManager.default.removeItem(at: file) }
        try await Task.detached { try bytes.write(to: file, options: .atomic) }.value
        let image = try await socket.offerFile(file, mediaType: "image/png")
        frame["image"] = try .fleetEncode(image)
        record["frame"] = .object(frame)
        let result = try await socket.exchange("annotation.append", fields: ["record": .object(record),
            "notesRevision": .object(["noteId": .string(note.noteId), "revisionId": .string(note.revisionId),
                "viewId": note.viewId.map(SurfAceLocklessJSON.string) ?? .null])])
        try result.require("annotation.appended")
        try await runtime.recordNotesJournalLink(note)
        return [:]
    }
}
