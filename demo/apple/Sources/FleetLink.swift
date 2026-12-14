import Foundation
import Network

@MainActor
final class FleetLink {
    private weak var display: DisplayController?
    private let discovery = Discovery()
    private let path = NWPathMonitor()
    private let transport = URLSession(configuration: .ephemeral)
    private var pathSeen = false
    private var active = false
    private var requestedFleetLocation: URL?
    private var runner: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var outbound: Task<Void, Never>?
    private var announceID: String?
    private var confirmID: String?
    private var announcedRevision: Int?
    private var retryInventory: Task<Void, Never>?
    private var inventoryCeiling: Double = 1
    private var confirmed = false
    private var joined = false

    init(display: DisplayController) {
        self.display = display
        discovery.changed = { [weak self] in
            guard let self, active, !joined else { return }
            if let current = socket?.originalRequest?.url, candidates.contains(current) { return }
            reconnect()
        }
        path.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                defer { self.pathSeen = true }
                if self.pathSeen && self.active { self.reconnect() }
            }
        }
        path.start(queue: DispatchQueue(label: "Surf Ace demo network changes"))
    }

    func setActive(_ newValue: Bool) {
        guard newValue != active else { return }
        active = newValue
        if active {
            discovery.start()
            reconnect()
        } else {
            stop()
            discovery.stop()
        }
    }

    func changeFleet(at location: URL?) {
        requestedFleetLocation = location
        reconnect()
    }

    func reconnect() {
        stop()
        guard active else { return }
        runner = Task { await connect() }
    }

    private func stop() {
        runner?.cancel()
        runner = nil
        endSocket()
    }

    private func endSocket() {
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        outbound?.cancel()
        outbound = nil
        retryInventory?.cancel()
        retryInventory = nil
        inventoryCeiling = 1
        confirmed = false
        announceID = nil
        announcedRevision = nil
        confirmID = nil
        joined = false
        display?.linkStatus = "Offline"
    }

    private var candidates: [URL] {
        var seen = Set<URL>()
        return ([display?.state.hint, display?.state.location].compactMap { $0 } + discovery.urls)
            .filter { seen.insert($0).inserted }
    }

    private func connect() async {
        var ceiling: Double = 1
        while !Task.isCancelled {
            guard let display, display.stateReady else { return }
            let locations = candidates
            if locations.isEmpty {
                display.linkStatus = "Looking for fleet"
                return
            }
            do {
                let candidate = try await locateFleet(in: locations)
                try Task.checkCancellation()
                try await displaySession(at: candidate.url, fleet: candidate.fleet)
            } catch let error as JoinRejection {
                if Task.isCancelled { return }
                if error.code == "unknown_installation" {
                    display.holdNames(error.localizedDescription)
                }
                display.linkStatus = error.localizedDescription
            } catch {
                if Task.isCancelled { return }
                display.linkStatus = error.localizedDescription
            }
            if confirmed { ceiling = 1 }
            let message = display.linkStatus
            endSocket()
            display.linkStatus = message
            try? await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
            ceiling = min(30, ceiling * 2)
        }
    }

    private func locateFleet(in locations: [URL]) async throws -> (url: URL, fleet: String) {
        if let location = requestedFleetLocation {
            return (location, try await probe(at: location))
        }
        let savedFleet = display?.state.enrollment?.fleetId
        var foundDifferentFleet = false
        var lastError: Error = DemoError("No reachable demonstration fleet")
        for location in locations {
            if Task.isCancelled { throw CancellationError() }
            do {
                let fleet = try await probe(at: location)
                if savedFleet == nil || fleet == savedFleet { return (location, fleet) }
                foundDifferentFleet = true
            } catch {
                lastError = error
            }
        }
        if foundDifferentFleet { throw DemoError("Saved fleet is unavailable") }
        throw lastError
    }

    private func probe(at location: URL) async throws -> String {
        let task = openSocket(at: location)
        defer {
            task.cancel(with: .normalClosure, reason: nil)
            if socket === task { socket = nil }
        }
        let helloID = UUID().uuidString
        try await sendDirect("hello", fields: [
            "id": helloID, "role": "agent", "controllerId": UUID().uuidString,
        ], on: task)
        let welcome = try await readWelcome(helloID, on: task)
        guard let fleet = welcome.fleetId else { throw DemoError("Fleet probe returned no fleet ID") }
        return fleet
    }

    private func displaySession(at location: URL, fleet: String) async throws {
        guard let display else { throw CancellationError() }
        let task = openSocket(at: location)
        display.linkStatus = "Joining fleet"
        let helloID = UUID().uuidString
        let enrollment = display.state.enrollment
        let saved = enrollment?.fleetId == fleet ? enrollment : nil
        try await sendDirect("hello", fields: [
            "id": helloID, "role": "display",
            "installationId": saved?.installationId as Any? ?? NSNull(),
            "fleetId": saved?.fleetId as Any? ?? NSNull(),
        ], on: task)
        let welcome = try await readWelcome(helloID, on: task)
        guard welcome.fleetId == fleet, let installation = welcome.installationId else {
            throw DemoError("Fleet changed between discovery and display join")
        }
        if let saved, saved.installationId != installation {
            throw DemoError("Fleet returned a different installation ID")
        }
        let incoming = Enrollment(fleetId: fleet, installationId: installation)
        if let enrollment, enrollment.fleetId != fleet {
            guard requestedFleetLocation == location else { throw DemoError("A fleet change requires confirmation") }
            try display.move(to: incoming, at: location)
        } else {
            try display.saveEnrollment(incoming, at: location)
        }
        if requestedFleetLocation == location { requestedFleetLocation = nil }
        joined = true
        publish()
        while !Task.isCancelled {
            let message = try await receive(task)
            guard socket === task, !Task.isCancelled else { throw CancellationError() }
            try handle(message)
        }
        throw CancellationError()
    }

    private func openSocket(at location: URL) -> URLSessionWebSocketTask {
        let task = transport.webSocketTask(with: location)
        task.maximumMessageSize = Int.max
        socket = task
        task.resume()
        return task
    }

    private func readWelcome(_ helloID: String, on task: URLSessionWebSocketTask) async throws -> Incoming {
        let message = try await receive(task)
        guard socket === task, !Task.isCancelled else { throw CancellationError() }
        guard message.id == helloID else { throw DemoError("Unexpected fleet response to hello") }
        if message.type == "error" {
            throw JoinRejection(code: message.code, errorDescription: message.message ?? "Fleet rejected hello")
        }
        guard message.type == "welcome" else { throw DemoError("Invalid welcome from fleet") }
        return message
    }

    func publish() {
        guard joined, let display, display.canPublish, retryInventory == nil, announceID == nil, confirmID == nil,
              announcedRevision != display.state.revision else { return }
        let revision = display.state.revision
        do {
            try display.preparePublication()
            let id = UUID().uuidString
            let fields: [String: Any] = [
                "id": id, "revision": revision,
                "windows": try jsonObject(display.state.inventory),
                "releases": try jsonObject(display.state.releases),
            ]
            announceID = id
            announcedRevision = revision
            if display.linkStatus != "Connected" { display.linkStatus = "Syncing names" }
            send("announce", fields: fields)
        } catch {
            display.linkStatus = error.localizedDescription
        }
    }

    private func handle(_ message: Incoming) throws {
        guard let display else { return }
        if message.type == "assign", let id = message.id, let revision = message.revision {
            traceWire("received", message: ["type": "assign", "id": id, "revision": revision])
        }
        switch message.type {
        case "assign" where announceID != nil && message.id == announceID:
            announceID = nil
            guard let revision = message.revision, revision == announcedRevision,
                  let windows = message.windows else { throw DemoError("Invalid assignment response") }
            guard revision == display.state.revision else {
                publish()
                return
            }
            let id = UUID().uuidString
            confirmID = id
            let assignedSocket = socket
            try display.apply(windows, revision: revision) { [weak self] in
                guard let self, socket === assignedSocket, confirmID == id else { return }
                guard display.state.revision == revision else {
                    confirmID = nil
                    publish()
                    return
                }
                send("confirm", fields: ["id": id, "revision": revision])
            }
        case "confirmed" where confirmID != nil && message.id == confirmID:
            confirmID = nil
            guard message.revision == announcedRevision, let revision = message.revision else {
                throw DemoError("Invalid confirmation response")
            }
            confirmed = true
            inventoryCeiling = 1
            try display.markConfirmed(revision)
            display.linkStatus = "Connected"
            publish()
        case "invoke", "status":
            if let fields = try display.command(message) { send("result", fields: fields) }
            display.presentCommittedCommand()
        case "error" where message.id != nil && (message.id == announceID || message.id == confirmID):
            if message.code == "service_unavailable" {
                display.linkStatus = message.message ?? "Fleet storage is unavailable"
                scheduleInventoryRetry()
                return
            }
            if ["stale_inventory", "invalid_inventory"].contains(message.code ?? "") {
                display.holdNames(message.message ?? "Stored inventory is older than the fleet")
            }
            throw DemoError(message.message ?? "Fleet rejected inventory")
        default:
            break
        }
    }

    private func scheduleInventoryRetry() {
        announceID = nil
        confirmID = nil
        announcedRevision = nil
        let delay = Double.random(in: 0...inventoryCeiling)
        inventoryCeiling = min(30, inventoryCeiling * 2)
        retryInventory = Task {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            retryInventory = nil
            publish()
        }
    }

    private func receive(_ task: URLSessionWebSocketTask) async throws -> Incoming {
        guard case .string(let text) = try await task.receive() else {
            throw DemoError("Expected a JSON text message")
        }
        let message = try JSONDecoder().decode(Incoming.self, from: Data(text.utf8))
        guard message.v == 1 else { throw DemoError("Unsupported fleet protocol version") }
        return message
    }

    private func send(_ type: String, fields: [String: Any]) {
        guard let socket else { return }
        let previous = outbound
        outbound = Task {
            await previous?.value
            guard self.socket === socket, !Task.isCancelled else { return }
            do {
                try await sendDirect(type, fields: fields, on: socket)
            } catch {
                socket.cancel()
            }
        }
    }

    private func traceWire(_ direction: String, message: [String: Any]) {
        guard let enrollment = display?.state.enrollment,
              let data = try? JSONSerialization.data(withJSONObject: [
                  "type": "wireTrace", "direction": direction, "fleetId": enrollment.fleetId,
                  "installationId": enrollment.installationId, "message": message,
              ], options: .sortedKeys) else { return }
        NSLog("%@", String(decoding: data, as: UTF8.self))
    }

    private func sendDirect(_ type: String, fields: [String: Any], on socket: URLSessionWebSocketTask) async throws {
        var envelope = fields
        envelope["v"] = 1
        envelope["type"] = type
        let data = try JSONSerialization.data(withJSONObject: envelope)
        if type == "announce", let id = fields["id"], let revision = fields["revision"],
           let releases = fields["releases"] {
            traceWire("sent", message: ["type": type, "id": id, "revision": revision, "releases": releases])
        }
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }
}

@MainActor
private final class Discovery: NSObject, @preconcurrency NetServiceBrowserDelegate, @preconcurrency NetServiceDelegate {
    var changed: (() -> Void)?
    private let browser = NetServiceBrowser()
    private var services: [NetService] = []
    var urls: [URL] {
        services.compactMap { service in
            guard let host = service.hostName, service.port > 0 else { return nil }
            var parts = URLComponents()
            parts.scheme = "ws"
            parts.host = host
            parts.port = service.port
            parts.path = "/ws"
            return parts.url
        }
    }

    override init() {
        super.init()
        browser.delegate = self
    }

    func start() { browser.searchForServices(ofType: "_surf-ace-demo._tcp.", inDomain: "local.") }

    func stop() {
        browser.stop()
        services.forEach { $0.stop() }
        services.removeAll()
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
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

private struct JoinRejection: LocalizedError {
    let code: String?
    let errorDescription: String?
}
