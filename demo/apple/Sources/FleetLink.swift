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
                defer { pathSeen = true }
                if pathSeen && active { reconnect() }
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
            guard let display else { return }
            let locations = candidates
            if locations.isEmpty {
                display.linkStatus = "Looking for fleet"
                return
            }
            var replacements: [(URL, Enrollment)] = []
            var knownStoreUnavailable = false
            var joinedThisRound = false
            for location in locations {
                do {
                    if let replacement = try await session(at: location) {
                        replacements.append((location, replacement))
                    }
                } catch let error as JoinRejection {
                    knownStoreUnavailable = knownStoreUnavailable ||
                        (error.code == "service_unavailable" && location == display.state.location)
                    if error.code == "unknown_installation", location == display.state.location {
                        display.holdNames(error.localizedDescription)
                        knownStoreUnavailable = true
                    }
                    display.linkStatus = error.localizedDescription
                } catch {
                    if Task.isCancelled { return }
                    display.linkStatus = error.localizedDescription
                }
                if Task.isCancelled { return }
                joinedThisRound = joinedThisRound || confirmed
                let message = display.linkStatus
                endSocket()
                display.linkStatus = message
                if joinedThisRound { break }
            }
            // A saved fleet wins over a different advertisement. Move only after
            // the candidates have answered or failed and a service identified itself.
            if !joinedThisRound, !knownStoreUnavailable, let replacement = replacements.first {
                do {
                    try display.move(to: replacement.1, at: replacement.0)
                    ceiling = 1
                    continue
                } catch {
                    display.linkStatus = error.localizedDescription
                }
            }
            if joinedThisRound { ceiling = 1 }
            try? await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
            ceiling = min(30, ceiling * 2)
        }
    }

    // Returns only when the socket ends or the peer explicitly identifies a different fleet.
    private func session(at location: URL) async throws -> Enrollment? {
        guard let display, display.stateReady else { throw DemoError("Local display state is unavailable") }
        let task = transport.webSocketTask(with: location)
        task.maximumMessageSize = Int.max
        socket = task
        task.resume()
        display.linkStatus = "Joining fleet"
        let helloID = UUID().uuidString
        let enrollment = display.state.enrollment
        try await sendDirect("hello", fields: [
            "id": helloID, "role": "display",
            "installationId": enrollment?.installationId as Any? ?? NSNull(),
            "fleetId": enrollment?.fleetId as Any? ?? NSNull(),
        ], on: task)
        let welcome = try await receive(task)
        guard socket === task, !Task.isCancelled else { throw CancellationError() }
        guard welcome.id == helloID else { throw DemoError("Unexpected fleet response to hello") }
        if welcome.type == "error" {
            throw JoinRejection(code: welcome.code, errorDescription: welcome.message ?? "Fleet rejected hello")
        }
        guard welcome.type == "welcome", let fleet = welcome.fleetId, let installation = welcome.installationId else {
            throw DemoError("Invalid welcome from fleet")
        }
        let incoming = Enrollment(fleetId: fleet, installationId: installation)
        if let enrollment, enrollment.fleetId != fleet { return incoming }
        if let enrollment, enrollment.installationId != installation {
            throw DemoError("Fleet returned a different installation ID")
        }
        try display.saveEnrollment(incoming, at: location)
        joined = true
        publish()
        while !Task.isCancelled {
            let message = try await receive(task)
            guard socket === task, !Task.isCancelled else { throw CancellationError() }
            try handle(message)
        }
        throw CancellationError()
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

    private func sendDirect(_ type: String, fields: [String: Any], on socket: URLSessionWebSocketTask) async throws {
        var envelope = fields
        envelope["v"] = 1
        envelope["type"] = type
        let data = try JSONSerialization.data(withJSONObject: envelope)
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
