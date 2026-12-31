import CryptoKit
import Foundation
import Observation
import Network
import UIKit
import UniformTypeIdentifiers

struct SurfAceLocklessProtocolError: Equatable, Sendable {
    var code: String
    var details: [String: Int64]
    var message: String
    var targetErrorCode: String?

    init(
        code: String,
        details: [String: Int64],
        message: String,
        targetErrorCode: String? = nil
    ) {
        self.code = code
        self.details = details
        self.message = message
        self.targetErrorCode = targetErrorCode
    }
}

private func surfAceDiagnosticValue(_ value: CustomStringConvertible) -> String {
    let text = String(describing: value)
    return text.range(of: #"^[A-Za-z0-9_./:@%-]+$"#, options: .regularExpression) != nil
        ? text
        : "\"\(text.replacingOccurrences(of: "\"", with: "\\\""))\""
}

private func surfAceDiagnosticFields(_ fields: [(String, CustomStringConvertible?)]) -> String {
    fields.compactMap { key, value in
        guard let value else { return nil }
        let text = String(describing: value)
        guard !text.isEmpty else { return nil }
        return "\(key)=\(surfAceDiagnosticValue(value))"
    }.joined(separator: " ")
}

func isPaneAllocatorUnavailable(_ error: Error) -> Bool {
    if let registrationError = error as? SurfAceRegistrationError {
        switch registrationError {
        case .noServer, .paneClaimRejected(_, _):
            return true
        default:
            break
        }
    }
    guard let urlError = error as? URLError else { return false }
    switch urlError.code {
    case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
         .networkConnectionLost, .notConnectedToInternet, .timedOut:
        return true
    default:
        return false
    }
}

private func surfAceFlightRecorderLogPath() -> String {
    let applicationSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    return applicationSupport
        .appendingPathComponent("SurfAce", isDirectory: true)
        .appendingPathComponent("client-flight-recorder.log")
        .path
}

private func surfAceFlightRecorderTail(maxLines: Int = 240) -> [String] {
    let path = surfAceFlightRecorderLogPath()
    guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return [] }
    let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
    return Array(lines.suffix(max(1, maxLines)))
}

private func surfAceTrimFlightRecorder(maxLines: Int = 512) {
    let path = surfAceFlightRecorderLogPath()
    guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return }
    let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
    guard lines.count > maxLines else { return }
    let trimmed = lines.suffix(maxLines).joined(separator: "\n") + "\n"
    try? trimmed.write(toFile: path, atomically: true, encoding: .utf8)
}

private func surfAceSimulatorTailCommand() -> String {
    "APPDATA=$(xcrun simctl get_app_container booted co.clicketyclacks.SurfAce data); tail -n 200 \"$APPDATA/Library/Application Support/SurfAce/client-flight-recorder.log\""
}

private func surfAceDeviceCollectCommand() -> String {
    "Xcode Devices and Simulators > select device > SurfAce > Download Container; inspect AppData/Library/Application Support/SurfAce/client-flight-recorder.log"
}

private func surfAceRecordFlight(scope: String, message: String) {
    let line = "\(ISO8601DateFormatter().string(from: Date())) [surf-ace:\(scope)] \(message)\n"
    let url = URL(fileURLWithPath: surfAceFlightRecorderLogPath())
    do {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = line.data(using: .utf8) {
            if FileManager.default.fileExists(atPath: url.path),
               let handle = try? FileHandle(forWritingTo: url) {
                defer { try? handle.close() }
                try handle.seekToEnd()
                try handle.write(contentsOf: data)
            } else {
                try data.write(to: url, options: .atomic)
            }
        }
    } catch {
        // Diagnostics must never change Surf Ace runtime behavior.
    }
    surfAceTrimFlightRecorder()
    print("[SurfAce-Client] \(message)")
}

private func surfAcePersistRetentionDiagnostic(_ message: String) throws {
    let line = "\(ISO8601DateFormatter().string(from: Date())) [surf-ace:lifecycle] \(message)\n"
    let url = URL(fileURLWithPath: surfAceFlightRecorderLogPath())
    try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true
    )
    let data = Data(line.utf8)
    if FileManager.default.fileExists(atPath: url.path) {
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
        try handle.synchronize()
    } else {
        try data.write(to: url, options: .atomic)
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.synchronize()
    }
    surfAceTrimFlightRecorder()
}

private func surfAceServerRuntimeLog(_ message: String) {
    surfAceRecordFlight(scope: "server", message: message)
    print("[SurfAce-Server] \(message)")
}

private func surfAceGatewayLog(_ message: String) {
    surfAceRecordFlight(scope: "gateway", message: message)
    print("[SurfAce-Gateway] \(message)")
}

private func surfAceLifecycleLog(_ message: String) {
    surfAceRecordFlight(scope: "lifecycle", message: message)
    print("[SurfAce-Lifecycle] \(message)")
}

actor SurfAceOutboundSender {
    enum Priority: Int {
        case event = 0
        case response = 1
        case heartbeat = 2
    }

    private struct QueuedSend {
        let priority: Priority
        let sequence: Int
        let text: String
        let completion: @Sendable (Error?) -> Void
    }

    private let socket: SurfAceWebSocket
    private let prepareSend: (@Sendable (String, Priority) async -> Void)?
    private var queue: [QueuedSend] = []
    private var nextSequence = 0
    private var isDraining = false

    init(
        socket: SurfAceWebSocket,
        prepareSend: (@Sendable (String, Priority) async -> Void)? = nil
    ) {
        self.socket = socket
        self.prepareSend = prepareSend
    }

    func send(text: String, priority: Priority) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            enqueue(text: text, priority: priority) { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
    }

    func enqueue(text: String, priority: Priority, completion: @escaping @Sendable (Error?) -> Void = { _ in }) {
        nextSequence += 1
        queue.append(QueuedSend(priority: priority, sequence: nextSequence, text: text, completion: completion))
        queue.sort { lhs, rhs in
            if lhs.priority == rhs.priority { return lhs.sequence < rhs.sequence }
            return lhs.priority.rawValue > rhs.priority.rawValue
        }
        if !isDraining {
            isDraining = true
            Task { await drainQueue() }
        }
    }

    private func drainQueue() async {
        while !queue.isEmpty {
            let next = queue.removeFirst()
            do {
                if let prepareSend {
                    await prepareSend(next.text, next.priority)
                }
                try await socket.send(text: next.text)
                next.completion(nil)
            } catch {
                next.completion(error)
                for pending in queue {
                    pending.completion(error)
                }
                queue.removeAll()
                isDraining = false
                return
            }
        }
        isDraining = false
    }
}

private struct SurfAceRequestReplayEntry {
    let payloadDigest: String
    let responseJSON: String
}

private struct SurfAceProcessedRequestResult {
    let responseObject: [String: Any]
    let postSendAction: (@MainActor () async -> Void)?

    init(
        responseObject: [String: Any],
        postSendAction: (@MainActor () async -> Void)? = nil
    ) {
        self.responseObject = responseObject
        self.postSendAction = postSendAction
    }
}

final class SurfAceSceneDisconnectObserver {
    private let notificationCenter: NotificationCenter
    private let onDisconnect: @MainActor () -> Void
    private var observer: NSObjectProtocol?

    init(
        notificationCenter: NotificationCenter = .default,
        onDisconnect: @escaping @MainActor () -> Void
    ) {
        self.notificationCenter = notificationCenter
        self.onDisconnect = onDisconnect
    }

    func observe(sceneObject: AnyObject) {
        invalidate()
        let onDisconnect = self.onDisconnect
        observer = notificationCenter.addObserver(
            forName: UIScene.didDisconnectNotification,
            object: sceneObject,
            queue: nil
        ) { _ in
            Task { @MainActor in
                onDisconnect()
            }
        }
    }

    func invalidate() {
        if let observer {
            notificationCenter.removeObserver(observer)
            self.observer = nil
        }
    }

    deinit {
        invalidate()
    }
}

@MainActor
@Observable
final class SurfAceRuntime {
    nonisolated static func locklessProtocolError(
        for error: SurfAceLocklessRuntimeAdapterError
    ) -> SurfAceLocklessProtocolError {
        switch error {
        case .receiptCapacity(
            let currentBytes,
            let currentCount,
            let prospectiveBytes,
            let prospectiveCount,
            let maxBytes,
            let maxCount
        ):
            return SurfAceLocklessProtocolError(
                code: "receipt_capacity",
                details: [
                    "currentBytes": currentBytes,
                    "currentCount": currentCount,
                    "maxBytes": maxBytes,
                    "maxCount": maxCount,
                    "prospectiveBytes": prospectiveBytes,
                    "prospectiveCount": prospectiveCount,
                ],
                message: "Pending operation receipt ledger is at capacity"
            )
        case .surfaceStateCapacity(let current, let prospective, let maximum):
            return SurfAceLocklessProtocolError(
                code: "surface_state_capacity",
                details: [
                    "currentBytes": current,
                    "maximumBytes": maximum,
                    "prospectiveBytes": prospective,
                ],
                message: "Target apply work item exceeds surface recoverable base capacity"
            )
        case .targetPrecommit(let code, let targetErrorCode, let message):
            return SurfAceLocklessProtocolError(
                code: code,
                details: [:],
                message: message,
                targetErrorCode: targetErrorCode
            )
        default:
            return SurfAceLocklessProtocolError(
                code: "invalid_payload",
                details: [:],
                message: String(describing: error)
            )
        }
    }

    private let fixedServerPort: UInt16 = 19_001
    var screenName: String
    var fingerprint: String
    var instanceDisambiguator: String
    var serverPort: Int = 0
    var endpointError: String?
    var resizeSaveFailures: Set<String> = []
    var surfaces: [SurfAceSurfaceModel] = []
    var isSceneAuthorityReady = false

    @ObservationIgnored private let bonjourPublisher: SurfAceBonjourPublisher
    @ObservationIgnored private let identityStore = SurfAceIdentityStore()
    @ObservationIgnored private let mappingStoreKey = "SurfAce.SurfaceIdentityMapping"
    @ObservationIgnored private let surfaceTopologyStoreKey = "SurfAce.SurfaceTopologyMapping"
    @ObservationIgnored private let userDefaults: UserDefaults
    @ObservationIgnored private let registrySettingStore: SurfAceRegistrySettingStore
    @ObservationIgnored private let locklessStateURLOverride: URL?
    @ObservationIgnored private let configuredRegistryURLOverride: URL?
    @ObservationIgnored private let configuredDirectEndpointOverride: String?
    @ObservationIgnored private let annotationClientIdOverride: String?
    @ObservationIgnored var annotationDirectStageMaxBytesForTesting: Int?
    @ObservationIgnored private let enableFleetDiscovery: Bool
    @ObservationIgnored private let fleetDiscoveryFixture: SurfAceFleetDiscoveryFixture?
    @ObservationIgnored private let forceIsolatedTestLoopback: Bool
    @ObservationIgnored private let outboundSendPreparation: (@Sendable (
        String, SurfAceOutboundSender.Priority
    ) async -> Void)?
    @ObservationIgnored private let annotationCommitStagePreparation: (@Sendable () async -> Void)?
    @ObservationIgnored private let annotationFrameCommitPreparation: (@Sendable () async throws -> Void)?
    @ObservationIgnored private let annotationDirectEventResultOverride: (@Sendable (String, Bool) async -> Bool)?
    @ObservationIgnored private var outboundDrawingStarts: Set<String> = []
    @ObservationIgnored private let annotationModeMutationPreparation: (@Sendable (Bool) async throws -> Void)?
    @ObservationIgnored private let annotationModeProjectionObserver: (@Sendable (Bool) async -> Void)?
    @ObservationIgnored private let foregroundCompletion: (@MainActor () -> Void)?
    @ObservationIgnored private var identity: SurfAceIdentity?
    @ObservationIgnored private var centralRegistration: SurfAceCentralRegistration?
    @ObservationIgnored private var annotationPublisher: SurfAceAnnotationPublisher?
    @ObservationIgnored private var verifiedAnnotationRegistryURL: URL?
    @ObservationIgnored private let annotationPublisherTransportFactory: (@MainActor (URL) -> any SurfAceAnnotationWireTransport)?
    @ObservationIgnored private var annotationStrokeTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var annotationFlushTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var annotationModeTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var annotationCommitTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var annotationRecoveryTask: Task<Void, Never>?
    @ObservationIgnored private var annotationReentryRequested: Set<String> = []
    @ObservationIgnored private var centralConnectionError: String?
    private(set) var registrySavedURL: String?
    private(set) var registryURLValidationError: String?
    private(set) var registrySourceReports: [SurfAceRegistrySourceReport] = []
    @ObservationIgnored private var confirmedPaneLabels: [String: Int64] = [:]
    private var centralConnectionState: SurfAceConnectionBarState = .disconnected

    func updateCentralRegistrationStatus(_ status: SurfAceCentralRegistrationStatus) {
        switch status {
        case .connected:
            centralConnectionState = .connected
            updateCentralRegistrationError(nil)
        case .connecting: centralConnectionState = .connecting
        case .disconnected: centralConnectionState = .disconnected
        }
        // A transient transport state does not revoke a previously confirmed
        // fleet allocation. Keep assigned pane numbers visible until the
        // registry replaces their topology; unconfirmed panes remain unlabeled.
        for surface in surfaces {
            surface.connectionBarState = centralConnectionState
        }
    }

    func updateCentralRegistrationError(_ error: String?) {
        centralConnectionError = error
        for surface in surfaces {
            surface.centralConnectionError = error
        }
    }

    @ObservationIgnored private lazy var outboundSession = SurfAceFleetSession(runtime: self, fixture: fleetDiscoveryFixture)
    @ObservationIgnored private var notesSession: (id: UUID, fleetId: String, exchange: (String, SurfAceLocalNote) async throws -> SurfAceFleetFields)?
    var composerEdits: [String: SurfAceComposerDraft] = [:]
    var composerFailures: [String: String] = [:]
    var notesUIRevision = 0
    @ObservationIgnored private var composerWrites: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var composerWriteTokens: [String: UUID] = [:]
    @ObservationIgnored var readNotesLibrary: (() async throws -> [SurfAceLocalNote])?
    @ObservationIgnored private var notesDeliveryTask: Task<Void, Never>?
    @ObservationIgnored private var notesChanged = false
    @ObservationIgnored private var outboundDeliveryStorage: OutboundAnnotationDelivery?
    private var outboundAnnotationDelivery: OutboundAnnotationDelivery {
        if let outboundDeliveryStorage { return outboundDeliveryStorage }
        let delivery = OutboundAnnotationDelivery(
            readCommitted: { [weak self] in
                self?.committedOutboundState?.outbound?.annotationOutbox ?? AnnotationOutboxState()
            },
            withDurableEdit: { [weak self] edit in
                guard let self else { throw CancellationError() }
                let adapter = try self.ensureLocklessAdapter()
                try await adapter.outboundEdit { state in
                    try state.outbound?.archivePendingNotes()
                    try state.outbound?.editAnnotations(edit)
                }
                self.projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
            },
            reportFailure: { error in
                runtimeFleetTrace(["type": .string("annotationDeliveryError"), "message": .string(error.localizedDescription)])
            }
        )
        outboundDeliveryStorage = delivery
        return delivery
    }
    @ObservationIgnored private var outboundCommands: [SurfAceOutboundRequestKey: Task<Void, Never>] = [:]
    @ObservationIgnored private var outboundPending: [SurfAceOutboundRequestKey: SurfAceOutboundRequest] = [:]
    @ObservationIgnored private var outboundMutationTails: [[String]: (UUID, Task<Void, Never>)] = [:]
    @ObservationIgnored private var outboundForceUnname = false
    @ObservationIgnored private var outboundOwnershipReadFailed = false
    @ObservationIgnored private var lastOutboundBadgeTrace: SurfAceFleetFields?
    @ObservationIgnored private var outboundLoadedReceipts: [SurfAceOutboundRequestKey: SurfAceOutboundReceipt] = [:]
    @ObservationIgnored private var outboundPresentationRevision: Int64 = 0
    @ObservationIgnored private var outboundObservedFrames: [String: (entryId: String, phase: String, revision: Int64, geometry: Int?, message: String?)] = [:]
    #if !os(tvOS)
    @ObservationIgnored private let outboundBrowserControl = SurfAceBrowserController()
    #endif
    @ObservationIgnored private var isStarted = false
    @ObservationIgnored private var isStarting = false
    @ObservationIgnored private var isolatedTestHostAtStart = false
    private var isIsolatedTestHost: Bool {
        if isolatedTestHostAtStart || forceIsolatedTestLoopback { return true }
        let environment = ProcessInfo.processInfo.environment
        return environment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"] == "1"
            || environment["XCTestConfigurationFilePath"] != nil
    }
    @ObservationIgnored private var surfaceById: [String: SurfAceSurfaceModel] = [:]
    @ObservationIgnored private var surfaceIdBySceneKey: [String: String] = [:]
    @ObservationIgnored private var sceneDisconnectObserversBySceneKey: [String: SurfAceSceneDisconnectObserver] = [:]
    @ObservationIgnored private var terminatedConnectionUUIDs: Set<String> = []
    @ObservationIgnored private var identityMapping = SurfAceIdentityMapping()
    @ObservationIgnored private var persistedSurfaceTopologies: [String: SurfAcePersistedSurfaceTopology] = [:]
    @ObservationIgnored private var locklessAdapter: SurfAceLocklessRuntimeAdapter?
    @ObservationIgnored private var resizeCommitTail: Task<Void, Never>?
    @ObservationIgnored private var locklessConnectionsByConnectionUUID: [String: (
        controllerInstanceId: String,
        surfaceId: String?,
        sender: SurfAceOutboundSender,
        socket: SurfAceWebSocket
    )] = [:]
    @ObservationIgnored private var controlProjectionConnections: Set<String> = []
    @ObservationIgnored private var locklessDeliveryActive = false
    @ObservationIgnored private var locklessDeliveryWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var queuedReclamations = Set<ReclamationDelivery>()
    private struct ReclamationDelivery: Hashable {
        let eventId: String
        let controllerId: String
        let connectionToken: String
    }

    @ObservationIgnored private var locklessAdmissionDeliveryBarriers: Set<String> = []

    private let maxMessageBytes = 12 * 1024 * 1024
    private let maxFrameBytes = 10 * 1024 * 1024
    private let maxVisibleTextBytes = 4_096
    private let maxStrokePointsPerFlush = 8_192
    private let maxDrawingFlushBytes = 2 * 1024 * 1024
    private let webSocketPath = "/ws"
    private let healthPath = "/health"
    #if os(tvOS)
    private let supportedContentTypes: [SurfAceContentType] = [.image, .pdf, .terminal, .markdown]
    #else
    private let supportedContentTypes: [SurfAceContentType] = [.html, .image, .pdf, .terminal, .markdown]
    #endif
    let targetCapabilities = surfAceTargetCapabilities
    private let eventTypes = [
        "event.drawing_flush",
        "event.annotation_committed",
        "event.history_navigated",
        "event.tap",
        "event.scroll",
        "event.selection",
        "event.page",
        "event.navigation",
        "event.surface_appeared",
        "event.surface_removed",
        "event.surface_resumed",
        "event.topology_changed",
        "event.snapshot_hint",
        "event.pane_created",
        "event.pane_removed",
        "event.pane_renamed",
    ]

    init(
        userDefaults: UserDefaults = .standard,
        locklessStateURL: URL? = nil,
        configuredRegistryURL: URL? = nil,
        configuredDirectEndpoint: String? = nil,
        annotationClientId: String? = nil,
        annotationPublisherTransportFactory: (@MainActor (URL) -> any SurfAceAnnotationWireTransport)? = nil,
        annotationDirectStageMaxBytesForTesting: Int? = nil,
        enableFleetDiscovery: Bool = true,
        fleetDiscoveryFixture: SurfAceFleetDiscoveryFixture? = nil,
        isolatedTestLoopback: Bool = false,
        isolatedTestIdentity: SurfAceIdentity? = nil,
        bonjourPublisher: SurfAceBonjourPublisher = SurfAceBonjourPublisher(),
        foregroundCompletion: (@MainActor () -> Void)? = nil,
        outboundSendPreparation: (@Sendable (
            String, SurfAceOutboundSender.Priority
        ) async -> Void)? = nil,
        annotationCommitStagePreparation: (@Sendable () async -> Void)? = nil,
        annotationFrameCommitPreparation: (@Sendable () async throws -> Void)? = nil,
        annotationDirectEventResultOverride: (@Sendable (String, Bool) async -> Bool)? = nil,
        annotationModeProjectionObserver: (@Sendable (Bool) async -> Void)? = nil,
        annotationModeMutationPreparation: (@Sendable (Bool) async throws -> Void)? = nil
    ) {
        self.userDefaults = userDefaults
        self.registrySettingStore = SurfAceRegistrySettingStore(defaults: userDefaults)
        self.locklessStateURLOverride = locklessStateURL
        self.configuredRegistryURLOverride = configuredRegistryURL
        self.configuredDirectEndpointOverride = configuredDirectEndpoint
        self.annotationClientIdOverride = annotationClientId
        self.annotationPublisherTransportFactory = annotationPublisherTransportFactory
        self.annotationDirectStageMaxBytesForTesting = annotationDirectStageMaxBytesForTesting
        self.enableFleetDiscovery = enableFleetDiscovery
#if DEBUG && os(iOS) && targetEnvironment(simulator)
        if let fixtureURLs = ProcessInfo.processInfo.environment["SURF_ACE_TEST_FLEET_URLS"] {
            let endpoints = (try? JSONDecoder().decode([URL].self, from: Data(fixtureURLs.utf8))) ?? []
            self.fleetDiscoveryFixture = fleetDiscoveryFixture ?? .endpoints(endpoints)
        } else {
            self.fleetDiscoveryFixture = fleetDiscoveryFixture
        }
#else
        self.fleetDiscoveryFixture = fleetDiscoveryFixture
#endif
        self.forceIsolatedTestLoopback = isolatedTestLoopback
        self.bonjourPublisher = bonjourPublisher
        self.foregroundCompletion = foregroundCompletion
        self.outboundSendPreparation = outboundSendPreparation
        self.annotationCommitStagePreparation = annotationCommitStagePreparation
        self.annotationFrameCommitPreparation = annotationFrameCommitPreparation
        self.annotationDirectEventResultOverride = annotationDirectEventResultOverride
        self.annotationModeProjectionObserver = annotationModeProjectionObserver
        self.annotationModeMutationPreparation = annotationModeMutationPreparation
        let fallbackName = "Surf Ace"
        let deviceName = UIDevice.current.name
        self.screenName = "\(fallbackName) - \(deviceName)"
        self.fingerprint = "00000000"
        let vendorID = UIDevice.current.identifierForVendor?
            .uuidString
            .replacingOccurrences(of: "-", with: "")
            .lowercased() ?? "0000"
        self.instanceDisambiguator = String(vendorID.prefix(6))

        do {
            // An unsigned simulator can exercise loopback registration with an ephemeral key.
            let identity = try (isolatedTestLoopback ? isolatedTestIdentity : nil) ?? identityStore.loadOrCreateIdentity()
            self.identity = identity
            self.fingerprint = identity.fingerprint
        } catch {
            self.endpointError = "Identity init failed: \(error.localizedDescription)"
        }

        loadIdentityMapping()
        loadPersistedSurfaceTopologies()
        registrySavedURL = userDefaults.string(forKey: SurfAceRegistrySettingStore.defaultsKey)
        surfAceLifecycleLog(
            "event=runtime_init \(surfAceDiagnosticFields([("device_collect_command", surfAceDeviceCollectCommand()), ("fingerprint", fingerprint), ("log_path", surfAceFlightRecorderLogPath()), ("screen_name", screenName), ("simulator_tail_command", surfAceSimulatorTailCommand())]))"
        )
        bonjourPublisher.onPublishFailure = { [weak self] details in
            Task { @MainActor in
                self?.endpointError = "Bonjour publish failed (\(details)); WS server remains available"
            }
        }
    }

    func start() async {
        guard !isStarted, !isStarting else { return }
        isStarting = true
        defer { isStarting = false }
        do {
            try await restoreOutboundOwnership()
        } catch {
            outboundForceUnname = true
            outboundOwnershipReadFailed = true
            reportOutboundConnection(.disconnected, error: error.localizedDescription)
        }
        await restoreLocklessAuthority(reason: "process_start")
        isSceneAuthorityReady = true
        isStarted = true
        observeLifecycle()
    }

    func startIsolatedRegistryForTesting(_ url: URL) throws {
        guard isIsolatedTestHost, isStarted, identity != nil, url.scheme == "ws", url.host == "127.0.0.1",
              url.port != nil, url.user == nil, url.password == nil else {
            throw SurfAceRegistrationError.noServer
        }
        startCentralRegistration(isolatedRegistry: url)
    }

    private func startCentralRegistration(isolatedRegistry: URL? = nil) {
        guard !isIsolatedTestHost || isolatedRegistry != nil else { return }
        guard centralRegistration == nil, let identity else { return }
        let discovery = isolatedRegistry == nil ? SurfAceCentralDiscovery() : nil
        let registration = SurfAceCentralRegistration(
            clientId: identity.clientId, configured: isolatedRegistry,
            registrySources: { [weak self] in
                guard isolatedRegistry == nil else { return [] }
                return self?.currentRegistrySources() ?? []
            },
            discover: { await discovery?.discover() ?? [] },
            discoveryError: { discovery?.lastError },
            transportFallbacks: { discovery?.transportURLs(for: $0) ?? [] },
            snapshot: { [weak self] in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                return SurfAceRegistrationSurface.snapshot(adapter.committedRegistrationSnapshot())
            },
            apply: { [weak self] assignments, expected in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                let state = try await adapter.applyRegistrationLabels(assignments, expectedSurfaces: expected)
                self.confirmedPaneLabels = Dictionary(uniqueKeysWithValues: assignments.flatMap { assignment in
                    assignment.panes.map { pane in
                        ("\(assignment.surfaceId):\(pane.paneLineageId)", pane.paneLabel)
                    }
                })
                try self.projectLocklessAuthorityState(state)
            },
            verifyRegistry: { [weak self] registryIdentity, expected in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                _ = try await adapter.bindRegistryIdentity(
                    registryIdentity, clientId: identity.clientId,
                    expectedSurfaces: expected, allowRebinding: false
                )
            },
            bindRegistry: { [weak self] registryIdentity, expected in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                let changed = try await adapter.bindRegistryIdentity(
                    registryIdentity, clientId: identity.clientId,
                    expectedSurfaces: expected, allowRebinding: true
                )
                if changed {
                    self.confirmedPaneLabels.removeAll(keepingCapacity: true)
                    try self.projectLocklessAuthorityState(await adapter.snapshot())
                }
            },
            inputSnapshot: { [weak self] in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                let observedAddress = self.isIsolatedTestHost
                    ? SurfAceDirectEndpointSelection.ObservedAddressResult.selected("127.0.0.1")
                    : SurfAceDirectEndpointSelection.observedConnectionAddress()
                let selection = SurfAceDirectEndpointSelection.select(
                    configuredEndpoint: self.configuredDirectEndpoint,
                    observedAddress: observedAddress,
                    listeningPort: self.serverPort > 0 ? self.serverPort : Int(self.fixedServerPort),
                    allowLoopbackObservedAddress: self.isIsolatedTestHost
                )
                return try SurfAceRegistrationInput(
                    state: adapter.committedRegistrationSnapshot(),
                    clientId: identity.clientId,
                    directEndpoint: selection.endpoint,
                    directEndpointSource: selection.source,
                    directEndpointListener: selection.listener,
                    additionalWarnings: selection.warnings + [
                        "registration_pre_pair_describe_unsupported; continuing_window_labels"
                    ]
                )
            },
            applyReplySubset: { [weak self] reply, input, request in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                let surfacesWithChanges = reply.assignments.compactMap { assignment -> String? in
                    let saved = input.surfaces.first { $0.surfaceId == assignment.surfaceId }
                    let samePanes = saved?.panes.sorted(by: { $0.paneId < $1.paneId })
                        == assignment.panes.sorted(by: { $0.paneId < $1.paneId })
                    if samePanes && saved?.windowGeneration == assignment.windowAllocationGeneration { return nil }
                    return assignment.surfaceId
                }
                let application = try await self.withRegistryLabelStatus(surfacesWithChanges, waitingOnPersistence: true) {
                    try await adapter.applyRegistration(
                        reply, expectedInput: input, requestInput: request, clientId: identity.clientId
                    )
                }
                for warning in application.warnings {
                    surfAceServerRuntimeLog(
                        "event=central_registration_warning \(surfAceDiagnosticFields([("warning", warning)]))"
                    )
                }
                let state = application.state
                self.restoreConfirmedRegistryLabels(from: state)
                try self.projectLocklessAuthorityState(state)
                return application.needsRetry
            },
            recoverRefusedRelease: { [weak self] releaseId in
                guard let self else { throw SurfAceRegistrationError.stopped }
                try await self.ensureLocklessAdapter().dropRefusedRelease(releaseId: releaseId)
            },
            recoverRefusedClaim: { [weak self] claim in
                guard let self else { throw SurfAceRegistrationError.stopped }
                let adapter = try self.ensureLocklessAdapter()
                let state = try await adapter.rotateRefusedClaim(claim)
                try self.projectLocklessAuthorityState(state)
            },
            onError: { error in
                let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                surfAceServerRuntimeLog(
                    "event=central_registration_failed \(surfAceDiagnosticFields([("error", message)]))"
                )
            },
            onWarning: { warning in
                surfAceServerRuntimeLog(
                    "event=central_registration_warning \(surfAceDiagnosticFields([("warning", warning)]))"
                )
            },
            onStatusChange: { [weak self] status in
                self?.updateCentralRegistrationStatus(status)
            },
            onConnectionError: { [weak self] error in
                self?.updateCentralRegistrationError(error)
            },
            onSourceReports: { [weak self] reports in
                self?.registrySourceReports = reports
            },
            onVerifiedEndpoint: { [weak self] endpoint in
                self?.reconcileVerifiedAnnotationRegistry(endpoint)
            }
        )
        centralRegistration = registration
        registration.start()
    }

    func awaitAnnotationPublisherIdle() async { await annotationPublisher?.awaitIdle() }

    func reconcileVerifiedAnnotationRegistry(_ endpoint: URL) {
        verifiedAnnotationRegistryURL = endpoint
        startAnnotationPublisher()
    }

    private func startAnnotationPublisher() {
        guard let endpoint = verifiedAnnotationRegistryURL ?? configuredRegistryURL,
              ["ws", "wss"].contains(endpoint.scheme?.lowercased() ?? ""),
              endpoint.host != nil else { return }
        let configuredKind = currentRegistrySources().first { $0.url != nil }?.kind
        let provenance = verifiedAnnotationRegistryURL != nil ? "verified_selection"
            : (configuredKind == .saved ? "saved_setting"
               : (configuredRegistryURLOverride != nil ? "explicit_override" : "explicit_environment"))
        surfAceServerRuntimeLog("event=annotation_publisher_route \(surfAceDiagnosticFields([("provenance", provenance), ("endpoint", SurfAceAnnotationPublisher.safeEndpoint(endpoint))]))")
        do {
            if let annotationPublisher {
                try annotationPublisher.reconcileEndpoint(endpoint)
                return
            }
            let adapter = try ensureLocklessAdapter()
            let publisher = try SurfAceAnnotationPublisher(adapter: adapter, endpoint: endpoint,
                                                           makeTransport: annotationPublisherTransportFactory,
                                                           onDiagnostic: { [weak self] fields in
                self?.updateAnnotationDeliveryFeedback(fields)
                surfAceServerRuntimeLog("event=annotation_publisher \(surfAceDiagnosticFields(fields.sorted { $0.key < $1.key }.map { ($0.key, $0.value as CustomStringConvertible?) }))")
            }) { error in
                surfAceServerRuntimeLog("event=annotation_publisher_failed \(surfAceDiagnosticFields([("error_code", SurfAceAnnotationPublisher.safeErrorCode(error))]))")
            }
            annotationPublisher = publisher
            publisher.notify()
        } catch {
            surfAceServerRuntimeLog("event=annotation_publisher_unavailable \(surfAceDiagnosticFields([("error", String(describing: error))]))")
        }
    }

    func stop() async {
        outboundSession.setActive(false)
        outboundCommands.values.forEach { $0.cancel() }
        isStarted = false
    }

    func registerSurface(sceneKey: String, scene: UIScene? = nil) -> SurfAceSurfaceModel {
        if let existingSurfaceId = surfaceIdBySceneKey[sceneKey],
           let existing = surfaceById[existingSurfaceId] {
            if let scene {
                ensureSceneDisconnectObservation(sceneKey: sceneKey, scene: scene)
            }
            return existing
        }
        if let scene {
            ensureSceneDisconnectObservation(sceneKey: sceneKey, scene: scene)
        }

        let stored = identityMapping.surfacesBySceneKey[sceneKey]
        let surfaceId = stored?.surfaceId ?? randomHex(prefix: "sf", byteCount: 8)

        if stored == nil {
            identityMapping.surfacesBySceneKey[sceneKey] = StoredSurfaceIdentity(
                surfaceId: surfaceId
            )
            persistIdentityMapping()
        }

        let surface = SurfAceSurfaceModel(
            sceneKey: sceneKey,
            surfaceId: surfaceId,
            windowLabel: "",
            name: screenName
        )
        if let persistedTopology = persistedSurfaceTopologies[surfaceId] {
            persistedTopology.apply(to: surface)
        }
        let restoreAttemptId = randomHex(prefix: "ra", byteCount: 8)
        let persistedPaneCount = persistedSurfaceTopologies[surfaceId]?.panes.count ?? 0
        let persistedContentCount = persistedSurfaceTopologies[surfaceId]?.panes.filter { $0.currentEntry?.contentId != nil }.count ?? 0
        ensureActiveKeyboardPane(surface: surface)
        surface.connectionBarState = centralConnectionState
        surface.centralConnectionError = centralConnectionError
        surfaceById[surfaceId] = surface
        surfaceIdBySceneKey[sceneKey] = surfaceId
        surfaces.append(surface)
        persistSurfaceTopology(surfaceId: surfaceId)
        surfAceLifecycleLog(
            "event=scene_connect \(surfAceDiagnosticFields([("persisted_content_count", persistedContentCount), ("persisted_pane_count", persistedPaneCount), ("restored_topology", persistedSurfaceTopologies[surfaceId] != nil), ("restore_attempt_id", restoreAttemptId), ("scene_key", sceneKey), ("surface_id", surfaceId)]))"
        )
        refreshBonjourTXT()
        broadcastLifecycleEvent(
            op: "event.surface_appeared",
            payload: [
                "surfaceId": surface.surfaceId,
                "name": surface.name,
                "viewport": viewportPayload(for: surface),
            ]
        )
        return surface
    }

    func unregisterSurface(sceneKey: String) {
        removeSurfaceModel(sceneKey: sceneKey, persistProjection: true)
    }

    /// Drops the in-memory projection for a scene that UIKit disconnected.
    /// A disconnect can be memory reclamation or process lifecycle cleanup, so
    /// it must leave the durable live surface and its scene mapping untouched.
    func detachSurfaceForScene(sceneKey: String) {
        removeSurfaceModel(sceneKey: sceneKey, persistProjection: true, broadcastRemoval: false)
    }

    /// UIKit's permanent-discard callback is distinct from a scene disconnect,
    /// which can represent memory reclamation. Finalize every mapped scene in
    /// that callback's set, including when it contains all currently live scenes.
    func finalizeDiscardedSceneSessions(_ discardedSceneKeys: Set<String>) async {
        for sceneKey in discardedSceneKeys {
            await unregisterSurfaceForScene(sceneKey: sceneKey)
        }
    }

    func registerSurfaceForScene(sceneKey: String, scene: UIScene? = nil) async -> SurfAceSurfaceModel? {
        guard let adapter = locklessAdapter else {
            return registerSurface(sceneKey: sceneKey, scene: scene)
        }
        if let scene {
            ensureSceneDisconnectObservation(sceneKey: sceneKey, scene: scene)
        }
        do {
            let commit = try await commitLocalMutation(adapter: adapter, operation: "local.surface.restore") { state, sequence in
                let surfaceId: String
                if let mappedSurfaceId = state.sceneSurfaceIds[sceneKey],
                   var live = state.liveSurfaces[mappedSurfaceId] {
                    if !live.sceneKeys.contains(sceneKey) {
                        live.sceneKeys.append(sceneKey)
                        live.sceneKeys.sort()
                        live.surfaceRevision += 1
                        state.liveSurfaces[mappedSurfaceId] = live
                    }
                    surfaceId = mappedSurfaceId
                } else if let mappedSurfaceId = state.sceneSurfaceIds[sceneKey],
                          let tombstone = state.surfaceTombstones.first(where: {
                              $0.surface.surfaceId == mappedSurfaceId
                          }) {
                    let restoredResult = try SurfAceLocklessTopologyOperations.surfaceWindowRestore(
                        state: &state,
                        tombstoneId: tombstone.tombstoneId,
                        expectedSurfaceSetRevision: state.surfaceSetRevision,
                        placement: .object(["sceneKey": .string(sceneKey)])
                    )
                    var restored = restoredResult.surface
                    if !restored.sceneKeys.contains(sceneKey) {
                        restored.sceneKeys.append(sceneKey)
                        restored.sceneKeys.sort()
                    }
                    restored.surfaceRevision += 1
                    state.liveSurfaces[mappedSurfaceId] = restored
                    surfaceId = mappedSurfaceId
                } else if var pending = state.liveSurfaces.values
                    .filter({ $0.sceneKeys.isEmpty })
                    .sorted(by: { $0.surfaceId < $1.surfaceId })
                    .first {
                    pending.sceneKeys = [sceneKey]
                    pending.surfaceRevision += 1
                    state.liveSurfaces[pending.surfaceId] = pending
                    state.sceneSurfaceIds[sceneKey] = pending.surfaceId
                    surfaceId = pending.surfaceId
                } else {
                    let opened = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(
                        state: &state,
                        expectedSurfaceSetRevision: state.surfaceSetRevision,
                        placement: .object(["sceneKey": .string(sceneKey)])
                    )
                    surfaceId = opened.surface.surfaceId
                    var surface = opened.surface
                    surface.sceneKeys = [sceneKey]
                    surface.surfaceRevision += 1
                    state.liveSurfaces[surfaceId] = surface
                    state.sceneSurfaceIds[sceneKey] = surfaceId
                }
                return .object([
                    "commitSequence": .integer(sequence),
                    "surfaceId": .string(surfaceId),
                ])
            }
            let readiness = await adapter.readinessSnapshot()
            try projectLocklessAuthorityState(readiness.state, connectedSceneKey: sceneKey)
            guard case .object(let result) = commit.result,
                  case .string(let surfaceId) = result["surfaceId"],
                  let surface = surfaceById[surfaceId] else {
                throw SurfAceLocklessAuthorityError.invalidState("scene_projection")
            }
            let recovered = try await adapter.recoverTargetWork(surfaceId: surfaceId) { [weak self] work in
                guard let self else {
                    return SurfAceLocklessMaterializationOutcome(
                        errorCode: "materialization_failed", materializedState: nil, status: "failed"
                    )
                }
                return await self.materializeLocklessTargetWork(work)
            }
            if !recovered.isEmpty {
                try projectLocklessAuthorityState(await adapter.snapshot())
                for result in recovered {
                    await fanoutLocklessTargetResult(result)
                }
            }
            surfAceLifecycleLog(
                "event=lockless_scene_restore_commit \(surfAceDiagnosticFields([("scene_key", sceneKey), ("surface_id", surfaceId)]))"
            )
            await fanoutLocklessCommittedEvent(
                op: "event.surface_appeared",
                payload: .object(["surfaceId": .string(surfaceId)])
            )
            await drainControllerRetentionReclamations(adapter: adapter)
            await updateOutboundPresentation()
            if enableFleetDiscovery { outboundSession.setActive(true) }
            return surface
        } catch {
            endpointError = "Lockless scene restore failed: \(error.localizedDescription)"
            return nil
        }
    }

    func unregisterSurfaceForScene(sceneKey: String) async {
        guard let surfaceId = committedOutboundState?.sceneSurfaceIds[sceneKey] ?? surfaceIdBySceneKey[sceneKey] else {
            await commitLocalSurfaceClose(sceneKey: sceneKey)
            return
        }
        try? await runLocalWindowEdit(surfaceId) { [self] in await commitLocalSurfaceClose(sceneKey: sceneKey) }
    }

    private func commitLocalSurfaceClose(sceneKey: String) async {
        guard let adapter = locklessAdapter else {
            unregisterSurface(sceneKey: sceneKey)
            return
        }
        let before = await adapter.snapshot()
        guard let surfaceId = before.sceneSurfaceIds[sceneKey] ?? surfaceIdBySceneKey[sceneKey],
              let surfaceBefore = before.liveSurfaces[surfaceId] else { return }
        do {
            let commit = try await commitLocalMutation(adapter: adapter, operation: "local.surface.close") { state, sequence in
                guard let surface = state.liveSurfaces[surfaceId] else {
                    throw SurfAceLocklessTopologyOperationError.surfaceNotFound(surfaceId)
                }
                #if os(iOS) || os(tvOS)
                let result = try SurfAceLocklessTopologyOperations.surfaceWindowFinalClose(
                    state: &state,
                    surfaceId: surfaceId,
                    expectedSurfaceSetRevision: state.surfaceSetRevision,
                    expectedTopologyRevision: surface.topologyRevision
                )
                #else
                let result = try SurfAceLocklessTopologyOperations.surfaceWindowClose(
                    state: &state,
                    surfaceId: surfaceId,
                    expectedSurfaceSetRevision: state.surfaceSetRevision,
                    expectedTopologyRevision: surface.topologyRevision,
                    origin: .explicitWindowClose
                )
                state.sceneSurfaceIds[sceneKey] = surfaceId
                #endif
                return .object([
                    "commitSequence": .integer(sequence),
                    "closedSequence": .integer(result.closedSequence),
                    "surfaceId": .string(surfaceId),
                    "surfaceSetRevision": .integer(result.surfaceSetRevision),
                    "tombstoneId": .string(result.tombstoneId),
                ])
            }
            guard case .object(let closeResult) = commit.result,
                  case .integer(let closedSequence) = closeResult["closedSequence"],
                  case .string(let tombstoneId) = closeResult["tombstoneId"] else {
                throw SurfAceLocklessAuthorityError.invalidState("local_surface_final_close_result")
            }
            for key in surfaceBefore.sceneKeys { removeSurfaceModel(sceneKey: key, persistProjection: false) }
            try projectLocklessAuthorityState(await adapter.snapshot())
            #if os(iOS) || os(tvOS)
            await fanoutLocklessCommittedEvent(
                op: "event.surface_removed",
                payload: .object([
                    "closedSequence": .integer(closedSequence),
                    "recoverable": .bool(false),
                    "surfaceId": .string(surfaceId),
                    "tombstoneId": .string(tombstoneId),
                ])
            )
            #else
            await fanoutLocklessCommittedEvent(
                op: "event.surface_removed",
                payload: .object(["recoverable": .bool(true), "surfaceId": .string(surfaceId)])
            )
            #endif
            await fanoutLocklessConsumable(scopeId: Self.locklessSurfaceScopeId(surfaceId), adapter: adapter)
            annotationPublisher?.notify()
            await drainControllerRetentionReclamations(adapter: adapter)
            surfAceLifecycleLog(
                "event=lockless_scene_final_close_commit \(surfAceDiagnosticFields([("scene_key", sceneKey), ("surface_id", surfaceId)]))"
            )
        } catch {
            endpointError = "Lockless scene final close failed: \(error.localizedDescription)"
        }
    }

    @discardableResult
    func closePaneLocally(surfaceId: String, paneId: Int) async throws -> String {
        try await runLocalWindowEdit(surfaceId) { [self] in
            try await commitLocalPaneClose(surfaceId: surfaceId, paneId: paneId)
        }
    }

    private func commitLocalPaneClose(surfaceId: String, paneId: Int) async throws -> String {
        let adapter = try locklessAuthorityForLocalMutation()
        let removedPane = pane(surfaceId: surfaceId, paneId: paneId)
        let commit = try await commitLocalMutation(adapter: adapter, operation: "local.pane.close") { state, sequence in
            guard let surface = state.liveSurfaces[surfaceId] else {
                throw SurfAceLocklessTopologyOperationError.surfaceNotFound(surfaceId)
            }
            #if os(iOS) || os(tvOS)
            let result = try SurfAceLocklessTopologyOperations.paneFinalClose(
                state: &state,
                surfaceId: surfaceId,
                paneId: Int64(paneId),
                expectedTopologyRevision: surface.topologyRevision
            )
            #else
            let result = try SurfAceLocklessTopologyOperations.paneClose(
                state: &state,
                surfaceId: surfaceId,
                paneId: Int64(paneId),
                expectedTopologyRevision: surface.topologyRevision,
                origin: .explicitPaneClose
            )
            #endif
            return .object([
                "commitSequence": .integer(sequence),
                "closedSequence": .integer(result.closedSequence),
                "paneId": .integer(result.paneId),
                "surfaceId": .string(surfaceId),
                "tombstoneId": .string(result.tombstoneId),
                "topologyRevision": .integer(result.topologyRevision),
            ])
        }
        guard case .object(let result) = commit.result,
              case .string(let tombstoneId) = result["tombstoneId"] else {
            throw SurfAceLocklessAuthorityError.invalidState("local_pane_close_result")
        }
        try projectLocklessAuthorityState(await adapter.snapshot())
        removedPane?.pendingFlushTask?.cancel()
        removedPane?.pendingFlushTask = nil
        #if os(iOS) || os(tvOS)
        await fanoutLocklessCommittedEvent(
            op: "event.pane_removed",
            payload: .object([
                "closedSequence": result["closedSequence"] ?? .null,
                "paneId": .integer(Int64(paneId)),
                "recoverable": .bool(false),
                "surfaceId": .string(surfaceId),
                "tombstoneId": .string(tombstoneId),
            ])
        )
        await fanoutLocklessConsumable(
            scopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: Int64(paneId)), adapter: adapter
        )
        annotationPublisher?.notify()
        #else
        await fanoutLocklessCommittedEvent(
            op: "event.pane_removed",
            payload: .object([
                "paneId": .integer(Int64(paneId)),
                "recoverable": .bool(true),
                "surfaceId": .string(surfaceId),
                "tombstoneId": .string(tombstoneId),
            ])
        )
        #endif
        await drainControllerRetentionReclamations(adapter: adapter)
        return tombstoneId
    }

    @discardableResult
    func restorePaneLocally(
        surfaceId: String,
        tombstoneId: String,
        anchorPaneId: Int,
        direction: String
    ) async throws -> Int {
        let adapter = try locklessAuthorityForLocalMutation()
        let paneClaim = try await claimRestoredPaneLabel(
            surfaceId: surfaceId, tombstoneId: tombstoneId, adapter: adapter
        )
        let commit = try await commitLocalMutation(adapter: adapter, operation: "local.pane.restore") { state, sequence in
            guard let surface = state.liveSurfaces[surfaceId] else {
                throw SurfAceLocklessTopologyOperationError.surfaceNotFound(surfaceId)
            }
            let result = try SurfAceLocklessTopologyOperations.paneRestore(
                state: &state,
                surfaceId: surfaceId,
                tombstoneId: tombstoneId,
                anchorPaneId: Int64(anchorPaneId),
                direction: direction,
                expectedTopologyRevision: surface.topologyRevision,
                assignedPaneLabel: paneClaim.label ?? 0,
                assignedPaneGeneration: paneClaim.generation
            )
            return .object([
                "commitSequence": .integer(sequence),
                "paneId": .integer(result.paneId),
                "paneLabel": .integer(result.paneLabel),
                "surfaceId": .string(surfaceId),
                "tombstoneId": .string(tombstoneId),
                "topologyRevision": .integer(result.topologyRevision),
            ])
        }
        guard case .object(let result) = commit.result,
              case .integer(let paneId) = result["paneId"] else {
            throw SurfAceLocklessAuthorityError.invalidState("local_pane_restore_result")
        }
        if let label = paneClaim.label {
            confirmedPaneLabels["\(surfaceId):\(paneClaim.lineageId)"] = label
        }
        try projectLocklessAuthorityState(await adapter.snapshot())
        await fanoutLocklessCommittedEvent(
            op: "event.pane_created",
            payload: .object([
                "paneId": .integer(paneId),
                "surfaceId": .string(surfaceId),
                "tombstoneId": .string(tombstoneId),
            ])
        )
        await drainControllerRetentionReclamations(adapter: adapter)
        return Int(paneId)
    }

    private func removeSurfaceModel(
        sceneKey: String,
        persistProjection: Bool,
        broadcastRemoval: Bool = true
    ) {
        sceneDisconnectObserversBySceneKey.removeValue(forKey: sceneKey)?.invalidate()
        guard let surfaceId = surfaceIdBySceneKey.removeValue(forKey: sceneKey),
              let surface = surfaceById.removeValue(forKey: surfaceId) else {
            return
        }

        if persistProjection {
            persistedSurfaceTopologies[surfaceId] = SurfAcePersistedSurfaceTopology(surface: surface)
            persistSurfaceTopologies()
        }
        surfAceLifecycleLog(
            "event=scene_disconnect \(surfAceDiagnosticFields([("pane_count", surface.panes.count), ("scene_key", sceneKey), ("surface_id", surfaceId)]))"
        )
        for pane in surface.panes {
            pane.pendingFlushTask?.cancel()
            pane.pendingFlushTask = nil
        }
        surfaces.removeAll { $0.surfaceId == surfaceId }

        if broadcastRemoval {
            broadcastLifecycleEvent(
                op: "event.surface_removed",
                payload: ["surfaceId": surfaceId]
            )
        }

        refreshBonjourTXT()
    }

    private func restoreConfirmedRegistryLabels(from state: SurfAceLocklessAuthorityState) {
        guard let binding = state.registryBinding, binding.clientId == identity?.clientId else { return }
        confirmedPaneLabels = Dictionary(uniqueKeysWithValues: state.liveSurfaces.values.flatMap { surface -> [(String, Int64)] in
            guard surface.windowLabelConfirmed != false else { return [] }
            return surface.panes.values.filter { $0.paneLabel > 0 }.map { pane in
                ("\(surface.surfaceId):\(pane.paneLineageId)", pane.paneLabel)
            }
        })
    }

    func restoreLocklessAuthority(reason: String) async {
        guard SurfAceLocklessTargetAdmission.platformPermitsLockless else { return }
        do {
            let adapter = try locklessAuthorityForLocalMutation()
            let recovered = try await adapter.recoverTargetWork { [weak self] work in
                guard let self else {
                    return SurfAceLocklessMaterializationOutcome(
                        errorCode: "materialization_failed", materializedState: nil, status: "failed"
                    )
                }
                return await self.materializeLocklessTargetWork(work)
            }
            let readiness = await adapter.readinessSnapshot()
            guard readiness.fullGenerationLoaded else {
                throw SurfAceLocklessAuthorityError.invalidState("generation_not_loaded")
            }
            guard readiness.targetWorkRecovered else {
                throw SurfAceLocklessAuthorityError.invalidState("target_work_not_recovered")
            }
            if reason == "process_start" { restoreConfirmedRegistryLabels(from: readiness.state) }
            try projectLocklessAuthorityState(readiness.state)
            for result in recovered {
                await fanoutLocklessTargetResult(result)
                await fanoutLocklessConsumable(
                    scopeId: Self.locklessSurfaceScopeId(result.surfaceId), adapter: adapter
                )
            }
            await drainControllerRetentionReclamations(adapter: adapter)
            surfAceLifecycleLog(
                "event=lockless_authority_restored \(surfAceDiagnosticFields([("generation", readiness.state.generation), ("reason", reason), ("target_work_recovered", readiness.targetWorkRecovered)]))"
            )
        } catch {
            endpointError = "Lockless authority restore failed: \(error.localizedDescription)"
            surfAceLifecycleLog(
                "event=lockless_authority_restore_failed \(surfAceDiagnosticFields([("error", error.localizedDescription), ("reason", reason)]))"
            )
        }
    }

    @ObservationIgnored private var authorityUIProjection = SurfAceLocklessUIProjectionCache()

    private func projectLocklessAuthorityState(
        _ state: SurfAceLocklessAuthorityState,
        connectedSceneKey: String? = nil,
        observedBrowserEntryId: String? = nil
    ) throws {
        var reidentifiedSurface = false
        for surface in surfaces {
            guard state.liveSurfaces[surface.surfaceId] == nil,
                  let replacementId = state.sceneSurfaceIds[surface.sceneKey],
                  replacementId != surface.surfaceId,
                  state.liveSurfaces[replacementId] != nil else { continue }
            let oldId = surface.surfaceId
            surfaceById.removeValue(forKey: oldId)
            surface.surfaceId = replacementId
            surfaceById[replacementId] = surface
            surfaceIdBySceneKey[surface.sceneKey] = replacementId
            identityMapping.surfacesBySceneKey[surface.sceneKey] = StoredSurfaceIdentity(surfaceId: replacementId)
            persistedSurfaceTopologies.removeValue(forKey: oldId)
            reidentifiedSurface = true
        }
        if reidentifiedSurface { persistIdentityMapping() }

        #if os(tvOS)
        // tvOS has one scene but retains every live logical fleet surface.
        for surface in surfaces where state.liveSurfaces[surface.surfaceId] == nil {
            surfaceById.removeValue(forKey: surface.surfaceId)
        }
        surfaces.removeAll { state.liveSurfaces[$0.surfaceId] == nil }
        for material in state.liveSurfaces.values where surfaceById[material.surfaceId] == nil {
            let surface = SurfAceSurfaceModel(sceneKey: "tv:" + material.surfaceId,
                surfaceId: material.surfaceId, windowLabel: "", name: "Surf Ace")
            surfaceById[material.surfaceId] = surface
            surfaces.append(surface)
        }
        #endif
        var projectedSurfaceIds = Set(surfaces.map(\.surfaceId))
        if let connectedSceneKey, let surfaceId = state.sceneSurfaceIds[connectedSceneKey] {
            projectedSurfaceIds.insert(surfaceId)
        }
        let topologies = try authorityUIProjection.topologies(from: state, surfaceIds: projectedSurfaceIds)

        if let connectedSceneKey,
           let surfaceId = state.sceneSurfaceIds[connectedSceneKey],
           let topology = topologies[surfaceId],
           surfaceById[surfaceId] == nil {
            let labelsConfirmed = state.registryBinding?.clientId == identity?.clientId
                && state.liveSurfaces[surfaceId]?.windowLabelConfirmed != false
            let surface = SurfAceSurfaceModel(
                sceneKey: connectedSceneKey,
                surfaceId: surfaceId,
                windowLabel: labelsConfirmed ? topology.windowLabel : "",
                name: topology.name
            )
            topology.apply(to: surface)
            surface.connectionBarState = centralConnectionState
            surface.centralConnectionError = centralConnectionError
            ensureActiveKeyboardPane(surface: surface)
            surfaceById[surfaceId] = surface
            surfaceIdBySceneKey[connectedSceneKey] = surfaceId
            surfaces.append(surface)
        }

        for surface in surfaces {
            guard let topology = topologies[surface.surfaceId] else { continue }
            let labelsConfirmed = state.registryBinding?.clientId == identity?.clientId
                && state.liveSurfaces[surface.surfaceId]?.windowLabelConfirmed != false
            project(topology: topology, onto: surface, labelsConfirmed: labelsConfirmed,
                    observedBrowserEntryId: observedBrowserEntryId)
            if let authoritySurface = state.liveSurfaces[surface.surfaceId] {
                surface.topologyEpoch = Int(authoritySurface.topologyRevision)
                surface.surfaceEpoch = Int(authoritySurface.surfaceRevision)
            }
            if reidentifiedSurface { persistSurfaceTopology(surfaceId: surface.surfaceId) }
        }
        if state.outbound != nil {
            projectOutboundAnnotationFeedback(state)
            projectOutboundBadges(state)
            #if !os(tvOS)
            if SurfAceFeatureFlags.browserControlEnabled {
                outboundBrowserControl.pruneInactivePanes(from: state)
            }
            #endif
            Task { @MainActor [weak self] in await self?.updateOutboundPresentation() }
        } else {
            projectAnnotationDeliveryFeedback(state)
        }
    }

    private func projectAnnotationDeliveryFeedback(_ state: SurfAceLocklessAuthorityState,
                                                    diagnostic: [String: String] = [:]) {
        // A committed local projection/queue update also supersedes suspended
        // diagnostic snapshots, not just a newer publisher callback.
        annotationFeedbackGeneration += 1
        for surface in surfaces {
            for pane in surface.panes {
                guard let authorityPane = state.liveSurfaces[surface.surfaceId]?.panes[String(pane.paneId)],
                      authorityPane.paneLineageId == pane.paneLineageId,
                      authorityPane.history.visible.contentId == pane.currentEntry.contentId,
                      authorityPane.history.visible.revision == Int64(pane.currentEntry.revision) else {
                    pane.annotationDeliveryStatus = nil
                    continue
                }
                var hasSavedStrokes = false
                if case .object(let annotations) = authorityPane.history.visible.annotations {
                    if case .object(let strokes)? = annotations["strokesById"] { hasSavedStrokes = !strokes.isEmpty }
                    if case .string(let drawing)? = annotations["drawingData"], !drawing.isEmpty { hasSavedStrokes = true }
                }
                pane.annotationDeliveryStatus = state.annotationPublisher?.deliveryStatus(
                    surfaceId: surface.surfaceId, paneId: pane.paneId,
                    contentId: pane.currentEntry.contentId, revision: pane.currentEntry.revision,
                    hasSavedStrokes: hasSavedStrokes, diagnostic: diagnostic
                ) ?? (hasSavedStrokes ? "Saved on device" : nil)
            }
        }
    }

    @ObservationIgnored private var annotationFeedbackGeneration = 0

    private func updateAnnotationDeliveryFeedback(_ fields: [String: String]) {
        guard let adapter = locklessAdapter else { return }
        annotationFeedbackGeneration += 1
        let generation = annotationFeedbackGeneration
        Task { @MainActor [weak self] in
            let snapshot = await adapter.snapshot()
            guard let self, self.annotationFeedbackGeneration == generation else { return }
            self.projectAnnotationDeliveryFeedback(snapshot, diagnostic: fields)
        }
    }

    func project(
        topology: SurfAcePersistedSurfaceTopology,
        onto surface: SurfAceSurfaceModel,
        labelsConfirmed: Bool = true,
        observedBrowserEntryId: String? = nil
    ) {
        surface.windowLabel = labelsConfirmed ? topology.windowLabel : ""
        surface.name = topology.name
        let projectedPaneIds = Set(topology.panes.map(\.paneId))
        for persistedPane in topology.panes {
            let pane = surface.panesById[persistedPane.paneId] ?? persistedPane.makePane()
            let confirmed = confirmedPaneLabels["\(surface.surfaceId):\(persistedPane.paneLineageId)"]
            pane.paneLabel = confirmed == Int64(persistedPane.paneLabel) ? persistedPane.paneLabel : 0
            pane.paneLineageId = persistedPane.paneLineageId
            pane.name = persistedPane.name
            pane.annotationMode = persistedPane.annotationMode ?? false
            pane.backStack = persistedPane.backStack ?? []
            let nextEntry = persistedPane.currentEntry ?? .empty()
            let visibleEntryChanged = pane.currentEntry.contentId != nextEntry.contentId
                || pane.currentEntry.revision != nextEntry.revision
            if visibleEntryChanged || pane.currentEntry.historyOwnerToken != nextEntry.historyOwnerToken
                || pane.annotationDoneContext?.paneLineageId != pane.paneLineageId {
                if let attempt = pane.annotationDoneContext {
                    pane.retireAnnotationDone(generation: attempt.generation)
                }
            }
            pane.currentEntry = nextEntry
            pane.forwardStack = persistedPane.forwardStack ?? []
            if committedOutboundState?.outbound != nil, case .browserURL = nextEntry.payload {
                updateOutboundBrowserControls(pane)
            }
            pane.currentTarget = persistedPane.currentTarget
            surface.panesById[persistedPane.paneId] = pane
            // Existing representables keep their bridge when authority state changes.
            // Publish a new visible revision, but never reload for receipt/label updates.
            if visibleEntryChanged {
                let adopted = nextEntry.contentId != nil && nextEntry.contentId == observedBrowserEntryId
                    && pane.bridge?.adoptBrowserEntry(nextEntry) == true
                if !adopted { pane.bridge?.render(entry: renderableEntry(nextEntry), restoreViewport: nil) }
                if committedOutboundState?.outbound != nil { restorePaneDrawing(surfaceId: surface.surfaceId, pane: pane) }
            }
            let browserResponses = (pane.backStack + [nextEntry] + pane.forwardStack)
                .filter { $0.requiresLiveBrowserDocument == true }.compactMap(\.contentId)
            pane.bridge?.retainBrowserResponses(for: Set(browserResponses))
        }
        surface.panesById = surface.panesById.filter { projectedPaneIds.contains($0.key) }
        surface.paneLayout = topology.paneLayout.runtimeNode
        ensureActiveKeyboardPane(surface: surface)
    }

    nonisolated private static func locklessJSON<T: Encodable>(_ value: T) throws -> SurfAceLocklessJSON {
        try JSONDecoder().decode(SurfAceLocklessJSON.self, from: JSONEncoder().encode(value))
    }

    private func ensureSceneDisconnectObservation(sceneKey: String, scene: UIScene) {
        if let observer = sceneDisconnectObserversBySceneKey[sceneKey] {
            observer.observe(sceneObject: scene)
            return
        }

        let observer = SurfAceSceneDisconnectObserver { [weak self] in
            self?.detachSurfaceForScene(sceneKey: sceneKey)
        }
        observer.observe(sceneObject: scene)
        sceneDisconnectObserversBySceneKey[sceneKey] = observer
    }

    func updateViewport(surfaceId: String, size: CGSize, scale: CGFloat) {
        guard let surface = surfaceById[surfaceId], size.width > 0, size.height > 0 else { return }
        let nextScale = max(scale, 1)
        if surface.viewportSize != size || surface.viewportScale != nextScale {
            surface.surfaceEpoch += 1
        }
        surface.viewportSize = size
        surface.viewportScale = nextScale
        refreshBonjourTXT()
    }

    func updatePaneGeometrySnapshot(
        surfaceId: String,
        paneId: Int,
        paneFrame: CGRect,
        contentViewport: CGRect,
        splitSpacing: CGFloat
    ) {
        guard let surface = surfaceById[surfaceId],
              let pane = surface.panesById[paneId],
              paneFrame.width > 0,
              paneFrame.height > 0,
              contentViewport.width > 0,
              contentViewport.height > 0 else {
            return
        }

        let candidate = SurfAcePaneGeometrySnapshot(
            paneId: paneId,
            paneInstanceId: pane.paneInstanceId,
            topologyEpoch: surface.topologyEpoch,
            surfaceEpoch: surface.surfaceEpoch,
            geometryRevision: pane.geometrySnapshot?.geometryRevision ?? 0,
            coordinateSpace: SurfAcePaneGeometrySnapshot.coordinateSpace,
            surfaceBounds: CGRect(origin: .zero, size: surface.viewportSize),
            paneFrame: paneFrame,
            contentViewport: contentViewport,
            splitSpacing: splitSpacing,
            scale: surface.viewportScale
        )

        guard pane.geometrySnapshot != candidate else { return }
        surface.geometryRevision += 1
        pane.geometrySnapshot = candidate.withGeometryRevision(surface.geometryRevision)
    }

    func attachPaneBridge(surfaceId: String, paneId: Int, bridge: any SurfAcePaneBridging,
                          preserveDisplay: Bool = false) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        pane.bridge = bridge
        if !preserveDisplay {
            bridge.render(entry: renderableEntry(pane.currentEntry), restoreViewport: nil)
        }
        surfAceLifecycleLog(
            "event=pane_bridge_attach \(surfAceDiagnosticFields([("content_id", pane.currentEntry.contentId), ("content_type", pane.currentEntry.contentType?.rawValue), ("pane_id", paneId), ("revision", pane.currentEntry.revision), ("surface_id", surfaceId)]))"
        )
        noteRenderDiagnostics(
            surfaceId: surfaceId,
            pane: pane,
            bridgeAttached: true,
            status: pane.currentEntry.contentId == nil ? "standby_rendered" : "render_requested",
            message: nil
        )
        restorePaneDrawing(surfaceId: surfaceId, pane: pane)
        bridge.setContentScale(pane.contentScale)
        bridge.setInteraction(annotationMode: pane.annotationMode, fingerDrawEnabled: pane.fingerDrawEnabled)
        if pane.currentEntry.contentType != .html,
           let reason = pane.pendingSnapshotHintReason {
            pane.pendingSnapshotHintReason = nil
            sendSnapshotHint(surfaceId: surfaceId, reason: reason)
        }
    }

    func detachPaneBridge(surfaceId: String, paneId: Int, bridge: (any SurfAcePaneBridging)? = nil) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        if let bridge, pane.bridge !== bridge {
            return
        }
        pane.bridge = nil
    }

    func setAnnotationMode(
        surfaceId: String,
        paneId: Int,
        enabled: Bool,
        fingerDrawEnabled: Bool,
        source: String? = nil
    ) {
        guard let requestedPane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        #if os(tvOS)
        guard requestedPane.htmlDiagnostic == nil else { return }
        #endif
        if !enabled {
            guard let generation = requestedPane.beginAnnotationDone() else { return }
            Task { @MainActor [weak requestedPane] in
                try? await Task.sleep(for: .seconds(15))
                requestedPane?.annotationDoneWaitExpired(generation: generation)
            }
        }
        let doneContext = !enabled ? requestedPane.annotationDoneContext : nil
        if let adapter = locklessAdapter {
            let key = "\(surfaceId):\(paneId)"
            if enabled { annotationReentryRequested.insert(key) }
            let previous = annotationModeTasks[key]
            annotationModeTasks[key] = Task { @MainActor in
                await previous?.value
                await annotationRecoveryTask?.value
                await annotationCommitTasks[key]?.value
                if !enabled {
                    await annotationStrokeTasks[key]?.value
                }
                await commitLocalAnnotationMode(
                    adapter: adapter,
                    surfaceId: surfaceId,
                    paneId: paneId,
                    enabled: enabled,
                    fingerDrawEnabled: fingerDrawEnabled,
                    source: source,
                    requestedPane: requestedPane,
                    doneContext: doneContext
                )
                if enabled { annotationReentryRequested.remove(key) }
            }
            return
        }
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        let wasEnabled = pane.annotationMode
        if enabled && !wasEnabled {
            // Same-context re-entry before the commit event is emitted keeps
            // the current frame open. Once drainPendingAnnotationCommit has
            // cleared this flag and sent the event, later re-entry starts the
            // next frame.
            pane.pendingAnnotationCommit = false
        }
        pane.annotationMode = enabled
        if let doneContext {
            pane.finishAnnotationDone(generation: doneContext.generation, failed: false)
        }
        pane.fingerDrawEnabled = enabled && fingerDrawEnabled
        pane.bridge?.setInteraction(annotationMode: pane.annotationMode, fingerDrawEnabled: pane.fingerDrawEnabled)
        let transitionSource = source ?? (enabled ? (fingerDrawEnabled ? "finger_button" : "annotation_button") : "done_button")
        surfAceLifecycleLog(
            "event=annotation_mode_changed \(surfAceDiagnosticFields([("surface_id", surfaceId), ("pane_id", paneId), ("enabled", pane.annotationMode), ("finger_draw_enabled", pane.fingerDrawEnabled), ("source", transitionSource)]))"
        )
        if wasEnabled && !enabled {
            requestAnnotationCommit(surfaceId: surfaceId, paneId: paneId)
            clearPaneDrawings(pane)
        }
    }

    func awaitAnnotationModeTransition(surfaceId: String, paneId: Int) async {
        await annotationModeTasks["\(surfaceId):\(paneId)"]?.value
    }

    func awaitAnnotationCommit(surfaceId: String, paneId: Int) async {
        await annotationCommitTasks["\(surfaceId):\(paneId)"]?.value
    }

    func awaitAnnotationDirectCompletion(surfaceId: String, paneId: Int) async {
        let key = "\(surfaceId):\(paneId)"
        await annotationFlushTasks[key]?.value
        await annotationCommitTasks[key]?.value
    }

    func awaitAnnotationStrokeCapture(surfaceId: String, paneId: Int) async {
        await annotationStrokeTasks["\(surfaceId):\(paneId)"]?.value
    }

    func awaitAnnotationRecovery() async {
        await annotationRecoveryTask?.value
    }

    func handlePencilContact(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        guard !pane.annotationMode else {
            activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
            return
        }
        setAnnotationMode(
            surfaceId: surfaceId,
            paneId: paneId,
            enabled: true,
            fingerDrawEnabled: false,
            source: "pencil_contact"
        )
    }

    func navigateHistory(surfaceId: String, paneId: Int, direction: HistoryDirection, expectedBrowserEntry: String? = nil) {
        if let adapter = locklessAdapter {
            orderOutboundWindowEdit([surfaceId]) { [self] in
                if let expectedBrowserEntry,
                   pane(surfaceId: surfaceId, paneId: paneId)?.currentEntry.contentId != expectedBrowserEntry {
                    return
                }
                await commitLocalHistoryNavigation(
                    adapter: adapter,
                    surfaceId: surfaceId,
                    paneId: paneId,
                    direction: direction
                )
            }
            return
        }
        guard let originalPane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        guard !originalPane.annotationMode else {
            originalPane.toast = "Finish annotation (Done) to navigate"
            return
        }

        switch direction {
        case .back:
            guard let previous = originalPane.backStack.popLast() else { return }
            originalPane.forwardStack.append(originalPane.currentEntry)
            originalPane.currentEntry = previous
        case .forward:
            guard let next = originalPane.forwardStack.popLast() else { return }
            originalPane.backStack.append(originalPane.currentEntry)
            originalPane.currentEntry = next
        }

        originalPane.bridge?.render(entry: renderableEntry(originalPane.currentEntry), restoreViewport: nil)
        restorePaneDrawing(surfaceId: surfaceId, pane: originalPane)
        originalPane.lastNavigationURL = originalPane.currentEntry.url
        UIAccessibility.post(
            notification: .announcement,
            argument: originalPane.currentCompositeProvenance().accessibilityLabel
        )
        if eventIsEnabled(surfaceId: surfaceId, eventName: "event.history_navigated") {
            sendEvent(
                surfaceId: surfaceId,
                op: "event.history_navigated",
                payload: [
                    "paneId": paneId,
                    "contentId": jsonValue(originalPane.currentEntry.contentId),
                    "revision": originalPane.currentEntry.revision,
                    "direction": direction == .back ? "back" : "forward",
                ]
            )
        }
    }

    func commitLocalHistoryNavigation(
        adapter: SurfAceLocklessRuntimeAdapter,
        surfaceId: String,
        paneId: Int,
        direction: HistoryDirection
    ) async {
        guard let originalPane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        guard !originalPane.annotationMode else {
            originalPane.toast = "Finish annotation (Done) to navigate"
            return
        }
        let directionValue = direction == .back ? "back" : "forward"
        do {
            _ = try await commitLocalMutation(adapter: adapter, operation: "local.history.\(directionValue)") { state, sequence in
                guard state.liveSurfaces[surfaceId]?.panes[String(paneId)] != nil else {
                    throw SurfAceLocklessAuthorityError.invalidState("local_history_pane")
                }
                guard try SurfAceLocklessContentOperations.navigate(
                    state: &state,
                    surfaceId: surfaceId,
                    paneId: Int64(paneId),
                    direction: directionValue == "back" ? .back : .forward
                ) != nil else {
                    return .object(["commitSequence": .integer(sequence), "noop": .bool(true)])
                }
                return .object([
                    "commitSequence": .integer(sequence),
                    "direction": .string(directionValue),
                    "paneId": .integer(Int64(paneId)),
                    "surfaceId": .string(surfaceId),
                ])
            }
            let state = await adapter.snapshot()
            try projectLocklessAuthorityState(state)
            guard let projectedPane = self.pane(surfaceId: surfaceId, paneId: paneId) else { return }
            // Projection publishes changed visible entries; do not reload them twice.
            restorePaneDrawing(surfaceId: surfaceId, pane: projectedPane)
            projectedPane.lastNavigationURL = projectedPane.currentEntry.url
            UIAccessibility.post(
                notification: .announcement,
                argument: projectedPane.currentCompositeProvenance().accessibilityLabel
            )
            await fanoutLocklessCommittedEvent(
                op: "event.history_navigated",
                payload: .object([
                    "direction": .string(directionValue),
                    "paneId": .integer(Int64(paneId)),
                    "revision": .integer(Int64(projectedPane.currentEntry.revision)),
                    "surfaceId": .string(surfaceId),
                ])
            )
            await drainControllerRetentionReclamations(adapter: adapter)
        } catch {
            originalPane.toast = "History navigation failed"
            endpointError = "Lockless history mutation failed: \(error.localizedDescription)"
        }
    }

    private func commitLocalAnnotationMode(
        adapter: SurfAceLocklessRuntimeAdapter,
        surfaceId: String,
        paneId: Int,
        enabled: Bool,
        fingerDrawEnabled: Bool,
        source: String?,
        requestedPane: SurfAcePaneModel,
        doneContext: SurfAcePaneModel.AnnotationDoneContext?
    ) async {
        guard let originalPane = pane(surfaceId: surfaceId, paneId: paneId), originalPane === requestedPane,
              doneContext.map({ originalPane.matchesAnnotationDone($0) }) ?? true else {
            if let doneContext { requestedPane.retireAnnotationDone(generation: doneContext.generation) }
            return
        }
        if adapter.committedRegistrationSnapshot().outbound != nil {
            await commitOutboundAnnotationMode(adapter, surfaceId: surfaceId, paneId: paneId, enabled: enabled,
                                               finger: fingerDrawEnabled, pane: originalPane, done: doneContext, send: source == "notes-send")
            return
        }
        let wasEnabled = originalPane.annotationMode
        let initialState = await adapter.snapshot()
        let expectedVisible = initialState.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible
        var durableFrame = initialState.annotationPublisher?
            .openFrame(surfaceId: surfaceId, paneId: paneId)
        if enabled, durableFrame?.directCommitAttempted == true,
           durableFrame?.directCommitDelivered != true {
            // A failed send may have reached a direct client. Retry the same
            // durable event ID before allowing another stroke into this frame.
            await resumeRequestedAnnotationSourceCommits(allowReentryForFrame: "\(surfaceId):\(paneId)")
            durableFrame = await adapter.snapshot().annotationPublisher?
                .openFrame(surfaceId: surfaceId, paneId: paneId)
            if durableFrame != nil {
                originalPane.toast = "Annotation finalization pending"
                return
            }
        }
        if enabled, let durableFrame, durableFrame.directCommitDelivered == true {
            await finalizeAnnotationSourceFrame(
                adapter: adapter, surfaceId: surfaceId, paneId: paneId,
                revision: durableFrame.revision ?? originalPane.currentEntry.revision,
                contentType: durableFrame.contentType ?? originalPane.currentEntry.contentType?.rawValue
            )
            if await adapter.snapshot().annotationPublisher?
                .openFrame(surfaceId: surfaceId, paneId: paneId)?.frameId == durableFrame.frameId {
                originalPane.toast = "Annotation finalization pending"
                return
            }
        }
        let cancelPendingSourceCommit = enabled && (
            originalPane.pendingAnnotationCommit ||
            (durableFrame?.commitRequested == true && durableFrame?.directCommitDelivered != true)
        )
        var localModeCommitted = false
        do {
            try await annotationModeMutationPreparation?(enabled)
            if let doneContext,
               (self.pane(surfaceId: surfaceId, paneId: paneId) !== requestedPane
                || !requestedPane.matchesAnnotationDone(doneContext)) {
                requestedPane.retireAnnotationDone(generation: doneContext.generation)
                return
            }
            _ = try await commitLocalMutation(adapter: adapter, operation: "local.annotation.mode") { state, sequence in
                guard var surface = state.liveSurfaces[surfaceId],
                      var authorityPane = surface.panes[String(paneId)] else {
                    throw SurfAceLocklessAuthorityError.invalidState("local_annotation_pane")
                }
                if let doneContext {
                    guard authorityPane.paneLineageId == doneContext.paneLineageId,
                          authorityPane.history.visible.contentId == doneContext.contentId,
                          authorityPane.history.visible.revision == Int64(doneContext.revision),
                          authorityPane.history.visible.historyEntryId == expectedVisible?.historyEntryId,
                          authorityPane.history.visible.lastVisibleSequence == expectedVisible?.lastVisibleSequence else {
                        throw SurfAceLocklessAuthorityError.invalidState("local_annotation_context_changed")
                    }
                }
                authorityPane.annotationMode = enabled
                surface.panes[String(paneId)] = authorityPane
                surface.surfaceRevision += 1
                state.liveSurfaces[surfaceId] = surface
                if var publisher = state.annotationPublisher {
                    // Re-entry cancels a requested source commit only while the
                    // direct commit boundary is still pending. Once emitted,
                    // the source frame must finish even if drawing resumes.
                    if !enabled || cancelPendingSourceCommit {
                        publisher.setFrameCommitRequested(surfaceId: surfaceId, paneId: paneId,
                                                          requested: !enabled)
                    }
                    state.annotationPublisher = publisher
                }
                return .object([
                    "commitSequence": .integer(sequence),
                    "enabled": .bool(enabled),
                    "paneId": .integer(Int64(paneId)),
                    "surfaceId": .string(surfaceId),
                ])
            }
            localModeCommitted = true
            try projectLocklessAuthorityState(await adapter.snapshot())
            await annotationModeProjectionObserver?(enabled)
            guard let projectedPane = self.pane(surfaceId: surfaceId, paneId: paneId) else { return }
            if let doneContext,
               (projectedPane !== requestedPane || !projectedPane.matchesAnnotationDone(doneContext)) {
                requestedPane.retireAnnotationDone(generation: doneContext.generation)
                return
            }
            if enabled && !wasEnabled {
                // Cancel only a not-yet-emitted commit. After the event has
                // been emitted, pendingAnnotationCommit is already false and
                // this transition begins a new frame.
                projectedPane.pendingAnnotationCommit = false
            }
            activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
            projectedPane.fingerDrawEnabled = enabled && fingerDrawEnabled
            projectedPane.bridge?.setInteraction(
                annotationMode: projectedPane.annotationMode,
                fingerDrawEnabled: projectedPane.fingerDrawEnabled
            )
            let transitionSource = source ?? (enabled ? (fingerDrawEnabled ? "finger_button" : "annotation_button") : "done_button")
            surfAceLifecycleLog(
                "event=annotation_mode_changed \(surfAceDiagnosticFields([("surface_id", surfaceId), ("pane_id", paneId), ("enabled", projectedPane.annotationMode), ("finger_draw_enabled", projectedPane.fingerDrawEnabled), ("source", transitionSource)]))"
            )
            if let doneContext {
                projectedPane.finishAnnotationDone(generation: doneContext.generation,
                                                   failed: false, localSaveProven: true)
            }
            if wasEnabled && !enabled {
                requestAnnotationCommit(surfaceId: surfaceId, paneId: paneId)
                clearPaneDrawings(projectedPane)
            }
            await fanoutLocklessCommittedEvent(
                op: "event.annotation_mode_changed",
                payload: .object([
                    "enabled": .bool(enabled),
                    "paneId": .integer(Int64(paneId)),
                    "surfaceId": .string(surfaceId),
                ])
            )
            await drainControllerRetentionReclamations(adapter: adapter)
        } catch {
            if let doneContext {
                let applied = originalPane.finishAnnotationDone(generation: doneContext.generation,
                                                                 failed: !localModeCommitted,
                                                                 localSaveProven: localModeCommitted)
                if applied && localModeCommitted {
                    originalPane.annotationDoneError = "Saved on device; local display update is pending."
                }
                if !applied { return }
            }
            originalPane.toast = "Annotation change failed"
            endpointError = "Lockless annotation mutation failed: \(error.localizedDescription)"
        }
    }

    func reloadPane(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return
        }
        if case .browserURL = pane.currentEntry.payload {
            pane.bridge?.reloadBrowserURL()
        }
    }

    func scaleActivePaneContent(_ action: SurfAceContentScaleAction) {
        scaleActivePaneContent(surfaceId: nil, action: action)
    }

    func scaleActivePaneContent(surfaceId: String?, action: SurfAceContentScaleAction) {
        let surface = if let surfaceId {
            surfaceById[surfaceId]
        } else {
            surfaces.first
        }
        guard let surface,
              let activePaneId = surface.activeKeyboardPaneId else {
            return
        }
        scalePaneContent(surfaceId: surface.surfaceId, paneId: activePaneId, action: action)
    }

    func scalePaneContent(surfaceId: String, paneId: Int, action: SurfAceContentScaleAction) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              surfAcePaneContentCanScale(pane.currentEntry),
              !pane.annotationMode else {
            return
        }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        pane.contentScale = surfAceNextContentScale(pane.contentScale, action: action)
        pane.bridge?.setContentScale(pane.contentScale)
    }

    func browserGoBack(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return
        }
        guard case .browserURL = pane.currentEntry.payload else { return }
        if committedOutboundState?.outbound != nil {
            guard pane.canBrowserGoBack, let entryId = pane.currentEntry.contentId else { return }
            navigateHistory(surfaceId: surfaceId, paneId: paneId, direction: .back, expectedBrowserEntry: entryId)
        } else {
            pane.bridge?.browserGoBack()
        }
    }

    func browserGoForward(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return
        }
        guard case .browserURL = pane.currentEntry.payload else { return }
        if committedOutboundState?.outbound != nil {
            guard pane.canBrowserGoForward, let entryId = pane.currentEntry.contentId else { return }
            navigateHistory(surfaceId: surfaceId, paneId: paneId, direction: .forward, expectedBrowserEntry: entryId)
        } else {
            pane.bridge?.browserGoForward()
        }
    }

    func reportBrowserFormReplayUnavailable(surfaceId: String, paneId: Int) {
        pane(surfaceId: surfaceId, paneId: paneId)?.toast = "Form response unavailable"
    }

    func handleBrowserNavigationStateChanged(surfaceId: String, paneId: Int, canGoBack: Bool, canGoForward: Bool) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        guard case .browserURL = pane.currentEntry.payload else {
            if pane.canBrowserGoBack || pane.canBrowserGoForward {
                pane.canBrowserGoBack = false
                pane.canBrowserGoForward = false
            }
            return
        }
        if committedOutboundState?.outbound != nil {
            updateOutboundBrowserControls(pane)
        } else {
            pane.canBrowserGoBack = canGoBack
            pane.canBrowserGoForward = canGoForward
        }
    }

    private func updateOutboundBrowserControls(_ pane: SurfAcePaneModel) {
        func isBrowser(_ entry: SurfAcePaneEntry?) -> Bool {
            guard let entry, case .browserURL = entry.payload else { return false }
            return true
        }
        pane.canBrowserGoBack = isBrowser(pane.backStack.last)
        pane.canBrowserGoForward = isBrowser(pane.forwardStack.last)
    }

    func activateKeyboardPane(surfaceId: String, paneId: Int) {
        guard let surface = surfaceById[surfaceId],
              surface.panesById[paneId] != nil else { return }
        surface.activeKeyboardPaneId = paneId
    }

    func clearToast(surfaceId: String, paneId: Int) {
        pane(surfaceId: surfaceId, paneId: paneId)?.toast = nil
    }

    func handleSelectionChanged(surfaceId: String, paneId: Int, text: String, rect: CGRect?) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              let contentId = pane.currentEntry.contentId,
              let rect,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              eventIsEnabled(surfaceId: surfaceId, eventName: "event.selection") else {
            return
        }

        let selection = SurfAceSelection.text(text.prefix(maxVisibleTextBytes).description, boundingRect: rect.surfAceRect)
        pane.lastSelection = selection
        sendEvent(
            surfaceId: surfaceId,
            op: "event.selection",
            payload: [
                "paneId": paneId,
                "contentId": contentId,
                "revision": pane.currentEntry.revision,
                "selection": jsonObject(fromEncodable: selection) ?? NSNull(),
            ]
        )
    }

    func handleScrollSettled(surfaceId: String, paneId: Int, viewport: SurfAceViewport, visibleText: String) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        pane.lastViewport = viewport
        pane.lastVisibleText = visibleText
        if eventIsEnabled(surfaceId: surfaceId, eventName: "event.scroll"),
           let contentId = pane.currentEntry.contentId {
            sendEvent(
                surfaceId: surfaceId,
                op: "event.scroll",
                payload: [
                    "paneId": paneId,
                    "contentId": contentId,
                    "revision": pane.currentEntry.revision,
                    "phase": "settled",
                    "viewport": jsonObject(fromEncodable: viewport) ?? NSNull(),
                    "visibleText": visibleText.prefix(maxVisibleTextBytes).description,
                ]
            )
        }
        if let reason = pane.pendingSnapshotHintReason {
            pane.pendingSnapshotHintReason = nil
            sendSnapshotHint(surfaceId: surfaceId, reason: reason)
        }
    }

    func handlePDFPageChanged(surfaceId: String, paneId: Int, page: Int, totalPages: Int, pageText: String?) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              let contentId = pane.currentEntry.contentId else {
            return
        }

        let normalizedText = pageText?.prefix(maxVisibleTextBytes).description
        if pane.lastPage?.page == page, pane.lastPage?.totalPages == totalPages {
            pane.lastVisibleText = normalizedText ?? pane.lastVisibleText
            return
        }

        pane.lastPage = (page, totalPages, normalizedText)
        pane.lastVisibleText = normalizedText ?? ""
        guard eventIsEnabled(surfaceId: surfaceId, eventName: "event.page") else { return }

        sendEvent(
            surfaceId: surfaceId,
            op: "event.page",
            payload: [
                "paneId": paneId,
                "contentId": contentId,
                "revision": pane.currentEntry.revision,
                "page": page,
                "totalPages": totalPages,
                "pageText": jsonValue(normalizedText),
            ]
        )
    }

    func handleTapEvent(surfaceId: String, paneId: Int, kind: String, position: SurfAcePoint, nearestContent: String) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              let contentId = pane.currentEntry.contentId,
              eventIsEnabled(surfaceId: surfaceId, eventName: "event.tap") else {
            return
        }

        sendEvent(
            surfaceId: surfaceId,
            op: "event.tap",
            payload: [
                "paneId": paneId,
                "contentId": contentId,
                "revision": pane.currentEntry.revision,
                "kind": kind == "long_press" ? "long_press" : "tap",
                "position": jsonObject(fromEncodable: position) ?? NSNull(),
                "nearestContent": nearestContent.prefix(maxVisibleTextBytes).description,
            ]
        )
    }

    func orderOutboundBrowserVisit(surfaceId: String, paneId: Int, contentId: String,
                                   allow: @escaping @MainActor (Bool) -> Void) -> Bool {
        guard let adapter = locklessAdapter, adapter.committedRegistrationSnapshot().outbound != nil else { return false }
        orderOutboundWindowEdit([surfaceId]) {
            let material = adapter.committedRegistrationSnapshot().liveSurfaces[surfaceId]?.panes[String(paneId)]
            allow(material?.history.visible.contentId == contentId && material?.annotationMode == false)
        }
        return true
    }

    func commitOutboundBrowserVisit(surfaceId: String, paneId: Int, contentId: String, url: URL,
                                    requiresLiveDocument: Bool,
                                    isCurrent: @escaping @MainActor () -> Bool) {
        guard let adapter = locklessAdapter else { return }
        orderOutboundWindowEdit([surfaceId]) { [self] in
            guard isCurrent() else { return }
            do {
                let changed = try await adapter.outboundEdit { state in
                    try SurfAceOutboundCommands.recordBrowserVisit(url, requiresLiveDocument: requiresLiveDocument,
                                                                  surfaceId: surfaceId, paneId: Int64(paneId),
                                                                  expectedContentId: contentId, state: &state)
                }
                guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
                if let changed {
                    try projectLocklessAuthorityState(adapter.committedRegistrationSnapshot(),
                                                       observedBrowserEntryId: isCurrent() ? changed : nil)
                    pane.bridge?.observeBrowserPresentation(contentId: changed)
                } else if isCurrent() {
                    if pane.currentEntry.contentId == contentId, pane.currentEntry.url == url.absoluteString,
                       !pane.annotationMode {
                        pane.bridge?.observeBrowserPresentation(contentId: contentId)
                    } else {
                        pane.bridge?.render(entry: renderableEntry(pane.currentEntry), restoreViewport: nil)
                    }
                }
            } catch {
                let pane = pane(surfaceId: surfaceId, paneId: paneId)
                pane?.toast = error.localizedDescription
                if let pane, isCurrent() { pane.bridge?.render(entry: renderableEntry(pane.currentEntry), restoreViewport: nil) }
            }
        }
    }

    func handleNavigationEvent(surfaceId: String, paneId: Int, url: String, sentAt: Int64?) {
        guard committedOutboundState?.outbound == nil, let pane = pane(surfaceId: surfaceId, paneId: paneId),
              pane.currentEntry.contentType == .html,
              let contentId = pane.currentEntry.contentId,
              let normalized = normalizeURL(url) else {
            return
        }
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return
        }

        let previousEntry = pane.currentEntry
        if !surfAceEntryIsVisibleEmpty(previousEntry) {
            pane.backStack.append(previousEntry)
            trimVisibleHistory(pane)
        }
        pane.forwardStack.removeAll()
        pane.currentEntry = .browserURL(
            targetId: contentId,
            targetEpoch: previousEntry.revision,
            url: normalized,
            title: previousEntry.title
        )
        pane.lastNavigationURL = normalized
        sendEvent(
            surfaceId: surfaceId,
            op: "event.navigation",
            payload: [
                "paneId": paneId,
                "contentId": contentId,
                "revision": pane.currentEntry.revision,
                "url": normalized,
            ],
            sentAt: sentAt
        )
    }

    func handleNewStrokes(
        surfaceId: String,
        paneId: Int,
        strokes: [SurfAceStroke],
        drawingData: Data
    ) {
        #if os(tvOS)
        guard pane(surfaceId: surfaceId, paneId: paneId)?.htmlDiagnostic == nil else { return }
        #endif
        if let adapter = locklessAdapter, !strokes.isEmpty {
            runtimeFleetTrace(["type": .string("annotationStrokeReceived"), "strokeCount": .integer(Int64(strokes.count))])
            let key = "\(surfaceId):\(paneId)"
            let previous = annotationStrokeTasks[key]
            let opening = pane(surfaceId: surfaceId, paneId: paneId)?.annotationDonePending == false
                ? annotationModeTasks[key] : nil
            annotationStrokeTasks[key] = Task { @MainActor in
                await previous?.value
                await opening?.value
                await commitLocalStrokes(
                    adapter: adapter,
                    surfaceId: surfaceId,
                    paneId: paneId,
                    strokes: strokes,
                    drawingData: drawingData
                )
            }
            return
        }
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId), !strokes.isEmpty else { return }

        if !pane.annotationMode {
            setAnnotationMode(
                surfaceId: surfaceId,
                paneId: paneId,
                enabled: true,
                fingerDrawEnabled: false,
                source: "pencil_stroke"
            )
        }

        pane.currentEntry.drawingData = drawingData
        for stroke in strokes {
            pane.currentEntry.strokesById[stroke.strokeId] = stroke
            if let existingIndex = pane.pendingFlushStrokes.firstIndex(where: { $0.strokeId == stroke.strokeId }) {
                pane.pendingFlushStrokes[existingIndex] = stroke
            } else {
                pane.pendingFlushStrokes.append(stroke)
            }
        }

        let now = timestampNow()
        if pane.firstPendingStrokeAt == nil {
            pane.firstPendingStrokeAt = strokes.first?.points.first?.timestamp ?? now
        }
        pane.lastPendingStrokeAt = strokes.last?.points.last?.timestamp ?? now
        scheduleDrawingFlush(surfaceId: surfaceId, paneId: paneId)
    }

    private func commitLocalStrokes(
        adapter: SurfAceLocklessRuntimeAdapter,
        surfaceId: String,
        paneId: Int,
        strokes: [SurfAceStroke],
        drawingData: Data
    ) async {
        do {
            guard let sourcePane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
            #if os(tvOS)
            guard sourcePane.htmlDiagnostic == nil else { return }
            #endif
            if adapter.committedRegistrationSnapshot().outbound != nil {
                try await commitOutboundStrokes(adapter, surfaceId: surfaceId, pane: sourcePane,
                                                strokes: strokes, drawingData: drawingData)
                return
            }
            let existingFrame = await adapter.snapshot().annotationPublisher?
                .openFrame(surfaceId: surfaceId, paneId: paneId)
            let background = existingFrame == nil
                ? await sourcePane.bridge?.fetchAnnotationBackgroundSnapshot() : nil
            let sourceContentId = sourcePane.currentEntry.contentId ?? ""
            let sourceContentType = sourcePane.currentEntry.contentType?.rawValue
            let sourceRevision = sourcePane.currentEntry.revision
            let sourceURL = sourcePane.currentEntry.url
            let sourceContextKey = sourceURL ?? sourceContentId
            let sourceOpenedAt = strokes.first?.points.first?.timestamp ?? timestampNow()
            let sourceOffset = SurfAceAnnotationOpenFrame.Offset(
                x: background?.viewport.scrollOffset.x ?? sourcePane.lastViewport.scrollOffset.x,
                y: background?.viewport.scrollOffset.y ?? sourcePane.lastViewport.scrollOffset.y
            )
            let sourceViewport = SurfAceAnnotationOpenFrame.Viewport(
                width: max(1, Int((background?.viewport.visibleRect.width ?? sourcePane.lastViewport.visibleRect.width).rounded())),
                height: max(1, Int((background?.viewport.visibleRect.height ?? sourcePane.lastViewport.visibleRect.height).rounded())),
                scale: Double(sourcePane.geometrySnapshot?.scale ?? surfaceById[surfaceId]?.viewportScale ?? 1)
            )
            let sourceImage = background?.imageBase64 ?? ""
            let sourceStrokes = strokes.map(Self.annotationFrameStroke)
            let sourceViewportJSON = try JSONEncoder().encode(sourcePane.lastViewport)
            let sourceViewportText = String(decoding: sourceViewportJSON, as: UTF8.self)
            let serializedStrokes = try Self.locklessJSON(
                Dictionary(uniqueKeysWithValues: strokes.map { ($0.strokeId, $0) })
            )
            let saved = try await commitLocalMutation(adapter: adapter, operation: "local.annotation.stroke") { state, sequence in
                guard var surface = state.liveSurfaces[surfaceId],
                      var authorityPane = surface.panes[String(paneId)],
                      case .object(var annotations) = authorityPane.history.visible.annotations,
                      case .object(let incomingStrokes) = serializedStrokes else {
                    throw SurfAceLocklessAuthorityError.invalidState("local_annotation_material")
                }
                var storedStrokes: [String: SurfAceLocklessJSON]
                if case .object(let existingStrokes) = annotations["strokesById"] {
                    storedStrokes = existingStrokes
                } else {
                    storedStrokes = [:]
                }
                for (strokeId, stroke) in incomingStrokes {
                    storedStrokes[strokeId] = stroke
                }
                annotations["drawingData"] = .string(drawingData.base64EncodedString())
                annotations["strokesById"] = .object(storedStrokes)
                authorityPane.annotationMode = true
                authorityPane.history.visible.annotations = .object(annotations)
                surface.panes[String(paneId)] = authorityPane
                surface.surfaceRevision += 1
                state.liveSurfaces[surfaceId] = surface
                if var publisher = state.annotationPublisher {
                    do {
                        _ = try publisher.beginFrame(
                            surfaceId: surfaceId, paneId: paneId, contextKey: sourceContextKey,
                            contentId: sourceContentId, contentType: sourceContentType,
                            revision: sourceRevision, url: sourceURL, scrollOffset: sourceOffset,
                            viewport: sourceViewport, openedAt: sourceOpenedAt, image: sourceImage
                        )
                        for sourceStroke in sourceStrokes {
                            try publisher.recordStroke(surfaceId: surfaceId, paneId: paneId,
                                                       stroke: sourceStroke,
                                                       sourceViewport: sourceViewportText)
                        }
                    } catch {
                        // Publisher capacity cannot block the direct client stroke mutation.
                    }
                    state.annotationPublisher = publisher
                }
                return .object([
                    "commitSequence": .integer(sequence),
                    "paneId": .integer(Int64(paneId)),
                    "strokeCount": .integer(Int64(strokes.count)),
                    "surfaceId": .string(surfaceId),
                    "frameId": state.annotationPublisher?.openFrame(surfaceId: surfaceId, paneId: paneId).map { .string($0.frameId) } ?? .null,
                    "clientId": state.annotationPublisher.map { .string($0.clientId) } ?? .null,
                    "sourceEpoch": state.annotationPublisher.map { .string($0.sourceEpoch) } ?? .null,
                ])
            }
            if case .object(let result) = saved.result {
                var fields: [(String, CustomStringConvertible?)] = [
                    ("at", Self.annotationSourceTimestamp()), ("commit_sequence", saved.commitSequence),
                    ("surface_id", surfaceId), ("pane_id", paneId)
                ]
                for (key, name) in [("frameId", "frame_id"), ("clientId", "client_id"), ("sourceEpoch", "source_epoch")] {
                    if case .string(let value) = result[key] { fields.append((name, value)) }
                }
                surfAceServerRuntimeLog("event=annotation_saved \(surfAceDiagnosticFields(fields))")
            }
            try projectLocklessAuthorityState(await adapter.snapshot())
            guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
            pane.fingerDrawEnabled = false
            pane.bridge?.setInteraction(annotationMode: true, fingerDrawEnabled: false)
            for stroke in strokes {
                if let existingIndex = pane.pendingFlushStrokes.firstIndex(where: { $0.strokeId == stroke.strokeId }) {
                    pane.pendingFlushStrokes[existingIndex] = stroke
                } else {
                    pane.pendingFlushStrokes.append(stroke)
                }
            }
            let now = timestampNow()
            if pane.firstPendingStrokeAt == nil {
                pane.firstPendingStrokeAt = strokes.first?.points.first?.timestamp ?? now
            }
            pane.lastPendingStrokeAt = strokes.last?.points.last?.timestamp ?? now
            scheduleDrawingFlush(surfaceId: surfaceId, paneId: paneId)
            await drainControllerRetentionReclamations(adapter: adapter)
        } catch {
            runtimeFleetTrace(["type": .string("annotationStrokeError"), "message": .string(error.localizedDescription)])
            endpointError = "Annotation stroke save failed: \(error.localizedDescription)"
            pane(surfaceId: surfaceId, paneId: paneId)?.toast = endpointError
        }
    }

    private static func annotationFrameStroke(_ stroke: SurfAceStroke) -> SurfAceAnnotationFrameStroke {
        let xs = stroke.points.map(\.x)
        let ys = stroke.points.map(\.y)
        let minX = xs.min() ?? 0
        let minY = ys.min() ?? 0
        return SurfAceAnnotationFrameStroke(
            strokeId: stroke.strokeId,
            points: stroke.points.map { .init(x: $0.x, y: $0.y, pressure: $0.pressure) },
            bbox: .init(x: minX, y: minY, width: (xs.max() ?? minX) - minX,
                        height: (ys.max() ?? minY) - minY),
            startedAt: stroke.points.first?.timestamp ?? 0,
            endedAt: stroke.points.last?.timestamp ?? 0
        )
    }

    enum HistoryDirection {
        case back
        case forward
    }

    private func observeLifecycle() {
        NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                await self?.handleDidEnterBackground()
            }
        }
        NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                await self?.handleWillEnterForeground()
            }
        }
    }

    func handleDidEnterBackground() async {
        surfAceLifecycleLog(
            "event=app_background \(surfAceDiagnosticFields([("controller_connections", locklessConnectionsByConnectionUUID.count), ("surface_count", surfaces.count)]))"
        )
        outboundSession.setActive(false)
    }

    private func closeLocklessConnectionsForLifecycle(reason: String) async {
        let connections = locklessConnectionsByConnectionUUID
        locklessConnectionsByConnectionUUID.removeAll()
        for connectionToken in connections.keys.sorted() {
            guard let connection = connections[connectionToken] else { continue }
            await connection.socket.close(code: 1000, reason: reason)
            try? await locklessAdapter?.disconnect(
                connectionToken: connectionToken,
                disconnectedAt: timestampNow()
            )
            if let locklessAdapter {
                await drainControllerRetentionReclamations(adapter: locklessAdapter)
            }
        }
    }

    func handleWillEnterForeground() async {
        surfAceLifecycleLog(
            "event=app_foreground \(surfAceDiagnosticFields([("surface_count", surfaces.count)]))"
        )
        if enableFleetDiscovery { outboundSession.setActive(true) }
        foregroundCompletion?()
    }

    private func locklessHeartbeatResponse(id: String, payload: [String: Any]) -> [String: Any] {
        guard let nonce = payload["nonce"] as? String, !nonce.isEmpty else {
            return locklessAdapterErrorResult(op: "heartbeat.ping", id: id, error: .invalidAdmission).responseObject
        }
        return ["v": 1, "type": "response", "op": "heartbeat.ping", "id": id,
                "ok": true, "sentAt": timestampNow(), "payload": ["nonce": nonce]]
    }

    private func windowLabelConfirmations(_ state: SurfAceLocklessAuthorityState) -> [String: Bool] {
        let bindingExists = state.registryBinding?.clientId == identity?.clientId
        var result = Dictionary(uniqueKeysWithValues: state.liveSurfaces.values.map {
            ($0.surfaceId, bindingExists && $0.windowLabelConfirmed != false)
        })
        for tombstone in state.surfaceTombstones {
            result[tombstone.surface.surfaceId] = bindingExists && tombstone.surface.windowLabelConfirmed != false
        }
        return result
    }

    private func publicPaneLabelProjection(
        _ value: Any,
        surfaceId: String? = nil,
        windowLabelConfirmations: [String: Bool] = [:]
    ) -> Any {
        if let object = value as? [String: Any] {
            let objectSurfaceId = object["surfaceId"] as? String
            let scope = objectSurfaceId ?? surfaceId
            var projected: [String: Any] = [:]
            for (key, child) in object {
                if key == "windowLabel" {
                    let confirmed = objectSurfaceId.map { windowLabelConfirmations[$0] == true } ?? false
                    projected[key] = confirmed ? child : NSNull()
                } else if key == "paneLabel" {
                    let lineage = object["paneLineageId"] as? String
                    let number = (child as? NSNumber)?.int64Value
                    if let scope, let lineage, let number, number > 0,
                       confirmedPaneLabels["\(scope):\(lineage)"] == number {
                        projected[key] = number
                    } else {
                        projected[key] = NSNull()
                    }
                } else {
                    projected[key] = publicPaneLabelProjection(
                        child, surfaceId: scope, windowLabelConfirmations: windowLabelConfirmations
                    )
                }
            }
            return projected
        }
        if let array = value as? [Any] {
            return array.map {
                publicPaneLabelProjection(
                    $0, surfaceId: surfaceId, windowLabelConfirmations: windowLabelConfirmations
                )
            }
        }
        return value
    }

    private func processLocklessRequest(
        op: String,
        id: String,
        payload: [String: Any],
        connectionUUID: String
    ) async -> SurfAceProcessedRequestResult {
        guard let adapter = locklessAdapter else {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(op: op, id: id, code: "not_paired", message: "pair.request required")
            )
        }
        do {
            let responsePayload: Any
            switch op {
            case "surfaces.list":
                let snapshot = await adapter.snapshot()
                responsePayload = [
                    "surfaceSetRevision": snapshot.surfaceSetRevision,
                    "surfaceTombstones": snapshot.surfaceTombstones.map {
                        publicPaneLabelProjection(
                            Self.foundationJSON(SurfAceLocklessControlProjection.tombstone($0)),
                            windowLabelConfirmations: windowLabelConfirmations(snapshot)
                        )
                    },
                    "surfaces": snapshot.liveSurfaces.values.sorted { $0.surfaceId < $1.surfaceId }
                        .map { publicPaneLabelProjection(
                            Self.foundationJSON(SurfAceLocklessControlProjection.surface($0)),
                            windowLabelConfirmations: windowLabelConfirmations(snapshot)
                        ) },
                ]
            case "panes.list":
                let snapshot = await adapter.snapshot()
                guard let surfaceId = payload["surfaceId"] as? String,
                      let surface = snapshot.liveSurfaces[surfaceId] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                responsePayload = [
                    "panes": try surface.panes.values.sorted { $0.paneId < $1.paneId }.map { pane in
                        guard var value = Self.foundationJSON(SurfAceLocklessControlProjection.pane(pane)) as? [String: Any] else {
                            throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                        }
                        let confirmed = confirmedPaneLabels["\(surfaceId):\(pane.paneLineageId)"] == pane.paneLabel
                        value["paneLabel"] = confirmed ? pane.paneLabel as Any : NSNull()
                        value["paneAddress"] = confirmed ? "\(surface.windowLabel)\(pane.paneLabel)" : ""
                        return value
                    },
                    "surfaceId": surfaceId,
                        "windowLabel": snapshot.registryBinding?.clientId == identity?.clientId
                            && surface.windowLabelConfirmed != false
                            ? surface.windowLabel as Any : NSNull(),
                    "topologyRevision": surface.topologyRevision,
                    "topology": Self.foundationJSON(surface.topology),
                ]
            case "operation.receipt.sync":
                guard let requestIds = payload["requestIds"] as? [String] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                responsePayload = [
                    "resolutions": try await adapter.resolveReceipts(
                        connectionToken: connectionUUID,
                        requestIds: requestIds
                    ).map(Self.foundationJSON),
                ]
            case "operation.receipt.ack":
                let acknowledgement = try SurfAceLocklessRuntimeAdapter.receiptAcknowledgement(payload)
                let accepted = try await adapter.acknowledgeReceipts(
                    connectionToken: connectionUUID,
                    requestIds: [acknowledgement.requestId],
                    release: acknowledgement.release
                )
                responsePayload = ["accepted": accepted, "requestId": acknowledgement.requestId]
            case "consumable.sync":
                guard let scopeIds = payload["scopeIds"] as? [String] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                responsePayload = [
                    "snapshots": try await adapter.consumableSnapshots(
                        connectionToken: connectionUUID, scopeIds: scopeIds
                    ).map(Self.jsonObject),
                ]
            case "consumable.ack":
                guard let scopeId = payload["scopeId"] as? String,
                      let cursor = Self.int64(payload["cursor"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                try await adapter.acknowledgeConsumable(
                    connectionToken: connectionUUID,
                    scopeId: scopeId,
                    cursor: cursor,
                    gapGeneration: Self.int64(payload["gapGeneration"])
                )
                responsePayload = ["acceptedCursor": cursor, "scopeId": scopeId]
            case "annotations.remove":
                return await handleLocklessAnnotationsRemove(
                    id: id,
                    payload: payload,
                    connectionUUID: connectionUUID,
                    adapter: adapter
                )
            case "snapshot.get":
                return await handleLocklessSnapshotGet(id: id, payload: payload, adapter: adapter)
            case "target.apply":
                return await handleLocklessTargetApply(
                    id: id, payload: payload, connectionUUID: connectionUUID, adapter: adapter
                )
            case "content.set", "content.append", "content.patch", "content.clear":
                return await handleLocklessContentMutation(
                    op: op, id: id, payload: payload,
                    connectionUUID: connectionUUID, adapter: adapter
                )
            case "pane.split", "pane.rename", "pane.close", "pane.restore", "topology.apply",
                 "surface.window.open", "surface.window.close", "surface.window.restore", "surface.window.label.apply":
                return await handleLocklessTopologyMutation(
                    op: op,
                    id: id,
                    payload: payload,
                    connectionUUID: connectionUUID,
                    adapter: adapter
                )
            case "heartbeat.ping":
                return SurfAceProcessedRequestResult(responseObject: locklessHeartbeatResponse(id: id, payload: payload))
            default:
                return SurfAceProcessedRequestResult(
                    responseObject: makeErrorResponse(
                        op: op,
                        id: id,
                        code: "unsupported_operation",
                        message: "native lockless operation is not yet routed through client authority"
                    )
                )
            }
            return SurfAceProcessedRequestResult(
                responseObject: [
                    "v": 1,
                    "type": "response",
                    "op": op,
                    "id": id,
                    "ok": true,
                    "sentAt": timestampNow(),
                    "payload": responsePayload,
                ]
            )
        } catch let error as SurfAceLocklessRuntimeAdapterError {
            return locklessAdapterErrorResult(op: op, id: id, error: error)
        } catch {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(op: op, id: id, code: "invalid_payload", message: String(describing: error))
            )
        }
    }

    private func handleLocklessAnnotationsRemove(
        id: String,
        payload: [String: Any],
        connectionUUID: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        do {
            guard let surfaceId = payload["surfaceId"] as? String,
                  let paneId = Self.int64(payload["paneId"]),
                  let contentId = payload["contentId"] as? String,
                  let requestedStrokeIds = payload["strokeIds"] as? [String],
                  let authorityPane = (await adapter.snapshot()).liveSurfaces[surfaceId]?.panes[String(paneId)],
                  authorityPane.history.visible.contentId == contentId else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            let expectedHistoryEntryId = authorityPane.history.visible.historyEntryId
            let expectedRevision = authorityPane.history.visible.revision
            guard case .object(let annotations) = authorityPane.history.visible.annotations,
                  case .string(let drawingDataBase64) = annotations["drawingData"],
                  let drawingData = Data(base64Encoded: drawingDataBase64),
                  let strokesJSON = annotations["strokesById"] else {
                throw SurfAceLocklessAuthorityError.invalidState("annotation_material")
            }
            let strokesById = try JSONDecoder().decode(
                [String: SurfAceStroke].self,
                from: JSONEncoder().encode(strokesJSON)
            )
            let transformed = try surfAceRemovingAnnotationStrokes(
                drawingData: drawingData,
                strokesById: strokesById,
                requestedStrokeIds: requestedStrokeIds
            )
            let nextStrokesJSON = try JSONDecoder().decode(
                SurfAceLocklessJSON.self,
                from: JSONEncoder().encode(transformed.strokesById)
            )
            let nextAnnotations: SurfAceLocklessJSON = .object([
                "drawingData": .string(transformed.drawingData.base64EncodedString()),
                "strokesById": nextStrokesJSON,
            ])
            let removedStrokeIds = transformed.removedStrokeIds
            let notFoundStrokeIds = transformed.notFoundStrokeIds
            let remainingStrokeCount = transformed.strokesById.count
            let committed = try await adapter.commitMutation(
                connectionToken: connectionUUID,
                requestId: id,
                operation: "annotations.remove",
                consumableScopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                consumableScopeKind: "pane",
                consumableRecordClass: .annotationFrame
            ) { state, sequence in
                guard var surface = state.liveSurfaces[surfaceId],
                      var pane = surface.panes[String(paneId)],
                      pane.history.visible.historyEntryId == expectedHistoryEntryId,
                      pane.history.visible.revision == expectedRevision else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                pane.history.visible.annotations = nextAnnotations
                surface.panes[String(paneId)] = pane
                surface.surfaceRevision += 1
                state.liveSurfaces[surfaceId] = surface
                return .object([
                    "contentId": .string(contentId),
                    "operationReceipt": .object([
                        "commitSequence": .integer(sequence),
                        "requestId": .string(id),
                    ]),
                    "paneId": .integer(paneId),
                    "remainingStrokeCount": .integer(Int64(remainingStrokeCount)),
                    "removedStrokeIds": .array(removedStrokeIds.map(SurfAceLocklessJSON.string)),
                    "notFoundStrokeIds": .array(notFoundStrokeIds.map(SurfAceLocklessJSON.string)),
                    "surfaceId": .string(surfaceId),
                ])
            }
            if let failure = locklessCommittedFailureResult(committed, adapter: adapter) { return failure }
            try projectLocklessAuthorityState(await adapter.snapshot())
            await fanoutLocklessConsumable(
                scopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                adapter: adapter
            )
            await fanoutLocklessCommittedEvent(
                op: "event.lockless_content_committed",
                payload: .object([
                    "contentId": .string(contentId),
                    "historyEntryId": .string(expectedHistoryEntryId),
                    "paneId": .integer(paneId),
                    "revision": .integer(expectedRevision),
                    "surfaceId": .string(surfaceId),
                ])
            )
            return try locklessCommittedResponseResult(committed, adapter: adapter)
        } catch let error as SurfAceLocklessRuntimeAdapterError {
            return await commitLocklessFailure(
                op: "annotations.remove", id: id, code: "invalid_payload",
                message: String(describing: error), error: error,
                connectionUUID: connectionUUID, adapter: adapter
            )
        } catch {
            return await commitLocklessFailure(
                op: "annotations.remove", id: id, code: "invalid_payload",
                message: String(describing: error), error: error,
                connectionUUID: connectionUUID, adapter: adapter
            )
        }
    }

    private func handleLocklessContentMutation(
        op: String,
        id: String,
        payload: [String: Any],
        connectionUUID: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        do {
            guard let surfaceId = payload["surfaceId"] as? String,
                  let paneId = Self.int64(payload["paneId"]) else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            let authorityBefore = await adapter.snapshot()
            let controllerProductName = locklessConnectionsByConnectionUUID[connectionUUID].flatMap {
                authorityBefore.controllers[$0.controllerInstanceId]?.controllerProductName
            }
            let committed: SurfAceLocklessCommittedMutation
            switch op {
            case "content.set":
                guard let contentId = payload["contentId"] as? String,
                      let contentType = payload["contentType"] as? String,
                      let contentValue = payload["content"] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                #if os(tvOS)
                if let localPaneId = Int(exactly: paneId),
                   authorityBefore.liveSurfaces[surfaceId]?.panes[String(paneId)] != nil {
                    let localPane = pane(surfaceId: surfaceId, paneId: localPaneId)
                    if contentType == "html" || contentType == "canvas" || contentType == "video" {
                        if contentType == "html", let fields = contentValue as? [String: Any],
                           let html = fields["html"] as? String {
                            localPane?.htmlDiagnostic = SurfAceTVHTMLDiagnostic(html: html)
                        }
                        localPane?.toast = "Apple TV does not support \(contentType) content."
                        return await commitLocklessFailure(op: op, id: id,
                            code: "unsupported_content_type", message: "Apple TV does not support \(contentType)",
                            error: SurfAceLocklessContentOperationError.unsupportedContentType(contentType),
                            connectionUUID: connectionUUID, adapter: adapter)
                    }
                    if let fields = contentValue as? [String: Any], let encoded = fields["data"] as? String {
                        do {
                            if contentType == "image" {
                                try SurfAceTVPaneView.validate(.image(data: encoded, mediaType: fields["mediaType"] as? String ?? "", alt: nil))
                            } else if contentType == "pdf" {
                                try SurfAceTVPaneView.validate(.pdf(data: encoded))
                            }
                        } catch {
                            localPane?.toast = "Content could not be rendered; previous content is unchanged."
                            return await commitLocklessFailure(op: op, id: id, code: "render_failed",
                                message: String(describing: error), error: error,
                                connectionUUID: connectionUUID, adapter: adapter)
                        }
                    }
                }
                #endif
                let content = try Self.locklessJSON(fromFoundation: contentValue)
                let friendlyChatName = payload["friendlyChatName"] as? String
                let intent = SurfAceLocklessContentSetIntent(
                    content: content,
                    contentId: contentId,
                    contentType: contentType,
                    controllerProductName: controllerProductName,
                    friendlyChatName: friendlyChatName,
                    paneId: paneId,
                    surfaceId: surfaceId
                )
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                    consumableScopeKind: "pane", consumableRecordClass: .content,
                    consumablePayload: Self.locklessContentConsumablePayload(surfaceId: surfaceId, paneId: paneId)
                ) { state, sequence in
                    let result = try SurfAceLocklessContentOperations.set(state: &state, intent: intent)
                    return Self.locklessContentResultJSON(result, requestId: id, sequence: sequence)
                }
            case "content.append":
                guard let contentId = payload["contentId"] as? String,
                      let expected = Self.int64(payload["expectedRevision"]),
                      let lines = payload["lines"] as? [String] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                    consumableScopeKind: "pane", consumableRecordClass: .content,
                    consumablePayload: Self.locklessContentConsumablePayload(surfaceId: surfaceId, paneId: paneId)
                ) { state, sequence in
                    let result = try SurfAceLocklessContentOperations.append(
                        state: &state, surfaceId: surfaceId, paneId: paneId,
                        contentId: contentId, expectedRevision: expected, lines: lines
                    )
                    return Self.locklessContentResultJSON(result, requestId: id, sequence: sequence)
                }
            case "content.clear":
                guard let expected = Self.int64(payload["expectedRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                    consumableScopeKind: "pane", consumableRecordClass: .content,
                    consumablePayload: Self.locklessContentConsumablePayload(surfaceId: surfaceId, paneId: paneId)
                ) { state, sequence in
                    let result = try SurfAceLocklessContentOperations.clear(
                        state: &state, surfaceId: surfaceId, paneId: paneId,
                        expectedRevision: expected
                    )
                    return Self.locklessContentResultJSON(result, requestId: id, sequence: sequence)
                }
            case "content.patch":
                guard let contentId = payload["contentId"] as? String,
                      let expected = Self.int64(payload["expectedRevision"]),
                      let patch = payload["patch"] as? [String: Any],
                      let selector = patch["selector"] as? String,
                      let action = patch["action"] as? String else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let preparation = try SurfAceLocklessContentOperations.preparePatch(
                    state: await adapter.snapshot(), surfaceId: surfaceId, paneId: paneId,
                    contentId: contentId, expectedRevision: expected
                )
                guard let localPaneId = Int(exactly: paneId),
                      let bridge = pane(surfaceId: surfaceId, paneId: localPaneId)?.bridge else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let patchRequest = SurfAceFramePatchRequest(
                    contentId: contentId,
                    selector: selector,
                    action: action,
                    html: patch["html"] as? String
                )
                let updatedHTML: String
                switch await bridge.applyHTMLPatch(patchRequest) {
                case .success(let html): updatedHTML = html
                case .selectorNotFound, .invalidAction, .failed(_):
                    throw SurfAceLocklessContentOperationError.invalidContent("html_patch_failed")
                }
                guard case .object(var patchedContent) = preparation.sourceContent else {
                    throw SurfAceLocklessContentOperationError.invalidContent("html_content")
                }
                patchedContent["html"] = .string(updatedHTML)
                let patchedContentJSON = SurfAceLocklessJSON.object(patchedContent)
                do {
                    committed = try await adapter.commitMutation(
                        connectionToken: connectionUUID, requestId: id, operation: op,
                        consumableScopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                        consumableScopeKind: "pane", consumableRecordClass: .content,
                        consumablePayload: Self.locklessContentConsumablePayload(surfaceId: surfaceId, paneId: paneId)
                    ) { state, sequence in
                        let result = try SurfAceLocklessContentOperations.commitPatch(
                            state: &state,
                            preparation: preparation,
                            patchedContent: patchedContentJSON
                        )
                        return Self.locklessContentResultJSON(result, requestId: id, sequence: sequence)
                    }
                } catch {
                    try? projectLocklessAuthorityState(await adapter.snapshot())
                    throw error
                }
            default:
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            if let failure = locklessCommittedFailureResult(committed, adapter: adapter) { return failure }
            #if os(tvOS)
            if let localPaneId = Int(exactly: paneId), let localPane = pane(surfaceId: surfaceId, paneId: localPaneId) {
                localPane.htmlDiagnostic = nil
                localPane.toast = nil
            }
            #endif
            try projectLocklessAuthorityState(await adapter.snapshot())
            await fanoutLocklessConsumable(
                scopeId: Self.locklessPaneScopeId(surfaceId: surfaceId, paneId: paneId),
                adapter: adapter
            )
            if case .object(let terminal) = committed.responsePayload,
               case .string(let contentId) = terminal["contentId"],
               case .string(let historyEntryId) = terminal["historyEntryId"],
               case .integer(let revision) = terminal["revision"] {
                await fanoutLocklessCommittedEvent(
                    op: "event.lockless_content_committed",
                    payload: .object([
                        "contentId": .string(contentId),
                        "historyEntryId": .string(historyEntryId),
                        "paneId": .integer(paneId),
                        "revision": .integer(revision),
                        "surfaceId": .string(surfaceId),
                    ])
                )
            }
            return try locklessCommittedResponseResult(committed, adapter: adapter)
        } catch let error as SurfAceLocklessContentOperationError {
            let code: String
            switch error {
            case .staleContent: code = "stale_content"
            case .paneStateCapacity: code = "pane_state_capacity"
            default: code = "invalid_payload"
            }
            return await commitLocklessFailure(
                op: op, id: id, code: code, message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        } catch let error as SurfAceLocklessRuntimeAdapterError {
            return await commitLocklessFailure(
                op: op, id: id, code: "invalid_payload", message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        } catch {
            return await commitLocklessFailure(
                op: op, id: id, code: "invalid_payload", message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        }
    }

    nonisolated private static func locklessContentResultJSON(
        _ result: SurfAceLocklessContentMutationResult,
        requestId: String,
        sequence: Int64
    ) -> SurfAceLocklessJSON {
        .object([
            "contentId": result.contentId.map(SurfAceLocklessJSON.string) ?? .null,
            "contentType": result.contentType.map(SurfAceLocklessJSON.string) ?? .null,
            "historyEntryId": result.historyEntryId.map(SurfAceLocklessJSON.string) ?? .null,
            "operationReceipt": locklessReceiptJSON(requestId: requestId, sequence: sequence),
            "paneId": .integer(result.paneId),
            "revision": .integer(result.currentRevision),
        ])
    }

    nonisolated private static func locklessContentConsumablePayload(
        surfaceId: String,
        paneId: Int64
    ) -> SurfAceLocklessRuntimeAdapter.ConsumablePayload {
        { state, _ in
            guard let entry = state.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            return .object([
                "annotations": try locklessJSON(entry.annotations),
                "content": entry.content,
                "contentId": entry.contentId.map(SurfAceLocklessJSON.string) ?? .null,
                "contentType": entry.contentType.map(SurfAceLocklessJSON.string) ?? .null,
                "historyEntryId": .string(entry.historyEntryId),
                "paneId": .integer(paneId),
                "provenance": try locklessJSON(entry.provenance),
                "revision": .integer(entry.revision),
                "surfaceId": .string(surfaceId),
            ])
        }
    }

    private func handleLocklessSnapshotGet(
        id: String,
        payload: [String: Any],
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        guard let surfaceId = payload["surfaceId"] as? String,
              let paneId64 = Self.int64(payload["paneId"]),
              let paneId = Int(exactly: paneId64) else {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(
                    op: "snapshot.get", id: id, code: "invalid_payload",
                    message: "surfaceId and paneId are required"
                )
            )
        }
        let authority = await adapter.snapshot()
        guard let authorityPane = authority.liveSurfaces[surfaceId]?.panes[String(paneId64)],
              let pane = pane(surfaceId: surfaceId, paneId: paneId) else {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(
                    op: "snapshot.get", id: id, code: "invalid_payload",
                    message: "surface or pane is unavailable"
                )
            )
        }
        let includeDrawings = payload["includeDrawings"] as? Bool ?? false
        guard let snapshot = await pane.bridge?.fetchSnapshot(),
              let image = snapshot.imageBase64,
              !image.isEmpty else {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(
                    op: "snapshot.get", id: id, code: "render_failed",
                    message: "snapshot PNG capture was unavailable"
                )
            )
        }
        pane.lastViewport = snapshot.viewport
        pane.lastSelection = snapshot.selection ?? pane.lastSelection

        var responsePayload: [String: Any] = [
            "paneId": paneId,
            "contentId": jsonValue(authorityPane.history.visible.contentId),
            "revision": authorityPane.history.visible.revision,
            "contentType": jsonValue(authorityPane.history.visible.contentType),
            "viewport": jsonObject(fromEncodable: pane.lastViewport) ?? NSNull(),
            "selection": jsonObject(fromEncodable: pane.lastSelection) ?? NSNull(),
        ]
        if includeDrawings,
           case .object(let annotations) = authorityPane.history.visible.annotations,
           case .object(let strokes) = annotations["strokesById"] {
            responsePayload["drawings"] = strokes.keys.sorted().compactMap { key in
                strokes[key].map(Self.foundationJSON)
            }
        }
        responsePayload["image"] = image
        return SurfAceProcessedRequestResult(
            responseObject: [
                "v": 1, "type": "response", "op": "snapshot.get", "id": id,
                "ok": true, "sentAt": timestampNow(), "payload": responsePayload,
            ]
        )
    }

    private func handleLocklessTargetApply(
        id: String,
        payload: [String: Any],
        connectionUUID: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        do {
            guard let targetRequestId = payload["requestId"] as? String,
                  let surfaceId = payload["surfaceId"] as? String,
                  let targetId = payload["targetId"] as? String,
                  let targetEpoch = Self.int64(payload["targetEpoch"]),
                  payload["targetKind"] is String,
                  payload["targetHeader"] is [String: Any],
                  payload["targetPayload"] != nil else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            #if os(tvOS)
            if payload["targetKind"] as? String == "browser_url" {
                let url = (payload["targetPayload"] as? [String: Any])?["url"] as? String ?? ""
                let localPane = (payload["paneId"] as? Int).flatMap { pane(surfaceId: surfaceId, paneId: $0) }
                    ?? (payload["paneLineageId"] as? String).flatMap { paneByLineage(surfaceId: surfaceId, paneLineageId: $0) }
                localPane?.toast = "Apple TV cannot open web pages: \(url)"
            }
            #endif
            let request = try Self.locklessJSON(fromFoundation: payload)
            let committed = try await adapter.commitTargetIntent(
                connectionToken: connectionUUID,
                operationRequestId: id,
                targetRequestId: targetRequestId,
                surfaceId: surfaceId,
                targetId: targetId,
                targetEpoch: targetEpoch,
                request: request
            )
            guard let targetOperationIdentity = committed.targetOperationIdentity else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            if let failure = locklessCommittedFailureResult(committed, adapter: adapter) { return failure }
            return try locklessCommittedResponseResult(
                committed,
                adapter: adapter,
                postSendAction: { [weak self, weak adapter] in
                    guard let self, let adapter else { return }
                    await self.drainControllerRetentionReclamations(adapter: adapter)
                    do {
                        let result = try await adapter.materializeTargetWork(
                            identity: targetOperationIdentity
                        ) { work in
                            await self.materializeLocklessTargetWork(work)
                        }
                        try self.projectLocklessAuthorityState(await adapter.snapshot())
                        await self.fanoutLocklessTargetResult(result)
                        await self.fanoutLocklessConsumable(
                            scopeId: Self.locklessSurfaceScopeId(result.surfaceId), adapter: adapter
                        )
                    } catch {
                        self.endpointError = "Lockless target materialization failed: \(error.localizedDescription)"
                    }
                }
            )
        } catch let error as SurfAceLocklessRuntimeAdapterError {
            return locklessAdapterErrorResult(op: "target.apply", id: id, error: error)
        } catch {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(
                    op: "target.apply",
                    id: id,
                    code: "invalid_payload",
                    message: String(describing: error)
                )
            )
        }
    }

    private func materializeLocklessTargetWork(
        _ work: SurfAceLocklessTargetWorkItem
    ) async -> SurfAceLocklessMaterializationOutcome {
        guard let payload = Self.foundationJSON(work.request) as? [String: Any] else {
            return SurfAceLocklessMaterializationOutcome(
                errorCode: "invalid_payload", materializedState: nil, status: "failed"
            )
        }
        let response = await materializeTargetApply(
            id: work.operationRequestId, payload: payload, surfaceId: work.surfaceId
        )
        guard let result = response["payload"] as? [String: Any],
              let status = result["status"] as? String else {
            return SurfAceLocklessMaterializationOutcome(
                errorCode: "materialization_failed", materializedState: nil, status: "failed"
            )
        }
        let materializedState = try? result["materializedState"].map(Self.locklessJSON(fromFoundation:))
        return SurfAceLocklessMaterializationOutcome(
            errorCode: result["errorCode"] as? String,
            materializedState: materializedState ?? nil,
            status: status == "applied" ? "applied" : "failed"
        )
    }

    private func fanoutLocklessTargetResult(_ result: SurfAceLocklessTargetResult) async {
        var event: [String: SurfAceLocklessJSON] = [
            "consumableSequence": .integer(result.consumableSequence),
            "intentCommitSequence": .integer(result.intentCommitSequence),
            "operationRequestId": .string(result.operationRequestId),
            "recordId": .string(result.recordId),
            "status": .string(result.status),
            "surfaceId": .string(result.surfaceId),
            "targetEpoch": .integer(result.targetEpoch),
            "targetId": .string(result.targetId),
            "targetRequestId": .string(result.targetRequestId),
        ]
        event["errorCode"] = result.errorCode.map(SurfAceLocklessJSON.string)
        event["materializedState"] = result.materializedState
        await fanoutLocklessCommittedEvent(op: "event.target_apply_result", payload: .object(event))
    }

    private func countNewPaneNodes(_ node: SurfAceLocklessJSON) -> Int64 {
        guard case .object(let object) = node,
              case .string(let type) = object["type"] else { return 0 }
        if type == "pane" { return object["paneId"] == nil ? 1 : 0 }
        guard case .array(let children) = object["children"] else { return 0 }
        return children.reduce(0) { $0 + countNewPaneNodes($1) }
    }

    private func claimNewPaneLabels(
        surfaceId: String,
        expectedTopologyRevision: Int64,
        newPaneCount: Int64,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async throws -> (labels: [Int64: Int64], lineages: [Int64: String], generations: [Int64: Int64]) {
        let snapshot = await adapter.snapshot()
        guard newPaneCount >= 0, newPaneCount <= snapshot.limits.maxPanesPerSurface,
              let surface = snapshot.liveSurfaces[surfaceId],
              surface.topologyRevision == expectedTopologyRevision else {
            throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
        }
        if newPaneCount == 0 { return ([:], [:], [:]) }
        let occupied = Set(surface.panes.values.map(\.paneId))
            .union(surface.paneTombstones.map(\.pane.paneId))
        var proposedId = surface.nextPaneId
        var labels: [Int64: Int64] = [:]
        var lineages: [Int64: String] = [:]
        var generations: [Int64: Int64] = [:]
        for _ in 0..<newPaneCount {
            while occupied.contains(proposedId) || lineages[proposedId] != nil { proposedId += 1 }
            let lineageId = "pl_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
            lineages[proposedId] = lineageId
            proposedId += 1
        }
        guard let registration = centralRegistration else { return (labels, lineages, generations) }
        for paneId in lineages.keys.sorted() {
            guard let lineageId = lineages[paneId] else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            do {
                let allocation = try await withRegistryLabelStatus([surfaceId], waitingOnPersistence: false) {
                    try await registration.claimPaneLabel(
                        surfaceId: surfaceId, paneId: paneId, paneLineageId: lineageId
                    )
                }
                if allocation.paneLabel > 0 { labels[paneId] = allocation.paneLabel }
                if let generation = allocation.allocationGeneration {
                    generations[paneId] = generation
                }
            } catch {
                if isPaneAllocatorUnavailable(error) { break }
                throw error
            }
        }
        return (labels, lineages, generations)
    }

    private func withRegistryLabelStatus<Result>(
        _ surfaceIds: [String], waitingOnPersistence: Bool,
        operation: () async throws -> Result
    ) async rethrows -> Result {
        let keyPath = waitingOnPersistence
            ? \SurfAceSurfaceModel.registryLabelWritesPending : \SurfAceSurfaceModel.registryClaimsPending
        let affected = surfaceIds.compactMap { surfaceById[$0] }
        for surface in affected { surface[keyPath: keyPath] += 1 }
        defer { for surface in affected { surface[keyPath: keyPath] -= 1 } }
        return try await operation()
    }

    private func claimRestoredPaneLabel(
        surfaceId: String, tombstoneId: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async throws -> (paneId: Int64, lineageId: String, label: Int64?, generation: Int64?) {
        let snapshot = await adapter.snapshot()
        guard let pane = snapshot.liveSurfaces[surfaceId]?.paneTombstones
            .first(where: { $0.tombstoneId == tombstoneId })?.pane else {
            throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
        }
        guard let registration = centralRegistration else {
            return (pane.paneId, pane.paneLineageId, nil, pane.allocationGeneration)
        }
        do {
            let allocation = try await withRegistryLabelStatus([surfaceId], waitingOnPersistence: false) {
                try await registration.claimPaneLabel(
                    surfaceId: surfaceId, paneId: pane.paneId, paneLineageId: pane.paneLineageId
                )
            }
            guard allocation.paneLabel > 0 else {
                return (pane.paneId, pane.paneLineageId, nil, pane.allocationGeneration)
            }
            guard (pane.paneLabel == 0 || pane.paneLabel == allocation.paneLabel),
                  (pane.allocationGeneration == nil
                      || pane.allocationGeneration == allocation.allocationGeneration) else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            return (pane.paneId, pane.paneLineageId, allocation.paneLabel, allocation.allocationGeneration)
        } catch {
            if isPaneAllocatorUnavailable(error) {
                return (pane.paneId, pane.paneLineageId, nil, pane.allocationGeneration)
            }
            throw error
        }
    }

    private func handleLocklessTopologyMutation(
        op: String,
        id: String,
        payload: [String: Any],
        connectionUUID: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        do {
            let committed: SurfAceLocklessCommittedMutation
            var confirmedAfterCommit: [String: Int64] = [:]
            #if os(iOS) || os(tvOS)
            let closeSceneKey = (payload["surfaceId"] as? String).flatMap { surfaceById[$0]?.sceneKey }
            #else
            let closeSceneKey: String? = nil
            #endif
            let paneModelBeforeClose: SurfAcePaneModel? = {
                guard op == "pane.close",
                      let surfaceId = payload["surfaceId"] as? String,
                      let paneId = Self.int64(payload["paneId"]) else { return nil }
                return surfaceById[surfaceId]?.panesById[Int(paneId)]
            }()
            switch op {
            case "pane.split":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let paneId = Self.int64(payload["paneId"]),
                      let count = Self.int64(payload["count"]),
                      let direction = payload["direction"] as? String,
                      let expected = Self.int64(payload["expectedTopologyRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                guard count >= 2 else { throw SurfAceLocklessRuntimeAdapterError.invalidAdmission }
                let paneClaims = try await claimNewPaneLabels(
                    surfaceId: surfaceId, expectedTopologyRevision: expected,
                    newPaneCount: count - 1, adapter: adapter
                )
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.paneSplit(
                        state: &state, surfaceId: surfaceId, paneId: paneId, count: count,
                        direction: direction, expectedTopologyRevision: expected,
                        assignedPaneLabels: paneClaims.labels,
                        assignedPaneLineages: paneClaims.lineages,
                        assignedPaneGenerations: paneClaims.generations
                    )
                    return .object([
                        "newPaneIds": .array(result.newPaneIds.map(SurfAceLocklessJSON.integer)),
                        "newPaneLabels": .array(result.newPaneLabels.map(SurfAceLocklessJSON.integer)),
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "topology": result.topology,
                        "topologyRevision": .integer(result.topologyRevision),
                    ])
                }
                for (paneId, label) in paneClaims.labels {
                    if let lineageId = paneClaims.lineages[paneId] {
                        confirmedAfterCommit["\(surfaceId):\(lineageId)"] = label
                    }
                }
            case "pane.rename":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let paneId = Self.int64(payload["paneId"]),
                      let expected = Self.int64(payload["expectedTopologyRevision"]),
                      payload.keys.contains("name") else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let name = payload["name"] as? String
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.paneRename(
                        state: &state, surfaceId: surfaceId, paneId: paneId, name: name,
                        expectedTopologyRevision: expected
                    )
                    return .object([
                        "name": result.name.map(SurfAceLocklessJSON.string) ?? .null,
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "paneId": .integer(result.paneId),
                        "topologyRevision": .integer(result.topologyRevision),
                    ])
                }
            case "pane.close":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let paneId = Self.int64(payload["paneId"]),
                      let expected = Self.int64(payload["expectedTopologyRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, sequence in
                    #if os(iOS) || os(tvOS)
                    let result = try SurfAceLocklessTopologyOperations.paneFinalClose(
                        state: &state, surfaceId: surfaceId, paneId: paneId,
                        expectedTopologyRevision: expected
                    )
                    let recoverable = false
                    #else
                    let result = try SurfAceLocklessTopologyOperations.paneClose(
                        state: &state, surfaceId: surfaceId, paneId: paneId,
                        expectedTopologyRevision: expected, origin: .explicitPaneClose
                    )
                    let recoverable = true
                    #endif
                    return .object([
                        "closedSequence": .integer(result.closedSequence),
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "paneId": .integer(result.paneId),
                        "recoverable": .bool(recoverable),
                        "tombstoneId": .string(result.tombstoneId),
                        "topology": result.topology,
                        "topologyRevision": .integer(result.topologyRevision),
                    ])
                }
            case "pane.restore":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let tombstoneId = payload["tombstoneId"] as? String,
                      let anchorPaneId = Self.int64(payload["anchorPaneId"]),
                      let direction = payload["direction"] as? String,
                      let expected = Self.int64(payload["expectedTopologyRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let paneClaim = try await claimRestoredPaneLabel(
                    surfaceId: surfaceId, tombstoneId: tombstoneId, adapter: adapter
                )
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.paneRestore(
                        state: &state, surfaceId: surfaceId, tombstoneId: tombstoneId,
                        anchorPaneId: anchorPaneId, direction: direction,
                        expectedTopologyRevision: expected,
                        assignedPaneLabel: paneClaim.label ?? 0,
                        assignedPaneGeneration: paneClaim.generation
                    )
                    return .object([
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "paneId": .integer(result.paneId),
                        "paneLabel": .integer(result.paneLabel),
                        "tombstoneId": .string(result.tombstoneId),
                        "topology": result.topology,
                        "topologyRevision": .integer(result.topologyRevision),
                    ])
                }
                if let label = paneClaim.label {
                    confirmedAfterCommit["\(surfaceId):\(paneClaim.lineageId)"] = label
                }
            case "topology.apply":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let expected = Self.int64(payload["expectedTopologyRevision"]),
                      let allowDestroy = payload["allowDestroyPaneIds"] as? [Any],
                      let desiredValue = payload["desired"],
                      let target = payload["target"] as? [String: Any] else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let allowDestroyPaneIds = try allowDestroy.map {
                    guard let value = Self.int64($0) else { throw SurfAceLocklessRuntimeAdapterError.invalidAdmission }
                    return value
                }
                let desired = try Self.locklessJSON(fromFoundation: desiredValue)
                let targetPaneId = Self.int64(target["paneId"])
                guard targetPaneId != nil || target["root"] as? Bool == true else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let paneClaims = try await claimNewPaneLabels(
                    surfaceId: surfaceId, expectedTopologyRevision: expected,
                    newPaneCount: countNewPaneNodes(desired), adapter: adapter
                )
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.topologyApply(
                        state: &state, surfaceId: surfaceId, targetPaneId: targetPaneId,
                        desired: desired, allowDestroyPaneIds: allowDestroyPaneIds,
                        expectedTopologyRevision: expected,
                        assignedPaneLabels: paneClaims.labels,
                        assignedPaneLineages: paneClaims.lineages,
                        assignedPaneGenerations: paneClaims.generations
                    )
                    return .object([
                        "createdPaneIds": .array(result.createdPaneIds.map(SurfAceLocklessJSON.integer)),
                        "destroyedPaneIds": .array(result.destroyedPaneIds.map(SurfAceLocklessJSON.integer)),
                        "destroyedPaneTombstones": .array(result.destroyedPaneTombstones.map { tombstone in
                            .object([
                                "closedSequence": .integer(tombstone.closedSequence),
                                "paneId": .integer(tombstone.paneId),
                                "tombstoneId": .string(tombstone.tombstoneId),
                            ])
                        }),
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "panes": .array(result.panes.map(SurfAceLocklessControlProjection.pane)),
                        "preservedPaneIds": .array(result.preservedPaneIds.map(SurfAceLocklessJSON.integer)),
                        "topology": result.topology,
                        "topologyRevision": .integer(result.topologyRevision),
                    ])
                }
                for (paneId, label) in paneClaims.labels {
                    if let lineageId = paneClaims.lineages[paneId] {
                        confirmedAfterCommit["\(surfaceId):\(lineageId)"] = label
                    }
                }
            case "surface.window.label.apply":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let windowLabel = payload["windowLabel"] as? String else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                guard locklessConnectionsByConnectionUUID[connectionUUID]?.surfaceId == surfaceId else {
                    throw SurfAceLocklessRuntimeAdapterError.notPaired
                }
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op,
                    consumableScopeId: Self.locklessSurfaceScopeId(surfaceId),
                    consumableScopeKind: "surface", consumableRecordClass: .topology
                ) { state, _ in
                    try SurfAceLocklessTopologyOperations.applyWindowLabels(
                        state: &state, assignments: [(surfaceId: surfaceId, windowLabel: windowLabel)]
                    )
                    return .object(["surfaceId": .string(surfaceId), "windowLabel": .string(windowLabel)])
                }
            case "surface.window.open":
                guard let expected = Self.int64(payload["expectedSurfaceSetRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let placement = try payload["placement"].map(Self.locklessJSON(fromFoundation:))
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(
                        state: &state, expectedSurfaceSetRevision: expected, placement: placement
                    )
                    let terminal: SurfAceLocklessJSON = .object([
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "surface": SurfAceLocklessControlProjection.surface(result.surface),
                        "surfaceSetRevision": .integer(result.surfaceSetRevision),
                    ])
                    _ = try SurfAceLocklessConsumableOperations.appendCommittedRecord(
                        in: &state,
                        scopeId: Self.locklessSurfaceScopeId(result.surface.surfaceId),
                        scopeKind: "surface",
                        recordId: "record:\(sequence)",
                        recordClass: .topology,
                        payload: terminal
                    )
                    return terminal
                }
            case "surface.window.close":
                guard let surfaceId = payload["surfaceId"] as? String,
                      let surfaceSet = Self.int64(payload["expectedSurfaceSetRevision"]),
                      let topology = Self.int64(payload["expectedTopologyRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op
                ) { state, sequence in
                    _ = try SurfAceLocklessConsumableOperations.appendCommittedRecord(
                        in: &state,
                        scopeId: Self.locklessSurfaceScopeId(surfaceId),
                        scopeKind: "surface",
                        recordId: "record:\(sequence)",
                        recordClass: .topology,
                        payload: .object([
                            "operation": .string(op),
                            "surfaceId": .string(surfaceId),
                        ])
                    )
                    #if os(iOS) || os(tvOS)
                    let result = try SurfAceLocklessTopologyOperations.surfaceWindowFinalClose(
                        state: &state, surfaceId: surfaceId,
                        expectedSurfaceSetRevision: surfaceSet, expectedTopologyRevision: topology
                    )
                    let recoverable = false
                    #else
                    let result = try SurfAceLocklessTopologyOperations.surfaceWindowClose(
                        state: &state, surfaceId: surfaceId,
                        expectedSurfaceSetRevision: surfaceSet, expectedTopologyRevision: topology,
                        origin: .explicitWindowClose
                    )
                    let recoverable = true
                    #endif
                    return .object([
                        "closedSequence": .integer(result.closedSequence),
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "recoverable": .bool(recoverable),
                        "surfaceId": .string(result.surfaceId),
                        "surfaceSetRevision": .integer(result.surfaceSetRevision),
                        "tombstoneId": .string(result.tombstoneId),
                    ])
                }
            case "surface.window.restore":
                guard let tombstoneId = payload["tombstoneId"] as? String,
                      let expected = Self.int64(payload["expectedSurfaceSetRevision"]) else {
                    throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
                }
                let placement = try payload["placement"].map(Self.locklessJSON(fromFoundation:))
                committed = try await adapter.commitMutation(
                    connectionToken: connectionUUID, requestId: id, operation: op
                ) { state, sequence in
                    let result = try SurfAceLocklessTopologyOperations.surfaceWindowRestore(
                        state: &state, tombstoneId: tombstoneId,
                        expectedSurfaceSetRevision: expected, placement: placement
                    )
                    let terminal: SurfAceLocklessJSON = .object([
                        "operationReceipt": Self.locklessReceiptJSON(requestId: id, sequence: sequence),
                        "surface": SurfAceLocklessControlProjection.surface(result.surface),
                        "surfaceSetRevision": .integer(result.surfaceSetRevision),
                        "tombstoneId": .string(result.tombstoneId),
                    ])
                    _ = try SurfAceLocklessConsumableOperations.appendCommittedRecord(
                        in: &state,
                        scopeId: Self.locklessSurfaceScopeId(result.surface.surfaceId),
                        scopeKind: "surface",
                        recordId: "record:\(sequence)",
                        recordClass: .topology,
                        payload: terminal
                    )
                    return terminal
                }
            default:
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            if let failure = locklessCommittedFailureResult(committed, adapter: adapter) { return failure }
            confirmedPaneLabels.merge(confirmedAfterCommit) { _, new in new }
            try projectLocklessAuthorityState(await adapter.snapshot())
            let consumableSurfaceId: String? = {
                if let surfaceId = payload["surfaceId"] as? String { return surfaceId }
                guard case .object(let terminal) = committed.responsePayload,
                      case .object(let surface) = terminal["surface"],
                      case .string(let surfaceId) = surface["surfaceId"] else { return nil }
                return surfaceId
            }()
            if let consumableSurfaceId {
                await fanoutLocklessConsumable(
                    scopeId: Self.locklessSurfaceScopeId(consumableSurfaceId), adapter: adapter
                )
            }
            let postSendAction: (@MainActor () async -> Void)?
            #if os(iOS) || os(tvOS)
            if op == "surface.window.open" || op == "surface.window.restore" {
                postSendAction = {
                    #if os(iOS)
                    SurfAceSceneActivation.requestNewWindow(source: "lockless:\(op)")
                    #endif
                }
            } else if op == "pane.close",
                      let surfaceId = payload["surfaceId"] as? String,
                      case .object(let response) = committed.responsePayload,
                      case .integer(let paneId) = response["paneId"],
                      case .integer(let closedSequence) = response["closedSequence"],
                      case .string(let tombstoneId) = response["tombstoneId"] {
                postSendAction = { [weak self] in
                    paneModelBeforeClose?.pendingFlushTask?.cancel()
                    paneModelBeforeClose?.pendingFlushTask = nil
                    self?.annotationPublisher?.notify()
                    await self?.fanoutLocklessCommittedEvent(
                        op: "event.pane_removed",
                        payload: .object([
                            "closedSequence": .integer(closedSequence),
                            "paneId": .integer(paneId),
                            "recoverable": .bool(false),
                            "surfaceId": .string(surfaceId),
                            "tombstoneId": .string(tombstoneId),
                        ])
                    )
                }
            } else if op == "surface.window.close",
                      let surfaceId = payload["surfaceId"] as? String,
                      case .object(let response) = committed.responsePayload,
                      case .integer(let closedSequence) = response["closedSequence"],
                      case .string(let tombstoneId) = response["tombstoneId"] {
                postSendAction = { [weak self] in
                    self?.annotationPublisher?.notify()
                    await self?.fanoutLocklessCommittedEvent(
                        op: "event.surface_removed",
                        payload: .object([
                            "closedSequence": .integer(closedSequence),
                            "recoverable": .bool(false),
                            "surfaceId": .string(surfaceId),
                            "tombstoneId": .string(tombstoneId),
                        ])
                    )
                    #if os(iOS)
                    guard let sceneKey = closeSceneKey,
                          let scene = UIApplication.shared.connectedScenes.first(where: {
                              $0.session.persistentIdentifier == sceneKey
                          }) else { return }
                    SurfAceSceneActivation.log(
                        event: "scene_destruction_request",
                        fields: [("source", "lockless"), ("surface_id", surfaceId)]
                    )
                    UIApplication.shared.requestSceneSessionDestruction(scene.session, options: nil)
                    #endif
                }
            } else {
                postSendAction = nil
            }
            #else
            postSendAction = nil
            #endif
            return try locklessCommittedResponseResult(
                committed,
                adapter: adapter,
                postSendAction: postSendAction
            )
        } catch let error as SurfAceLocklessTopologyOperationError {
            let code: String
            switch error {
            case .staleTopology: code = "stale_topology"
            case .staleSurfaceSet: code = "stale_surface_set"
            case .paneCapacity: code = "pane_capacity"
            case .paneStateCapacity: code = "pane_state_capacity"
            case .surfaceStateCapacity: code = "surface_state_capacity"
            case .tombstoneCapacity: code = "tombstone_capacity"
            case .tombstoneNotFound: code = "tombstone_not_found"
            default: code = "invalid_payload"
            }
            return await commitLocklessFailure(
                op: op, id: id, code: code, message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        } catch let error as SurfAceLocklessRuntimeAdapterError {
            return await commitLocklessFailure(
                op: op, id: id, code: "invalid_payload", message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        } catch {
            return await commitLocklessFailure(
                op: op, id: id, code: "invalid_payload", message: String(describing: error),
                error: error, connectionUUID: connectionUUID, adapter: adapter
            )
        }
    }

    nonisolated private static func locklessReceiptJSON(
        requestId: String,
        sequence: Int64
    ) -> SurfAceLocklessJSON {
        .object(["commitSequence": .integer(sequence), "requestId": .string(requestId)])
    }

    func locklessAuthorityForLocalMutation() throws -> SurfAceLocklessRuntimeAdapter {
        try ensureLocklessAdapter()
    }

    func locklessReadinessSnapshot() async throws -> SurfAceLocklessReadinessSnapshot {
        try await locklessAuthorityForLocalMutation().readinessSnapshot()
    }

    @discardableResult
    func fanoutLocklessCommittedEvent(
        op: String,
        payload: SurfAceLocklessJSON,
        sentAt: Int64? = nil,
        eventId: String? = nil
    ) async -> Bool {
        guard let locklessAdapter else { return false }
        var accepted = true
        var completions: [AsyncStream<Bool>] = []
        await withLocklessDeliveryTurn {
            let tombstoneBlockedControllerIds = await drainTombstoneReclamationsInCurrentTurn(
                adapter: locklessAdapter
            )
            let blockedControllerIds = await drainControllerRetentionReclamationsInCurrentTurn(
                adapter: locklessAdapter,
                initiallyBlockedControllerIds: tombstoneBlockedControllerIds
            )
            let fanout = await locklessAdapter.fanout(
                afterCommitted: .object(["op": .string(op), "payload": payload])
            )
            let envelope: [String: Any] = [
                "v": 1,
                "type": "event",
                "op": op,
                "eventId": eventId ?? randomHex(prefix: "ev", byteCount: 8),
                "sentAt": sentAt ?? timestampNow(),
                "payload": Self.foundationJSON(payload),
            ]
            guard let json = encodeJSON(envelope) else {
                accepted = false
                return
            }
            for connectionUUID in fanout.connectionTokens {
                guard let connection = locklessConnectionsByConnectionUUID[connectionUUID],
                      !blockedControllerIds.contains(connection.controllerInstanceId) else { continue }
                if op == "event.drawing_flush" || op == "event.annotation_committed" {
                    let (result, continuation) = AsyncStream<Bool>.makeStream()
                    await connection.sender.enqueue(text: json, priority: .event) { error in
                        continuation.yield(error == nil)
                        continuation.finish()
                    }
                    completions.append(result)
                } else {
                    await connection.sender.enqueue(text: json, priority: .event)
                }
            }
        }
        // Annotation delivery receipts depend on the actual writes. Other
        // operations and all other connections can advance while those settle.
        for result in completions {
            for await written in result where !written { accepted = false }
        }
        return accepted
    }

    private func drainControllerRetentionReclamations(
        adapter: SurfAceLocklessRuntimeAdapter,
        bypassingAdmissionBarrier: String? = nil
    ) async {
        await withLocklessDeliveryTurn(bypassingAdmissionBarrier: bypassingAdmissionBarrier) {
            let blocked = await drainTombstoneReclamationsInCurrentTurn(adapter: adapter)
            _ = await drainControllerRetentionReclamationsInCurrentTurn(
                adapter: adapter,
                initiallyBlockedControllerIds: blocked
            )
        }
    }

    private func drainTombstoneReclamationsInCurrentTurn(
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> Set<String> {
        let pending = await adapter.pendingTombstoneReclamations()
        guard !pending.isEmpty else { return [] }
        var blockedControllerIds: Set<String> = []
        for delivery in pending {
            let record = delivery.record
            let diagnosticFields: [(String, CustomStringConvertible?)] = [
                ("event_id", record.eventId),
                ("commit_sequence", record.commitSequence),
                ("tombstone_id", record.tombstoneId),
                ("surface_id", record.surfaceId),
                ("pane_id", record.paneId),
                ("closed_sequence", record.closedSequence),
                ("bytes", record.bytes),
                ("kind", record.kind.rawValue),
                ("max_retained_tombstones", record.maxRetainedTombstones),
                ("max_retained_tombstone_bytes", record.maxRetainedTombstoneBytes),
                ("nested_live_pane_count", record.nestedLivePaneCount),
                ("nested_pane_tombstone_count", record.nestedPaneTombstoneCount),
                ("unread_frame_count", record.unreadFrameCount),
                ("unread_bytes_discarded", record.unreadBytesDiscarded),
                ("reason", record.reason.rawValue),
            ]
            do {
                try surfAcePersistRetentionDiagnostic(
                    "event=lockless_tombstone_reclaimed \(surfAceDiagnosticFields(diagnosticFields))"
                )
            } catch {
                surfAceLifecycleLog(
                    "event=lockless_tombstone_reclamation_diagnostic_deferred \(error.localizedDescription)"
                )
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            guard let payload = try? Self.locklessJSON(record),
                  case .object(var fields) = payload else {
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            fields.removeValue(forKey: "eventId")
            fields.removeValue(forKey: "deliveredControllerInstanceIds")
            fields.removeValue(forKey: "recipientControllerInstanceIds")
            let envelope: [String: Any] = [
                "v": 1,
                "type": "event",
                "op": "event.tombstone_reclaimed",
                "eventId": record.eventId,
                "sentAt": timestampNow(),
                "payload": Self.foundationJSON(.object(fields)),
            ]
            guard let json = encodeJSON(envelope) else {
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            for controllerId in delivery.connectionTokensByControllerInstanceId.keys.sorted() {
                guard !blockedControllerIds.contains(controllerId),
                      let connectionToken = delivery.connectionTokensByControllerInstanceId[controllerId],
                      let connection = locklessConnectionsByConnectionUUID[connectionToken] else { continue }
                let ticket = ReclamationDelivery(eventId: record.eventId, controllerId: controllerId,
                                                 connectionToken: connectionToken)
                guard queuedReclamations.insert(ticket).inserted else { continue }
                await connection.sender.enqueue(text: json, priority: .event) { [weak self, weak adapter] error in
                    Task { @MainActor in
                        guard let self else { return }
                        defer { self.queuedReclamations.remove(ticket) }
                        guard error == nil else { return }
                        try? await adapter?.acknowledgeTombstoneReclamation(
                            eventId: ticket.eventId, deliveredControllerInstanceIds: [ticket.controllerId]
                        )
                    }
                }
            }
            if record.recipientControllerInstanceIds.isEmpty {
                try? await adapter.acknowledgeTombstoneReclamation(
                    eventId: record.eventId, deliveredControllerInstanceIds: []
                )
            }
        }
        return blockedControllerIds
    }

    private func drainControllerRetentionReclamationsInCurrentTurn(
        adapter: SurfAceLocklessRuntimeAdapter,
        initiallyBlockedControllerIds: Set<String> = []
    ) async -> Set<String> {
        let pending = await adapter.pendingControllerRetentionReclamations()
        guard !pending.isEmpty else { return [] }
        var blockedControllerIds = initiallyBlockedControllerIds
        for delivery in pending {
            let record = delivery.record
            let diagnosticFields: [(String, CustomStringConvertible?)] = [
                ("event_id", record.eventId),
                ("commit_sequence", record.commitSequence),
                ("controller_instance_id", record.controllerInstanceId),
                ("dormant_sequence", record.dormantSequence),
                ("disconnected_at", record.disconnectedAt),
                ("scope_count", record.scopeCount),
                ("surface_count", record.surfaceCount),
                ("tombstone_count", record.tombstoneCount),
                ("cursor_count", record.cursorCount),
                ("cursor_bytes", record.cursorBytes),
                ("live_cursor_count", record.liveCursorCount),
                ("live_cursor_bytes", record.liveCursorBytes),
                ("surface_cursor_count", record.surfaceCursorCount),
                ("surface_cursor_bytes", record.surfaceCursorBytes),
                ("tombstone_cursor_count", record.tombstoneCursorCount),
                ("tombstone_cursor_bytes", record.tombstoneCursorBytes),
                ("registry_bytes", record.registryBytes),
                ("receipt_count", record.receiptCount),
                ("receipt_bytes", record.receiptBytes),
                ("unread_frame_count", record.unreadFrameCount),
                ("unread_record_count", record.unreadRecordCount),
                ("unread_bytes", record.unreadBytes),
                ("unread_frame_count_discarded", record.unreadFrameCountDiscarded),
                ("unread_record_count_discarded", record.unreadRecordCountDiscarded),
                ("unread_bytes_discarded", record.unreadBytesDiscarded),
                ("max_admitted_controller_entries", record.maxAdmittedControllerEntries),
                ("max_dormant_controller_entries", record.maxDormantControllerEntries),
                ("max_dormant_controller_bytes", record.maxDormantControllerBytes),
                ("trigger", record.trigger),
                ("reason", record.reason),
            ]
            do {
                try surfAcePersistRetentionDiagnostic(
                    "event=lockless_controller_retention_reclaimed \(surfAceDiagnosticFields(diagnosticFields))"
                )
            } catch {
                surfAceLifecycleLog(
                    "event=lockless_controller_retention_diagnostic_deferred \(error.localizedDescription)"
                )
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            guard let payload = try? Self.locklessJSON(record),
                  case .object(var fields) = payload else {
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            fields.removeValue(forKey: "eventId")
            fields.removeValue(forKey: "deliveredControllerInstanceIds")
            fields.removeValue(forKey: "recipientControllerInstanceIds")
            let envelope: [String: Any] = [
                "v": 1,
                "type": "event",
                "op": "event.controller_retention_reclaimed",
                "eventId": record.eventId,
                "sentAt": timestampNow(),
                "payload": Self.foundationJSON(.object(fields)),
            ]
            guard let json = encodeJSON(envelope) else {
                return blockedControllerIds.union(delivery.connectionTokensByControllerInstanceId.keys)
            }
            for controllerId in delivery.connectionTokensByControllerInstanceId.keys.sorted() {
                guard !blockedControllerIds.contains(controllerId),
                      let connectionToken = delivery.connectionTokensByControllerInstanceId[controllerId],
                      let connection = locklessConnectionsByConnectionUUID[connectionToken] else { continue }
                let ticket = ReclamationDelivery(eventId: record.eventId, controllerId: controllerId,
                                                 connectionToken: connectionToken)
                guard queuedReclamations.insert(ticket).inserted else { continue }
                await connection.sender.enqueue(text: json, priority: .event) { [weak self, weak adapter] error in
                    Task { @MainActor in
                        guard let self else { return }
                        defer { self.queuedReclamations.remove(ticket) }
                        guard error == nil else { return }
                        try? await adapter?.acknowledgeControllerRetentionReclamation(
                            eventId: ticket.eventId, deliveredControllerInstanceIds: [ticket.controllerId]
                        )
                    }
                }
            }
            if record.recipientControllerInstanceIds.isEmpty {
                try? await adapter.acknowledgeControllerRetentionReclamation(
                    eventId: record.eventId, deliveredControllerInstanceIds: []
                )
            }
        }
        return blockedControllerIds
    }

    func beginLocklessAdmissionDeliveryBarrier(connectionUUID: String) async {
        await acquireLocklessDeliveryTurn()
        locklessAdmissionDeliveryBarriers.insert(connectionUUID)
        releaseLocklessDeliveryTurn()
    }

    func endLocklessAdmissionDeliveryBarrier(connectionUUID: String) {
        guard locklessAdmissionDeliveryBarriers.remove(connectionUUID) != nil else { return }
        resumeLocklessDeliveryWaiters()
    }

    func withLocklessDeliveryTurn(
        bypassingAdmissionBarrier: String? = nil,
        _ operation: () async -> Void
    ) async {
        await acquireLocklessDeliveryTurn(bypassingAdmissionBarrier: bypassingAdmissionBarrier)
        await operation()
        releaseLocklessDeliveryTurn()
    }

    private func acquireLocklessDeliveryTurn(
        bypassingAdmissionBarrier: String? = nil
    ) async {
        while locklessDeliveryActive
            || locklessAdmissionDeliveryBarriers.contains(where: { $0 != bypassingAdmissionBarrier }) {
            await withCheckedContinuation { continuation in
                locklessDeliveryWaiters.append(continuation)
            }
        }
        locklessDeliveryActive = true
    }

    private func releaseLocklessDeliveryTurn() {
        locklessDeliveryActive = false
        resumeLocklessDeliveryWaiters()
    }

    private func resumeLocklessDeliveryWaiters() {
        let waiters = locklessDeliveryWaiters
        locklessDeliveryWaiters.removeAll()
        waiters.forEach { $0.resume() }
    }

    private func commitLocalMutation(
        adapter: SurfAceLocklessRuntimeAdapter,
        operation: String,
        mutate: @escaping SurfAceLocklessRuntimeAdapter.Mutation
    ) async throws -> SurfAceLocklessLocalCommit {
        try await adapter.commitLocalMutation(operation: operation, mutate: mutate)
    }

    private func fanoutLocklessConsumable(
        scopeId: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async {
        await withLocklessDeliveryTurn {
            let blockedControllerIds = await drainControllerRetentionReclamationsInCurrentTurn(
                adapter: adapter
            )
            for projection in await adapter.consumableProjections(scopeId: scopeId) {
                guard let connection = locklessConnectionsByConnectionUUID[projection.connectionToken],
                      !blockedControllerIds.contains(connection.controllerInstanceId) else {
                    continue
                }
                var envelopes: [[String: Any]] = []
                if !controlProjectionConnections.contains(projection.connectionToken), !projection.delta.records.isEmpty {
                    envelopes.append([
                        "v": 1, "type": "event", "op": "event.lockless_consumable_delta",
                        "eventId": randomHex(prefix: "ev", byteCount: 8), "sentAt": timestampNow(),
                        "payload": (try? Self.jsonObject(projection.delta)) ?? [:],
                    ])
                }
                if let gap = projection.snapshot.cursor.gap {
                    envelopes.append([
                        "v": 1, "type": "event", "op": "event.consumable_overflow",
                        "eventId": randomHex(prefix: "ev", byteCount: 8), "sentAt": timestampNow(),
                        "payload": [
                            "firstRetainedSequence": projection.snapshot.firstRetainedSequence,
                            "gap": (try? Self.jsonObject(gap)) ?? [:],
                            "lastRetainedSequence": projection.snapshot.lastRetainedSequence,
                            "scopeId": scopeId,
                        ],
                    ])
                }
                envelopes.append([
                    "v": 1, "type": "event", "op": "event.consumable_available",
                    "eventId": randomHex(prefix: "ev", byteCount: 8), "sentAt": timestampNow(),
                    "payload": ["scopeId": scopeId],
                ])
                for envelope in envelopes {
                    guard let json = encodeJSON(envelope) else { continue }
                    await connection.sender.enqueue(text: json, priority: .event)
                }
            }
        }
    }

    private func ensureLocklessAdapter() throws -> SurfAceLocklessRuntimeAdapter {
        if let locklessAdapter { return locklessAdapter }
        let stateURL: URL
        if let locklessStateURLOverride {
            stateURL = locklessStateURLOverride
        } else {
            stateURL = outboundStorage.appendingPathComponent("authority.json")
        }
        let store = SurfAceLocklessGenerationStore(stateURL: stateURL)
        // Capture source durably with the established client identity even
        // while Bonjour has not selected a registry transport yet.
        let annotationClientId = annotationClientIdOverride ?? identity?.clientId
        let adapter = try SurfAceLocklessRuntimeAdapter(store: store, annotationClientId: annotationClientId)
        locklessAdapter = adapter
        return adapter
    }

    private var configuredRegistryURL: URL? {
        currentRegistrySources().compactMap(\.url).first
    }

    /// Registry sources ahead of Bonjour, in priority order: the non-persistent
    /// environment override, then the operator-saved setting.
    private func currentRegistrySources() -> [SurfAceRegistrySource] {
        var sources: [SurfAceRegistrySource] = []
        let rawOverride = configuredRegistryURLOverride?.absoluteString
            ?? ProcessInfo.processInfo.environment["SURF_ACE_URL"]?
                .trimmingCharacters(in: .whitespacesAndNewlines)
        if let rawOverride, !rawOverride.isEmpty {
            switch SurfAceRegistryURLValidation.validate(rawOverride) {
            case .success(let url): sources.append(.valid(.environment, url))
            case .failure(let error): sources.append(.invalid(.environment, reason: error.message))
            }
        }
        switch registrySettingStore.value {
        case .unset: break
        case .valid(let url): sources.append(.valid(.saved, url))
        case .invalid(_, let reason): sources.append(.invalid(.saved, reason: reason))
        }
        return sources
    }

    /// Saves a validated registry URL. An invalid edit leaves the last valid
    /// saved value unchanged and is reported through `registryURLValidationError`.
    @discardableResult
    func saveRegistryURL(_ text: String) -> Bool {
        switch SurfAceRegistryURLValidation.validate(text) {
        case .failure(let error):
            registryURLValidationError = error.message
            return false
        case .success(let url):
            registryURLValidationError = nil
            guard registrySettingStore.value != .valid(url) else { return true }
            registrySettingStore.save(url)
            registrySavedURL = url.absoluteString
            registryConfigurationChanged()
            return true
        }
    }

    func checkOutboundFleetURL(_ text: String) async -> (url: URL, fleetId: String)? {
        switch SurfAceRegistryURLValidation.validate(text) {
        case .failure(let error):
            registryURLValidationError = error.message
            return nil
        case .success(let location):
            do {
                guard let url = SurfAceFleetSession.normalize(location) else {
                    throw SurfAceFleetError("invalid_url", "Enter a fleet WebSocket URL")
                }
                let id = try await outboundSession.probe(url)
                registryURLValidationError = nil
                return (url, id)
            } catch {
                registryURLValidationError = error.localizedDescription
                return nil
            }
        }
    }

    func chooseOutboundFleet(url: URL, expectedFleet: String) {
        registrySettingStore.save(url)
        registrySavedURL = url.absoluteString
        outboundSession.switchFleet(at: url, expectedFleet: expectedFleet)
    }

    func clearRegistryURL() {
        registryURLValidationError = nil
        guard registrySettingStore.value != .unset else { return }
        registrySettingStore.clear()
        registrySavedURL = nil
        registryConfigurationChanged()
    }

    private func registryConfigurationChanged() {
        registrySourceReports = []
        outboundSession.reconnect()
    }

    private var configuredDirectEndpoint: String? { configuredDirectEndpointOverride }

    private static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
    }

    private static func foundationJSON(_ value: SurfAceLocklessJSON) -> Any {
        (try? jsonObject(value)) ?? NSNull()
    }

    private static func locklessJSON(fromFoundation value: Any) throws -> SurfAceLocklessJSON {
        try JSONDecoder().decode(
            SurfAceLocklessJSON.self,
            from: JSONSerialization.data(withJSONObject: value)
        )
    }

    private static func int64(_ value: Any?) -> Int64? {
        if let value = value as? Int64 { return value }
        if let value = value as? Int { return Int64(value) }
        if let value = value as? NSNumber { return value.int64Value }
        return nil
    }

    private struct LocklessResumeState {
        var pendingAcks: [SurfAceLocklessConsumableAcknowledgementIntent]
        var unresolvedRequestIds: [String]
    }

    private static func locklessResumeState(from value: Any?) throws -> LocklessResumeState {
        guard let value else { return LocklessResumeState(pendingAcks: [], unresolvedRequestIds: []) }
        guard let resume = value as? [String: Any],
              let rawAcks = resume["pendingAcks"] as? [[String: Any]],
              let scopes = resume["scopes"] as? [String: Any] else {
            throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
        }
        guard Set(resume.keys).isSubset(of: ["pendingAcks", "scopes", "unresolvedRequestIds"]),
              scopes.allSatisfy({ scopeId, value in
                  guard !scopeId.isEmpty,
                        let cursor = value as? [String: Any],
                        Set(cursor.keys) == ["cursor", "gapGeneration"],
                        let position = int64(cursor["cursor"]), position > 0,
                        let gapGeneration = int64(cursor["gapGeneration"]), gapGeneration >= 0 else {
                      return false
                  }
                  return true
              }) else {
            throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
        }
        let pendingAcks = try rawAcks.map { acknowledgement in
            guard Set(acknowledgement.keys).isSubset(of: ["cursor", "gapGeneration", "scopeId"]) else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            guard let scopeId = acknowledgement["scopeId"] as? String,
                  !scopeId.isEmpty,
                  let cursor = int64(acknowledgement["cursor"]),
                  cursor > 0 else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            let gapGeneration = int64(acknowledgement["gapGeneration"])
            if let gapGeneration, gapGeneration < 0 {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            return SurfAceLocklessConsumableAcknowledgementIntent(
                cursor: cursor, gapGeneration: gapGeneration, scopeId: scopeId
            )
        }
        let unresolvedRequestIds: [String]
        if let raw = resume["unresolvedRequestIds"] {
            guard let ids = raw as? [String], ids.allSatisfy({ !$0.isEmpty }) else {
                throw SurfAceLocklessRuntimeAdapterError.invalidAdmission
            }
            unresolvedRequestIds = ids
        } else {
            unresolvedRequestIds = []
        }
        return LocklessResumeState(
            pendingAcks: pendingAcks, unresolvedRequestIds: unresolvedRequestIds
        )
    }

    nonisolated private static func locklessSurfaceScopeId(_ surfaceId: String) -> String {
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let encoded = surfaceId.addingPercentEncoding(withAllowedCharacters: unreserved) ?? surfaceId
        return "surface:\(encoded)"
    }

    nonisolated private static func locklessPaneScopeId(surfaceId: String, paneId: Int64) -> String {
        "pane:\(locklessSurfaceScopeId(surfaceId).dropFirst("surface:".count)):\(paneId)"
    }

    func handleContentApply(id: String, payload: [String: Any], surfaceId: String) async -> [String: Any] {
        guard let paneId = payload["paneId"] as? Int,
              let pane = pane(surfaceId: surfaceId, paneId: paneId),
              let revision = payload["revision"] as? Int else {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "paneId and revision are required")
        }
        let restoreAttemptId = payload["restoreAttemptId"] as? String
        surfAceGatewayLog(
            "event=incoming_content_apply \(surfAceDiagnosticFields([("clear", payload["clear"] as? Bool), ("content_id", payload["contentId"] as? String), ("pane_id", paneId), ("restore_attempt_id", restoreAttemptId), ("revision", revision), ("surface_id", surfaceId)]))"
        )

        if let clear = payload["clear"] as? Bool, clear {
            guard revision == pane.currentEntry.revision + 1 else {
                return staleRevisionResponse(op: "content.apply", id: id, expectedRevision: pane.currentEntry.revision + 1)
            }
            guard !pane.annotationMode else {
                pane.toast = "Finish annotation (Done) to navigate"
                return makeErrorResponse(op: "content.apply", id: id, code: "invalid_operation", message: "annotation mode is active")
            }
            if !surfAceEntryIsVisibleEmpty(pane.currentEntry) {
                pane.backStack.append(pane.currentEntry)
                trimVisibleHistory(pane)
            }
            pane.forwardStack.removeAll()
            pane.currentTarget = nil
            pane.currentEntry = .empty(revision: revision)
            pane.pendingFlushStrokes.removeAll()
            pane.firstPendingStrokeAt = nil
            pane.lastPendingStrokeAt = nil
            pane.lastSelection = nil
            pane.lastNavigationURL = nil
            pane.lastPage = nil
            pane.pendingSnapshotHintReason = nil
            #if os(tvOS)
            pane.htmlDiagnostic = nil
            #endif
            pane.bridge?.render(entry: nil, restoreViewport: nil)
            surfAceLifecycleLog(
                "event=render_transition_empty \(surfAceDiagnosticFields([("actor", "content.apply.clear"), ("pane_id", paneId), ("restore_attempt_id", restoreAttemptId), ("revision", revision), ("surface_id", surfaceId)]))"
            )
            restorePaneDrawing(surfaceId: surfaceId, pane: pane)
            var response = mutationAck(id: id, op: "content.apply", paneId: paneId, entry: pane.currentEntry)
            if var payloadObject = response["payload"] as? [String: Any],
               let topologyRevision = payload["topologyRevision"] as? Int {
                payloadObject["topologyRevision"] = topologyRevision
                response["payload"] = payloadObject
            }
            return response
        }

        guard let contentId = payload["contentId"] as? String else {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "contentId is required")
        }
        guard revision == pane.currentEntry.revision + 1 else {
            return staleRevisionResponse(op: "content.apply", id: id, expectedRevision: pane.currentEntry.revision + 1)
        }
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_operation", message: "annotation mode is active")
        }
        guard payloadByteCount(payload) <= maxFrameBytes else {
            return makeErrorResponse(op: "content.apply", id: id, code: "content_too_large", message: "content exceeds maxFrameBytes")
        }

        let frame: SurfAceFrame
        do {
            frame = try SurfAceFrame.from(contentId: contentId, revision: revision, jsonObject: payload)
        } catch SurfAceFrameParseError.unsupportedType {
            return makeErrorResponse(op: "content.apply", id: id, code: "unsupported_content_type", message: "unsupported contentType")
        } catch SurfAceFrameParseError.invalidContentID {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "contentId must match ct_<8hex>")
        } catch SurfAceFrameParseError.missingField(let field) {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "missing \(field)")
        } catch {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "invalid content.apply payload")
        }

        #if os(tvOS)
        if frame.contentType == .html || frame.contentType == .canvas || frame.contentType == .video {
            if case .html(let html, _) = frame.payload { pane.htmlDiagnostic = SurfAceTVHTMLDiagnostic(html: html) }
            pane.toast = "Apple TV does not support \(frame.contentType.rawValue) content."
            return makeErrorResponse(op: "content.apply", id: id, code: "unsupported_content_type", message: "unsupported contentType")
        }
        do { try SurfAceTVPaneView.validate(frame.payload) }
        catch { return makeErrorResponse(op: "content.apply", id: id, code: "render_failed", message: "Content could not be rendered; previous content is unchanged") }
        #else
        if frame.contentType == .canvas {
            return makeErrorResponse(op: "content.apply", id: id, code: "unsupported_content_type", message: "unsupported contentType")
        }
        #endif

        guard let historyOwnerToken = normalizedHistoryOwnerToken(from: payload["historyOwnerToken"]) else {
            return makeErrorResponse(op: "content.apply", id: id, code: "invalid_payload", message: "historyOwnerToken is required")
        }
        let shouldRestoreViewport = shouldPreserveHTMLViewportAcrossContentSet(
            currentEntry: pane.currentEntry,
            incomingFrame: frame,
            historyOwnerToken: historyOwnerToken
        )
        let restoreViewport: SurfAceViewport?
        if shouldRestoreViewport,
           let snapshot = await pane.bridge?.fetchSnapshotMetadata() {
            pane.lastViewport = snapshot.viewport
            pane.lastSelection = snapshot.selection ?? pane.lastSelection
            restoreViewport = snapshot.viewport
        } else if shouldRestoreViewport {
            restoreViewport = pane.lastViewport
        } else {
            restoreViewport = nil
        }
        let historyInfo = applyContentSet(frame: frame, to: pane, historyOwnerToken: historyOwnerToken)
        #if os(tvOS)
        pane.htmlDiagnostic = nil
        #endif
        applyRestoredDrawingsPayload(payload["restoredDrawings"], to: pane)
        pane.currentTarget = nil

        pane.pendingFlushStrokes.removeAll()
        pane.firstPendingStrokeAt = nil
        pane.lastPendingStrokeAt = nil
        pane.lastSelection = nil
        pane.lastNavigationURL = nil
        pane.lastPage = nil
        pane.pendingSnapshotHintReason = pane.bridge == nil || frame.contentType == .html ? "after_render" : nil
        if let bridge = pane.bridge {
            bridge.render(entry: pane.currentEntry, restoreViewport: restoreViewport)
            noteRenderDiagnostics(
                surfaceId: surfaceId,
                pane: pane,
                bridgeAttached: true,
                status: "render_requested",
                message: nil
            )
        } else {
            noteRenderDiagnostics(
                surfaceId: surfaceId,
                pane: pane,
                bridgeAttached: false,
                status: "pending_renderer",
                message: "pane renderer not attached"
            )
        }
        restorePaneDrawing(surfaceId: surfaceId, pane: pane)
        if frame.contentType != .html, pane.bridge != nil {
            sendSnapshotHint(surfaceId: surfaceId, reason: "after_render")
        }

        var response = mutationAck(
            id: id,
            op: "content.apply",
            paneId: paneId,
            entry: pane.currentEntry,
            historyInfo: historyInfo
        )
        if var payloadObject = response["payload"] as? [String: Any],
           let topologyRevision = payload["topologyRevision"] as? Int {
            payloadObject["topologyRevision"] = topologyRevision
            payloadObject["render"] = pane.lastRenderDiagnostics.payload
            response["payload"] = payloadObject
        } else if var payloadObject = response["payload"] as? [String: Any] {
            payloadObject["render"] = pane.lastRenderDiagnostics.payload
            response["payload"] = payloadObject
        }
        return response
    }

    func materializeTargetApply(id: String, payload: [String: Any], surfaceId: String) async -> [String: Any] {
        func result(
            requestId: String,
            targetId: String,
            paneLineageId: String,
            targetEpoch: Int,
            status: String,
            errorCode: String? = nil,
            message: String? = nil,
            materializedState: [String: Any]? = nil
        ) -> [String: Any] {
            var resultPayload: [String: Any] = [
                "requestId": requestId,
                "targetId": targetId,
                "paneLineageId": paneLineageId,
                "targetEpoch": targetEpoch,
                "status": status,
                "appliedAt": isoTimestampNow(),
            ]
            if let errorCode { resultPayload["errorCode"] = errorCode }
            if let message { resultPayload["message"] = message }
            if let materializedState { resultPayload["materializedState"] = materializedState }
            return [
                "v": 1,
                "type": "response",
                "op": "target.apply.result",
                "id": id,
                "ok": true,
                "sentAt": timestampNow(),
                "payload": resultPayload,
            ]
        }

        let requestId = payload["requestId"] as? String ?? ""
        let targetId = payload["targetId"] as? String ?? ""
        let paneLineageId = payload["paneLineageId"] as? String ?? ""
        let targetEpoch = payload["targetEpoch"] as? Int ?? 0
        guard payload["targetKind"] as? String == "browser_url" else {
            return result(requestId: requestId, targetId: targetId, paneLineageId: paneLineageId, targetEpoch: targetEpoch, status: "rejected", errorCode: "unsupported_target_kind", message: "unsupported target kind")
        }
        guard let header = payload["targetHeader"] as? [String: Any],
              let requiredCapabilities = header["requiredCapabilities"] as? [String],
              requiredCapabilities.contains("target.browser_url.v1"),
              targetCapabilitiesSupport(requiredCapabilities),
              header["replaySemantics"] as? String == "navigate" else {
            return result(requestId: requestId, targetId: targetId, paneLineageId: paneLineageId, targetEpoch: targetEpoch, status: "rejected", errorCode: "capability_missing", message: "required target capability is not advertised")
        }
        guard let pane = paneByLineage(surfaceId: surfaceId, paneLineageId: paneLineageId) else {
            return result(requestId: requestId, targetId: targetId, paneLineageId: paneLineageId, targetEpoch: targetEpoch, status: "rejected", errorCode: "pane_lineage_missing", message: "pane lineage is unknown")
        }
        guard !pane.annotationMode else {
            pane.toast = "Finish annotation (Done) to navigate"
            return result(requestId: requestId, targetId: targetId, paneLineageId: paneLineageId, targetEpoch: targetEpoch, status: "rejected", errorCode: "policy_denied", message: "annotation mode is active")
        }
        guard let targetPayload = payload["targetPayload"] as? [String: Any],
              let url = targetPayload["url"] as? String,
              safeBrowserURL(url) != nil else {
            return result(requestId: requestId, targetId: targetId, paneLineageId: paneLineageId, targetEpoch: targetEpoch, status: "rejected", errorCode: "unsafe_payload", message: "browser_url targetPayload.url must be http or https")
        }

        if !surfAceEntryIsVisibleEmpty(pane.currentEntry) {
            pane.backStack.append(pane.currentEntry)
            trimVisibleHistory(pane)
        }
        pane.forwardStack.removeAll()
        pane.currentEntry = .browserURL(
            targetId: targetId,
            targetEpoch: targetEpoch,
            url: url,
            title: (payload["display"] as? [String: Any])?["title"] as? String,
            allowedSnapshotFallback: targetPayload["allowedSnapshotFallback"] as? Bool,
            fallbackSnapshotTargetId: targetPayload["fallbackSnapshotTargetId"] as? String
        )
        pane.currentEntry.senderDisplayName = SurfAceRuntime.senderDisplayName(
            from: payload["display"] as? [String: Any]
        )
        pane.currentEntry.provenanceDisplayName = SurfAceRuntime.provenanceDisplayName(
            from: payload["display"] as? [String: Any]
        )
        let displayProvenance = (payload["display"] as? [String: Any])?["provenance"] as? [String: Any]
        pane.currentEntry.provenanceSessionKey = SurfAceRuntime.nonEmptyString(displayProvenance?["sessionKey"])
        pane.currentEntry.provenanceSource = SurfAceRuntime.nonEmptyString(displayProvenance?["source"])
        pane.currentEntry.provenanceAgentId = SurfAceRuntime.nonEmptyString(displayProvenance?["agentId"])
        pane.currentEntry.provenanceStreamLabel = SurfAceRuntime.nonEmptyString(displayProvenance?["streamLabel"])
        pane.currentEntry.provenancePushedAt = SurfAceRuntime.nonEmptyString(displayProvenance?["pushedAt"])
        pane.pendingFlushStrokes.removeAll()
        pane.firstPendingStrokeAt = nil
        pane.lastPendingStrokeAt = nil
        pane.lastSelection = nil
        pane.lastNavigationURL = url
        pane.lastPage = nil
        pane.currentTarget = SurfAcePaneTargetState(
            targetId: targetId,
            targetKind: "browser_url",
            paneLineageId: paneLineageId,
            targetEpoch: targetEpoch,
            restorePolicy: payload["restoreReason"] as? String == "initial_apply" ? "confirm" : "auto",
            currentState: "current",
            targetHeader: payload["targetHeader"] as? [String: Any],
            targetPayload: targetPayload,
            lastApplyEvidence: nil
        )
        pane.pendingSnapshotHintReason = "after_render"
        let navigationResult = await (pane.bridge?.renderBrowserURL(entry: pane.currentEntry) ??
            SurfAceBrowserNavigationResult(errorMessage: "pane bridge is not attached", status: "failed", url: url))
        restorePaneDrawing(surfaceId: surfaceId, pane: pane)

        let resultPayload = Self.browserURLApplyResultPayload(
            requestId: requestId,
            targetId: targetId,
            paneLineageId: paneLineageId,
            targetEpoch: targetEpoch,
            url: navigationResult.url.isEmpty ? url : navigationResult.url,
            status: navigationResult.status,
            errorMessage: navigationResult.errorMessage,
            errorDomain: navigationResult.errorDomain,
            errorCode: navigationResult.errorCode,
            appliedAt: isoTimestampNow()
        )
        let response = [
            "v": 1,
            "type": "response",
            "op": "target.apply.result",
            "id": id,
            "ok": true,
            "sentAt": timestampNow(),
            "payload": resultPayload,
        ] as [String: Any]
        pane.currentTarget?.lastApplyEvidence = response["payload"] as? [String: Any]
        return response
    }

    private func targetCapabilitiesSupport(_ requiredCapabilities: [String]) -> Bool {
        requiredCapabilities.allSatisfy { targetCapabilities.contains($0) }
    }

    private func handleSocketTermination(connectionUUID: String) async {
        terminatedConnectionUUIDs.insert(connectionUUID)
        endLocklessAdmissionDeliveryBarrier(connectionUUID: connectionUUID)
        controlProjectionConnections.remove(connectionUUID)
        if locklessConnectionsByConnectionUUID.removeValue(forKey: connectionUUID) != nil {
            try? await locklessAdapter?.disconnect(
                connectionToken: connectionUUID,
                disconnectedAt: timestampNow()
            )
            if let locklessAdapter {
                await drainControllerRetentionReclamations(adapter: locklessAdapter)
            }
        }
    }

    private func mutationAck(
        id: String,
        op: String,
        paneId: Int,
        entry: SurfAcePaneEntry,
        historyInfo: [String: Any]? = nil
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "paneId": paneId,
            "currentContentId": jsonValue(entry.contentId),
            "currentRevision": entry.revision,
            "contentType": jsonValue(entry.contentType?.rawValue),
            "contentId": jsonValue(entry.contentId),
        ]
        historyInfo?.forEach { payload[$0.key] = $0.value }

        return [
            "v": 1,
            "type": "response",
            "op": op,
            "id": id,
            "ok": true,
            "sentAt": timestampNow(),
            "payload": payload,
        ]
    }

    private func contentDisplayPayload(for entry: SurfAcePaneEntry) -> [String: Any]? {
        var display: [String: Any] = [:]
        if let title = entry.title, !title.isEmpty {
            display["title"] = title
        }
        if let senderDisplayName = entry.senderDisplayName, !senderDisplayName.isEmpty {
            display["senderDisplayName"] = senderDisplayName
        }

        var provenance: [String: Any] = [:]
        if let displayName = entry.provenanceDisplayName, !displayName.isEmpty {
            provenance["displayName"] = displayName
        }
        if let sessionKey = entry.provenanceSessionKey, !sessionKey.isEmpty {
            provenance["sessionKey"] = sessionKey
        }
        if let source = entry.provenanceSource, !source.isEmpty {
            provenance["source"] = source
        }
        if let agentId = entry.provenanceAgentId, !agentId.isEmpty {
            provenance["agentId"] = agentId
        }
        if let streamLabel = entry.provenanceStreamLabel, !streamLabel.isEmpty {
            provenance["streamLabel"] = streamLabel
        }
        if let pushedAt = entry.provenancePushedAt, !pushedAt.isEmpty {
            provenance["pushedAt"] = pushedAt
        }
        if !provenance.isEmpty {
            display["provenance"] = provenance
        }
        return display.isEmpty ? nil : display
    }

    private func staleRevisionResponse(op: String, id: String, expectedRevision: Int) -> [String: Any] {
        makeErrorResponse(
            op: op,
            id: id,
            code: "stale_revision",
            message: "revision mismatch",
            details: ["expectedRevision": expectedRevision]
        )
    }

    private func sendEvent(surfaceId: String, op: String, payload: [String: Any], sentAt: Int64? = nil) {
        Task {
            _ = await sendEventAsync(surfaceId: surfaceId, op: op, payload: payload, sentAt: sentAt)
        }
    }

    private func sendEventAsync(
        surfaceId: String,
        op: String,
        payload: [String: Any],
        sentAt: Int64? = nil,
        eventId: String? = nil
    ) async -> Bool {
        do {
            guard locklessAdapter != nil else { return false }
            let locklessPayload = try Self.locklessJSON(fromFoundation: payload)
            let delivered = await fanoutLocklessCommittedEvent(
                op: op, payload: locklessPayload, sentAt: sentAt, eventId: eventId
            )
            if let annotationDirectEventResultOverride,
               op == "event.annotation_committed" {
                return await annotationDirectEventResultOverride(op, delivered)
            }
            return delivered
        } catch {
            surfaceById[surfaceId]?.lastError = "Event send failed: \(error.localizedDescription)"
            return false
        }
    }

    private func sendLifecycleEvent(surfaceId: String, op: String, payload: [String: Any]) {
        sendEvent(surfaceId: surfaceId, op: op, payload: payload)
    }

    private func broadcastLifecycleEvent(op: String, payload: [String: Any]) {
        sendEvent(surfaceId: payload["surfaceId"] as? String ?? "", op: op, payload: payload)
    }

    private func sendSnapshotHint(surfaceId: String, reason: String) {
        guard eventIsEnabled(surfaceId: surfaceId, eventName: "event.snapshot_hint") else { return }
        sendEvent(surfaceId: surfaceId, op: "event.snapshot_hint", payload: ["reason": reason])
    }

    func resizeSplit(surfaceId: String, path: [Int], childIndex: Int, delta: CGFloat, extent: CGFloat) {
        guard let surface = surfaceById[surfaceId], extent > 0 else { return }
        let target = splitNode(at: path, in: surface.paneLayout)
        guard case .split(_, let children, _) = target,
              childIndex >= 0,
              childIndex + 1 < children.count else { return }
        let weights = children.map(\.layoutWeight)
        let total = max(weights.reduce(0, +), 1)
        let deltaWeight = Double(delta / extent) * total
        let pairTotal = weights[childIndex] + weights[childIndex + 1]
        let minimumWeight = min(max(0.05, total * 0.05), pairTotal / 2)
        let nextBefore = min(
            max(minimumWeight, weights[childIndex] + deltaWeight),
            max(minimumWeight, pairTotal - minimumWeight)
        )
        var nextWeights = weights
        nextWeights[childIndex] = nextBefore
        nextWeights[childIndex + 1] = max(minimumWeight, pairTotal - nextBefore)
        resizeSplit(surfaceId: surfaceId, path: path, weights: nextWeights)
    }

    func resizeSplit(
        surfaceId: String, path: [Int], weights: [Double],
        expectedTopologyRevision: Int64? = nil,
        onComplete: @escaping () -> Void = {}
    ) {
        resizeSplit(
            surfaceId: surfaceId, path: path, weights: weights,
            expectedTopologyRevision: expectedTopologyRevision,
            shouldCommit: { true }, onComplete: onComplete
        )
    }

    func resizeSplit(
        surfaceId: String, path: [Int], weights: [Double],
        expectedTopologyRevision: Int64? = nil,
        shouldCommit: @escaping @MainActor () -> Bool,
        onComplete: @escaping () -> Void
    ) {
        guard let surface = surfaceById[surfaceId] else {
            onComplete()
            return
        }
        let target = splitNode(at: path, in: surface.paneLayout)
        guard case .split(_, let children, _) = target,
              weights.count == children.count else {
            onComplete()
            return
        }
        if let adapter = locklessAdapter {
            if committedOutboundState?.outbound != nil {
                orderOutboundWindowEdit([surfaceId]) { [self] in
                    if shouldCommit() {
                        await commitLocalResize(adapter: adapter, surfaceId: surfaceId, path: path, weights: weights,
                            expectedSplitIdentity: target.layoutIdentity, expectedTopologyRevision: expectedTopologyRevision)
                    }
                    onComplete()
                }
                return
            }
            let priorResizeCommit = resizeCommitTail
            resizeCommitTail = Task { @MainActor in
                await priorResizeCommit?.value
                // The scene may have become inactive while this end request
                // waited for an earlier resize's durable commit and fanout.
                guard shouldCommit() else {
                    onComplete()
                    return
                }
                await commitLocalResize(
                    adapter: adapter,
                    surfaceId: surfaceId,
                    path: path,
                    weights: weights,
                    expectedSplitIdentity: target.layoutIdentity,
                    expectedTopologyRevision: expectedTopologyRevision
                )
                onComplete()
            }
            return
        }
        guard shouldCommit() else {
            onComplete()
            return
        }
        guard children.map(\.layoutWeight) != weights else {
            onComplete()
            return
        }
        let nextLayout = surface.paneLayout.updatingSplitWeights(path: path, weights: weights)
        surface.paneLayout = nextLayout
        surface.topologyEpoch += 1
        persistSurfaceTopology(surfaceId: surfaceId)
        sendLifecycleEvent(
            surfaceId: surfaceId,
            op: "event.topology_changed",
            payload: topologyChangedPayload(for: surface)
        )
        onComplete()
    }

    #if os(tvOS)
    func confirmTVArrangement(surfaceId: String, preview: SurfAceTVArrangement) async throws {
        let adapter = try locklessAuthorityForLocalMutation()
        let expected = preview.expectedRevision
        let result: SurfAceLocklessLocalCommit
        if preview.action == .resize {
            guard let resize = preview.resizeRequest,
                  let committed = try await adapter.commitLocalResize(surfaceId: surfaceId,
                    path: resize.path, weights: resize.weights, expectedSplitIdentity: resize.identity,
                    expectedTopologyRevision: expected) else { return }
            result = committed
        } else if preview.action == .split {
            let claims = try await claimNewPaneLabels(surfaceId: surfaceId,
                expectedTopologyRevision: expected, newPaneCount: 1, adapter: adapter)
            let paneId = Int64(preview.paneId)
            let direction = preview.direction.rawValue
            result = try await adapter.commitLocalMutation(operation: "local.pane.split") { state, sequence in
                let mutation = try SurfAceLocklessTopologyOperations.paneSplit(state: &state,
                    surfaceId: surfaceId, paneId: paneId, count: 2, direction: direction,
                    expectedTopologyRevision: expected, assignedPaneLabels: claims.labels,
                    assignedPaneLineages: claims.lineages, assignedPaneGenerations: claims.generations)
                return .object(["surfaceId": .string(surfaceId), "topology": mutation.topology,
                    "topologyRevision": .integer(mutation.topologyRevision)])
            }
            for (paneId, label) in claims.labels {
                if let lineage = claims.lineages[paneId] { confirmedPaneLabels["\(surfaceId):\(lineage)"] = label }
            }
        } else {
            let desired = try canonicalTopologyJSON(from: SurfAcePersistedPaneLayoutNode(from: preview.preview))
            let original = try canonicalTopologyJSON(from: SurfAcePersistedPaneLayoutNode(from: preview.original))
            guard desired != original else { return }
            result = try await adapter.commitLocalMutation(operation: "local.topology.apply") { state, sequence in
                let mutation = try SurfAceLocklessTopologyOperations.topologyApply(state: &state,
                    surfaceId: surfaceId, targetPaneId: nil, desired: desired, allowDestroyPaneIds: [],
                    expectedTopologyRevision: expected)
                return .object(["surfaceId": .string(surfaceId), "topology": mutation.topology,
                    "topologyRevision": .integer(mutation.topologyRevision)])
            }
        }
        try projectLocklessAuthorityState(await adapter.snapshot())
        await fanoutLocklessCommittedEvent(op: "event.topology_changed", payload: result.result)
        await drainControllerRetentionReclamations(adapter: adapter)
    }
    #endif

    private func commitLocalResize(
        adapter: SurfAceLocklessRuntimeAdapter,
        surfaceId: String,
        path: [Int],
        weights: [Double],
        expectedSplitIdentity: String,
        expectedTopologyRevision: Int64?
    ) async {
        do {
            guard let commit = try await adapter.commitLocalResize(
                surfaceId: surfaceId,
                path: path,
                weights: weights,
                expectedSplitIdentity: expectedSplitIdentity,
                expectedTopologyRevision: expectedTopologyRevision
            ) else { return }
            try projectLocklessAuthorityState(await adapter.snapshot())
            guard case .object(let result) = commit.result,
                  let topology = result["topology"],
                  case .integer(let revision) = result["topologyRevision"] else { return }
            await fanoutLocklessCommittedEvent(
                op: "event.topology_changed",
                payload: .object([
                    "surfaceId": .string(surfaceId),
                    "topology": topology,
                    "topologyRevision": .integer(revision),
                ])
            )
            await drainControllerRetentionReclamations(adapter: adapter)
            resizeSaveFailures.remove(surfaceId)
            if endpointError?.hasPrefix("Lockless resize mutation failed:") == true {
                endpointError = nil
            }
        } catch {
            endpointError = "Lockless resize mutation failed: \(error.localizedDescription)"
            resizeSaveFailures.insert(surfaceId)
        }
    }

    private func splitNode(at path: [Int], in node: SurfAcePaneLayoutNode) -> SurfAcePaneLayoutNode {
        guard let first = path.first,
              case .split(_, let children, _) = node,
              children.indices.contains(first) else {
            return node
        }
        return splitNode(at: Array(path.dropFirst()), in: children[first])
    }

    private func noteRenderDiagnostics(
        surfaceId: String,
        pane: SurfAcePaneModel,
        bridgeAttached: Bool,
        status: String,
        message: String?
    ) {
        pane.lastRenderDiagnostics = SurfAceRenderDiagnostics(
            bridgeAttached: bridgeAttached,
            contentId: pane.currentEntry.contentId,
            contentType: pane.currentEntry.contentType,
            revision: pane.currentEntry.revision,
            status: status,
            message: message
        )
        surfAceLifecycleLog(
            "event=render_diagnostics \(surfAceDiagnosticFields([("surface_id", surfaceId), ("pane_id", pane.paneId), ("content_id", pane.currentEntry.contentId), ("content_type", pane.currentEntry.contentType?.rawValue), ("revision", pane.currentEntry.revision), ("bridge_attached", bridgeAttached), ("status", status), ("message", message)]))"
        )
    }

    private func eventIsEnabled(surfaceId: String, eventName: String) -> Bool {
        _ = surfaceId
        _ = eventName
        return locklessAdapter != nil
    }

    private func restorePaneDrawing(surfaceId: String, pane: SurfAcePaneModel) {
        guard let bridge = pane.bridge else { return }
        if let outbound = committedOutboundState?.outbound,
           let ref = outbound.windows[surfaceId]?.panes[pane.paneLineageId] {
            bridge.setAnnotationBackground(pane.annotationMode ? outbound.drawingDrafts?[ref]?.image : nil)
        }
        let restored = pane.currentEntry.drawingData.isEmpty && !pane.activeStrokes.isEmpty
            ? bridge.restoreDrawingStrokes(pane.activeStrokes)
            : bridge.restoreDrawing(from: pane.currentEntry.drawingData, strokes: pane.activeStrokes)
        let hasPersistedDrawing = !pane.currentEntry.drawingData.isEmpty || !pane.activeStrokes.isEmpty
        pane.drawingRestoreWarningVisible = hasPersistedDrawing && !restored
        if pane.drawingRestoreWarningVisible {
            pane.toast = "Annotation restore failed"
        }
    }

    private func clearPaneDrawings(_ pane: SurfAcePaneModel) {
        pane.currentEntry.drawingData = Data()
        pane.currentEntry.strokesById.removeAll()
        pane.pendingFlushStrokes.removeAll()
        pane.firstPendingStrokeAt = nil
        pane.lastPendingStrokeAt = nil
        pane.bridge?.clearDrawings()
    }

    private func applyRestoredDrawingsPayload(_ restoredDrawings: Any?, to pane: SurfAcePaneModel) {
        guard let restoredDrawings else { return }
        guard JSONSerialization.isValidJSONObject(restoredDrawings),
              let data = try? JSONSerialization.data(withJSONObject: restoredDrawings),
              let strokes = try? JSONDecoder().decode([SurfAceStroke].self, from: data) else {
            return
        }
        pane.currentEntry.strokesById = Dictionary(uniqueKeysWithValues: strokes.map { ($0.strokeId, $0) })
        pane.currentEntry.drawingData = Data()
    }

    private func scheduleDrawingFlush(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        pane.pendingFlushTask?.cancel()

        guard !pane.pendingFlushStrokes.isEmpty,
              let lastDirtyAt = pane.lastPendingStrokeAt else { return }

        let config = SurfAceDrawingFlushConfig.default
        let idleDeadline = lastDirtyAt + Int64(config.idleWindowMs)
        let maxDeadline = (pane.firstPendingStrokeAt ?? lastDirtyAt) + Int64(config.maxIntervalMs)
        let fireAt = min(idleDeadline, maxDeadline)
        let delay = max(0, fireAt - timestampNow())

        pane.pendingFlushTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(delay)))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self?.flushDrawing(surfaceId: surfaceId, paneId: paneId)
            }
        }
    }

    private func flushDrawing(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              let contentId = pane.currentEntry.contentId,
              !pane.pendingFlushStrokes.isEmpty, !pane.isDrawingFlushSending else {
            return
        }

        if locklessAdapter?.committedRegistrationSnapshot().outbound != nil {
            flushOutboundDrawing(surfaceId: surfaceId, paneId: paneId, pane: pane)
            return
        }
        let config = SurfAceDrawingFlushConfig.default
        let lastDirtyAt = pane.lastPendingStrokeAt ?? timestampNow()
        let reason: String
        if let lastSuccessfulFlushAt = pane.lastSuccessfulFlushAt {
            let elapsed = Int64(Date().timeIntervalSince(lastSuccessfulFlushAt) * 1000)
            reason = elapsed >= Int64(config.maxIntervalMs) ? "max_interval" : "idle_window"
        } else {
            reason = "idle_window"
        }

        let strokes = pane.pendingFlushStrokes
        let firstStrokeAt = pane.firstPendingStrokeAt ?? strokes.first?.points.first?.timestamp ?? timestampNow()
        let lastStrokeAt = strokes.last?.points.last?.timestamp ?? lastDirtyAt
        let pointsCount = strokes.reduce(0) { $0 + $1.points.count }

        pane.isDrawingFlushSending = true
        let payload: [String: Any] = [
            "paneId": paneId,
            "contentId": contentId,
            "revision": pane.currentEntry.revision,
            "flushId": randomHex(prefix: "fl", byteCount: 8),
            "flushReason": reason,
            "idleWindowMs": config.idleWindowMs,
            "maxIntervalMs": config.maxIntervalMs,
            "strokes": jsonObject(fromEncodable: strokes) ?? [],
            "strokeCount": strokes.count,
            "pointsCount": pointsCount,
            "firstStrokeAt": firstStrokeAt,
            "lastStrokeAt": lastStrokeAt,
        ]

        let key = "\(surfaceId):\(paneId)"
        annotationFlushTasks[key] = Task { @MainActor in
            defer { annotationFlushTasks.removeValue(forKey: key) }
            let directEvent = await self.stageAnnotationDirectFlush(
                surfaceId: surfaceId, paneId: paneId, strokes: strokes, payload: payload
            )
            let eventPayload = directEvent.flatMap(Self.annotationDirectPayload) ?? payload
            let eventStrokeIds = Set((eventPayload["strokes"] as? [[String: Any]] ?? [])
                .compactMap { $0["strokeId"] as? String })
            let eventStrokes = strokes.filter { eventStrokeIds.contains($0.strokeId) }
            await self.publishAnnotationDelta(surfaceId: surfaceId, paneId: paneId,
                                              strokes: eventStrokes, flushPayload: eventPayload)
            let succeeded = await self.sendEventAsync(
                surfaceId: surfaceId, op: "event.drawing_flush", payload: eventPayload,
                sentAt: directEvent?.sentAt, eventId: directEvent?.eventId
            )
            if succeeded, let directEvent {
                await self.markAnnotationDirectFlushDelivered(
                    surfaceId: surfaceId, paneId: paneId, eventId: directEvent.eventId
                )
            }
            guard let pane = self.pane(surfaceId: surfaceId, paneId: paneId) else { return }
            pane.isDrawingFlushSending = false
            if succeeded {
                pane.pendingFlushStrokes.removeAll { eventStrokeIds.contains($0.strokeId) }
                pane.deliveredClosedFrameCount += 1
                pane.firstPendingStrokeAt = pane.pendingFlushStrokes.first?.points.first?.timestamp
                pane.lastPendingStrokeAt = pane.pendingFlushStrokes.last?.points.last?.timestamp
                pane.lastSuccessfulFlushAt = Date()
                if !pane.pendingFlushStrokes.isEmpty {
                    self.scheduleDrawingFlush(surfaceId: surfaceId, paneId: paneId)
                }
                self.drainPendingAnnotationCommit(surfaceId: surfaceId, paneId: paneId)
            } else {
                self.scheduleDrawingFlush(surfaceId: surfaceId, paneId: paneId)
            }
        }
    }

    private func publishAnnotationDelta(surfaceId: String, paneId: Int,
                                        strokes: [SurfAceStroke], flushPayload: [String: Any]) async {
        guard let adapter = locklessAdapter,
              let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        let snapshot = await adapter.snapshot()
        let frame = snapshot.annotationPublisher?.openFrame(surfaceId: surfaceId, paneId: paneId)
        let pending = frame.map { $0.sourceStrokeCount - $0.publishedStrokeCount } ?? strokes.count
        guard pending > 0 else { return }
        let contentId = pane.currentEntry.contentId
        let contentType = pane.currentEntry.contentType?.rawValue
        let frameId = frame?.frameId
        let revision = pane.currentEntry.revision
        let viewport = (try? Self.jsonObject(pane.lastViewport)) as? [String: Any]
        let unpublished = frame.map { Array($0.strokes.dropFirst($0.publishedStrokeCount)) } ?? []
        let expectedIds = Set(unpublished.map(\.strokeId))
        let sourceStrokes = strokes.filter { expectedIds.contains($0.strokeId) }
        if frame?.failed == false && sourceStrokes.isEmpty { return }
        let matchesUnpublishedPrefix = sourceStrokes.map(\.strokeId)
            == Array(unpublished.prefix(sourceStrokes.count)).map(\.strokeId)
        let lossCount = min(strokes.count, pending)
        var recordData: Data?
        if let frame, !frame.failed, !sourceStrokes.isEmpty, matchesUnpublishedPrefix,
           let contentId, contentId == frame.contentId, let contentType,
           let viewport, let encoded = jsonObject(fromEncodable: sourceStrokes) {
            var sourcePayload = flushPayload
            sourcePayload["strokes"] = encoded
            sourcePayload["strokeCount"] = sourceStrokes.count
            sourcePayload["pointsCount"] = sourceStrokes.reduce(0) { $0 + $1.points.count }
            sourcePayload["firstStrokeAt"] = sourceStrokes.first?.points.first?.timestamp ?? 0
            sourcePayload["lastStrokeAt"] = sourceStrokes.last?.points.last?.timestamp ?? 0
            let record: [String: Any] = [
                "paneId": paneId, "frameId": frame.frameId, "kind": "live_delta",
                "contentId": contentId, "revision": revision, "contentType": contentType,
                "sourceTimestamp": Self.annotationSourceTimestamp(), "viewport": viewport,
                "payload": sourcePayload,
            ]
            recordData = try? JSONSerialization.data(withJSONObject: record)
        }
        do {
            let data = recordData
            let appended = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox -> [String: String]? in
                let current = outbox.openFrame(surfaceId: surfaceId, paneId: paneId)
                guard current?.frameId == frameId,
                      current?.publishedStrokeCount == frame?.publishedStrokeCount else {
                    return nil
                }
                if let data, let record = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    let currentUnpublished = current.map {
                        Array($0.strokes.dropFirst($0.publishedStrokeCount))
                    } ?? []
                    guard sourceStrokes.map(\.strokeId)
                        == Array(currentUnpublished.prefix(sourceStrokes.count)).map(\.strokeId) else {
                        return nil
                    }
                    _ = try outbox.append(surfaceId: surfaceId, record: record)
                    outbox.advanceFramePublished(surfaceId: surfaceId, paneId: paneId,
                                                 by: sourceStrokes.count)
                } else {
                    try outbox.lose(surfaceId: surfaceId, code: "annotation_source_strokes_unavailable")
                    outbox.advanceFramePublished(surfaceId: surfaceId, paneId: paneId,
                                                 by: lossCount)
                }
                return Self.annotationQueueFields(outbox: outbox, surfaceId: surfaceId, frameId: frameId)
            }
            if let appended {
                recordAnnotationQueueCheckpoint(appended)
                projectAnnotationDeliveryFeedback(await adapter.snapshot())
                annotationPublisher?.notify()
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_delta_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
        }
    }

    nonisolated private static func annotationQueueFields(outbox: SurfAceAnnotationOutbox,
                                                         surfaceId: String, frameId: String?) -> [String: String] {
        guard let surface = outbox.surfaces[surfaceId] else { return [:] }
        let head = surface.fifo.last
        var fields = ["client_id": outbox.clientId, "source_epoch": outbox.sourceEpoch,
                      "surface_id": surfaceId,
                      "outbox_depth": String(surface.fifo.count + (surface.trailingGap == nil ? 0 : 1))]
        fields["frame_id"] = frameId
        fields["source_event_id"] = surface.trailingGap?.sourceEventId ?? head?.sourceEventId
        fields["source_sequence"] = surface.trailingGap?.through ?? head?.sourceSequence
        return fields
    }

    private func recordAnnotationQueueCheckpoint(_ savedFields: [String: String]) {
        var fields = savedFields
        fields["at"] = Self.annotationSourceTimestamp()
        fields["publisher_available"] = annotationPublisher == nil ? "false" : "true"
        surfAceServerRuntimeLog("event=annotation_queued \(surfAceDiagnosticFields(fields.sorted { $0.key < $1.key }.map { ($0.key, $0.value as CustomStringConvertible?) }))")
    }

    private static func annotationSourceTimestamp() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date())
    }

    private static func annotationDirectPayload(_ event: SurfAceAnnotationDirectEvent)
        -> [String: Any]? {
        guard let data = event.payload.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private func stageAnnotationDirectFlush(surfaceId: String, paneId: Int,
                                            strokes: [SurfAceStroke], payload: [String: Any]) async
        -> SurfAceAnnotationDirectEvent? {
        guard let adapter = locklessAdapter,
              let frame = await adapter.snapshot().annotationPublisher?
                .openFrame(surfaceId: surfaceId, paneId: paneId) else { return nil }
        if let pending = frame.pendingDirectFlush { return pending }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let serialized = String(data: data, encoding: .utf8) else { return nil }
        let sourceViewport: String? = pane(surfaceId: surfaceId, paneId: paneId)
            .flatMap { try? JSONEncoder().encode($0.lastViewport) }
            .flatMap { String(data: $0, encoding: .utf8) } ?? frame.lastSourceViewport
        let event = SurfAceAnnotationDirectEvent(
            eventId: randomHex(prefix: "ev", byteCount: 8), payload: serialized,
            sentAt: timestampNow(),
            throughStrokeCount: (frame.deliveredDirectStrokeCount ?? 0) + strokes.count,
            sourceViewport: sourceViewport
        )
        let stageMaxBytes = annotationDirectStageMaxBytesForTesting ?? SurfAceAnnotationOutbox.maximumBytes
        do {
            return try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                guard outbox.openFrame(surfaceId: surfaceId, paneId: paneId)?.frameId == frame.frameId else {
                    return nil as SurfAceAnnotationDirectEvent?
                }
                try outbox.stageDirectFlush(
                    surfaceId: surfaceId, paneId: paneId, event: event,
                    maxBytes: stageMaxBytes
                )
                return event
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_direct_flush_stage_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            if let outboxError = error as? SurfAceAnnotationOutboxError,
               case .invalidLimit = outboxError {
                await abandonUnstagedAnnotationFrame(surfaceId: surfaceId, paneId: paneId,
                                                      frameId: frame.frameId)
            }
            return nil
        }
    }

    private func abandonUnstagedAnnotationFrame(surfaceId: String, paneId: Int,
                                                 frameId: String) async {
        guard let adapter = locklessAdapter else { return }
        do {
            _ = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                try outbox.abandonUnstagedDirectFrame(surfaceId: surfaceId, paneId: paneId,
                                                     frameId: frameId)
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_unstaged_frame_abandon_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
        }
    }

    private func markAnnotationDirectFlushDelivered(surfaceId: String, paneId: Int,
                                                    eventId: String) async {
        guard let adapter = locklessAdapter else { return }
        do {
            try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                try outbox.markDirectFlushDelivered(surfaceId: surfaceId, paneId: paneId,
                                                    eventId: eventId)
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_direct_flush_mark_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
        }
    }

    private func publishStagedAnnotationDelta(surfaceId: String, paneId: Int,
                                              frame: SurfAceAnnotationOpenFrame,
                                              event: SurfAceAnnotationDirectEvent) async -> Bool {
        guard let adapter = locklessAdapter else { return false }
        if frame.publishedStrokeCount >= event.throughStrokeCount { return true }
        guard let payload = Self.annotationDirectPayload(event),
              let strokes = payload["strokes"] as? [[String: Any]],
              strokes.count == event.throughStrokeCount - frame.publishedStrokeCount,
              let viewportText = event.sourceViewport,
              let viewportData = viewportText.data(using: .utf8),
              let viewport = try? JSONSerialization.jsonObject(with: viewportData) as? [String: Any],
              let contentType = frame.contentType else {
            surfAceServerRuntimeLog("event=annotation_staged_delta_unavailable \(surfAceDiagnosticFields([("frame_id", frame.frameId)]))")
            return false
        }
        let record: [String: Any] = [
            "paneId": paneId, "frameId": frame.frameId, "kind": "live_delta",
            "contentId": frame.contentId, "revision": frame.revision ?? 0,
            "contentType": contentType, "sourceTimestamp": Self.annotationSourceTimestamp(),
            "viewport": viewport, "payload": payload,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: record) else { return false }
        let strokeCount = strokes.count
        do {
            let appended = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox -> [String: String]? in
                guard let current = outbox.openFrame(surfaceId: surfaceId, paneId: paneId),
                      current.frameId == frame.frameId,
                      current.pendingDirectFlush?.eventId == event.eventId,
                      current.publishedStrokeCount == frame.publishedStrokeCount else { return nil }
                guard let record = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    return nil
                }
                _ = try outbox.append(surfaceId: surfaceId, record: record)
                outbox.advanceFramePublished(surfaceId: surfaceId, paneId: paneId,
                                             by: strokeCount)
                return Self.annotationQueueFields(outbox: outbox, surfaceId: surfaceId, frameId: frame.frameId)
            }
            if let appended {
                recordAnnotationQueueCheckpoint(appended)
                projectAnnotationDeliveryFeedback(await adapter.snapshot())
                annotationPublisher?.notify()
            }
            return appended != nil
        } catch {
            surfAceServerRuntimeLog("event=annotation_staged_delta_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            return false
        }
    }

    private func stageAnnotationDirectCommit(surfaceId: String, paneId: Int,
                                             payload: [String: Any]) async
        -> SurfAceAnnotationDirectEvent? {
        guard let adapter = locklessAdapter,
              let frame = await adapter.snapshot().annotationPublisher?
                .openFrame(surfaceId: surfaceId, paneId: paneId) else { return nil }
        if let pending = frame.pendingDirectCommit { return pending }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let serialized = String(data: data, encoding: .utf8) else { return nil }
        let event = SurfAceAnnotationDirectEvent(
            eventId: randomHex(prefix: "ev", byteCount: 8), payload: serialized,
            sentAt: timestampNow(), throughStrokeCount: frame.sourceStrokeCount
        )
        let stageMaxBytes = annotationDirectStageMaxBytesForTesting ?? SurfAceAnnotationOutbox.maximumBytes
        do {
            let staged = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                guard outbox.openFrame(surfaceId: surfaceId, paneId: paneId)?.frameId == frame.frameId else {
                    return nil as SurfAceAnnotationDirectEvent?
                }
                try outbox.stageDirectCommit(
                    surfaceId: surfaceId, paneId: paneId, event: event,
                    maxBytes: stageMaxBytes
                )
                return event
            }
            if staged != nil { await annotationCommitStagePreparation?() }
            return staged
        } catch {
            surfAceServerRuntimeLog("event=annotation_direct_commit_stage_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            if let outboxError = error as? SurfAceAnnotationOutboxError,
               case .invalidLimit = outboxError {
                await abandonUnstagedAnnotationFrame(surfaceId: surfaceId, paneId: paneId,
                                                      frameId: frame.frameId)
            }
            return nil
        }
    }

    private func markAnnotationDirectCommitDelivered(surfaceId: String, paneId: Int,
                                                     eventId: String) async -> Bool {
        guard let adapter = locklessAdapter else { return false }
        do {
            try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                try outbox.markDirectCommitDelivered(surfaceId: surfaceId, paneId: paneId,
                                                     eventId: eventId)
            }
            return true
        } catch {
            surfAceServerRuntimeLog("event=annotation_direct_commit_mark_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            return false
        }
    }

    private func markAnnotationDirectCommitAttempted(surfaceId: String, paneId: Int,
                                                     eventId: String) async -> Bool {
        guard let adapter = locklessAdapter else { return false }
        do {
            try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                try outbox.markDirectCommitAttempted(surfaceId: surfaceId, paneId: paneId,
                                                     eventId: eventId)
            }
            return true
        } catch {
            surfAceServerRuntimeLog("event=annotation_direct_commit_attempt_mark_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            return false
        }
    }

    private func requestAnnotationCommit(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              pane.currentEntry.contentId != nil else {
            return
        }
        pane.pendingAnnotationCommit = true
        if pane.isDrawingFlushSending {
            return
        }
        if !pane.pendingFlushStrokes.isEmpty {
            flushDrawing(surfaceId: surfaceId, paneId: paneId)
            return
        }
        drainPendingAnnotationCommit(surfaceId: surfaceId, paneId: paneId)
    }

    private func drainPendingAnnotationCommit(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId),
              pane.pendingAnnotationCommit else {
            return
        }
        guard let contentId = pane.currentEntry.contentId else {
            pane.pendingAnnotationCommit = false
            return
        }
        guard !pane.isDrawingFlushSending, pane.pendingFlushStrokes.isEmpty else {
            return
        }

        pane.pendingAnnotationCommit = false
        let revision = pane.currentEntry.revision
        let contentType = pane.currentEntry.contentType?.rawValue
        let payload: [String: Any] = [
            "paneId": paneId,
            "contentId": contentId,
            "revision": revision,
            "committedAt": timestampNow(),
        ]
        let key = "\(surfaceId):\(paneId)"
        annotationCommitTasks[key] = Task { @MainActor in
            defer { annotationCommitTasks.removeValue(forKey: key) }
            guard eventIsEnabled(surfaceId: surfaceId, eventName: "event.annotation_committed") else { return }
            let directEvent = await stageAnnotationDirectCommit(
                surfaceId: surfaceId, paneId: paneId, payload: payload
            )
            // Staging can suspend while a same-context re-entry is requested.
            // Leave the staged intent for the mode mutation to cancel before
            // the explicit direct commit has entered the send path.
            guard !annotationReentryRequested.contains(key) else { return }
            if let directEvent {
                guard await markAnnotationDirectCommitAttempted(
                    surfaceId: surfaceId, paneId: paneId, eventId: directEvent.eventId
                ) else { return }
            }
            guard !annotationReentryRequested.contains(key) else { return }
            let eventPayload = directEvent.flatMap(Self.annotationDirectPayload) ?? payload
            let delivered = await sendEventAsync(
                surfaceId: surfaceId, op: "event.annotation_committed", payload: eventPayload,
                sentAt: directEvent?.sentAt, eventId: directEvent?.eventId
            )
            var durableBoundary = false
            if delivered, let directEvent {
                durableBoundary = await markAnnotationDirectCommitDelivered(
                    surfaceId: surfaceId, paneId: paneId, eventId: directEvent.eventId
                )
            }
            if durableBoundary, let adapter = locklessAdapter {
                await finalizeAnnotationSourceFrame(
                    adapter: adapter, surfaceId: surfaceId, paneId: paneId,
                    revision: revision, contentType: contentType
                )
            }
        }
    }

    private func finalizeAnnotationSourceFrame(adapter: SurfAceLocklessRuntimeAdapter,
                                               surfaceId: String, paneId: Int,
                                               revision: Int, contentType: String?) async {
        guard let frame = await adapter.snapshot().annotationPublisher?
            .openFrame(surfaceId: surfaceId, paneId: paneId),
              frame.commitRequested == true,
              frame.directCommitDelivered == true else { return }
        let png = Data(base64Encoded: frame.image)
        let pngSignature = Data([137, 80, 78, 71, 13, 10, 26, 10])
        let validImage = png.map { $0.count <= 10_485_760 && $0.starts(with: pngSignature) } ?? false
        let frameObject: [String: Any] = [
            "frameId": frame.frameId, "contextKey": frame.contextKey,
            "contentId": frame.contentId, "scrollOffset": ["x": frame.scrollOffset.x, "y": frame.scrollOffset.y],
            "viewport": ["width": frame.viewport.width, "height": frame.viewport.height,
                         "scale": frame.viewport.scale],
            "openedAt": frame.openedAt, "updatedAt": frame.updatedAt,
            "image": frame.image, "strokes": jsonObject(fromEncodable: frame.strokes) ?? [],
        ]
        var closedFrame = frameObject
        if let url = frame.url { closedFrame["url"] = url }
        var recordData: Data?
        if !frame.failed, validImage, let contentType = contentType ?? frame.contentType,
           !frame.contentId.isEmpty,
           let png {
            let hash = SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined()
            let record: [String: Any] = [
                "paneId": paneId, "frameId": frame.frameId, "kind": "frame_commit",
                "contentId": frame.contentId, "revision": revision, "contentType": contentType,
                "sourceTimestamp": Self.annotationSourceTimestamp(),
                "viewport": ["width": frame.viewport.width, "height": frame.viewport.height,
                             "scale": frame.viewport.scale],
                "payload": ["frame": closedFrame, "imageSha256": hash],
            ]
            recordData = try? JSONSerialization.data(withJSONObject: record)
        }
        do {
            try await annotationFrameCommitPreparation?()
            let data = recordData
            let appended = try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox -> [String: String]? in
                guard let current = outbox.openFrame(surfaceId: surfaceId, paneId: paneId),
                      current.frameId == frame.frameId,
                      current.commitRequested == true,
                      current.directCommitDelivered == true else { return nil }
                if current.sourceStrokeCount > current.publishedStrokeCount {
                    try outbox.lose(surfaceId: surfaceId, code: "annotation_final_delta_unavailable")
                    outbox.markFramePublished(surfaceId: surfaceId, paneId: paneId)
                }
                if let data, let record = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    _ = try outbox.append(surfaceId: surfaceId, record: record)
                } else {
                    try outbox.lose(surfaceId: surfaceId, code: "annotation_frame_commit_unavailable")
                }
                outbox.closeFrame(surfaceId: surfaceId, paneId: paneId)
                return Self.annotationQueueFields(outbox: outbox, surfaceId: surfaceId, frameId: frame.frameId)
            }
            if let appended {
                recordAnnotationQueueCheckpoint(appended)
                projectAnnotationDeliveryFeedback(await adapter.snapshot())
                annotationPublisher?.notify()
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_commit_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard let self, self.locklessAdapter != nil else { return }
                await self.finalizeAnnotationSourceFrame(
                    adapter: adapter, surfaceId: surfaceId, paneId: paneId,
                    revision: revision, contentType: contentType
                )
            }
        }
    }

    private func resumeRequestedAnnotationSourceCommits(allowReentryForFrame: String? = nil) async {
        guard let adapter = locklessAdapter else { return }
        let state = await adapter.snapshot()
        for (surfaceId, surface) in state.annotationPublisher?.surfaces ?? [:] {
            for (paneKey, initialFrame) in surface.openFrames ?? [:]
                where initialFrame.commitRequested == true {
                if Task.isCancelled { return }
                guard let paneId = Int(paneKey) else { continue }
                let stagedFlush: SurfAceAnnotationDirectEvent?
                if let pending = initialFrame.pendingDirectFlush {
                    stagedFlush = pending
                } else if (initialFrame.deliveredDirectStrokeCount ?? 0) < initialFrame.sourceStrokeCount {
                    stagedFlush = await stageRecoveredAnnotationDirectFlush(
                        adapter: adapter, state: state, surfaceId: surfaceId,
                        paneId: paneId, frame: initialFrame
                    )
                } else {
                    stagedFlush = nil
                }
                if let stagedFlush {
                    guard let currentFrame = await adapter.snapshot().annotationPublisher?
                        .openFrame(surfaceId: surfaceId, paneId: paneId),
                        currentFrame.frameId == initialFrame.frameId,
                        currentFrame.commitRequested == true else { continue }
                    guard await publishStagedAnnotationDelta(
                        surfaceId: surfaceId, paneId: paneId,
                        frame: currentFrame, event: stagedFlush
                    ), let payload = Self.annotationDirectPayload(stagedFlush) else { continue }
                    let sent = await sendEventAsync(
                        surfaceId: surfaceId, op: "event.drawing_flush", payload: payload,
                        sentAt: stagedFlush.sentAt, eventId: stagedFlush.eventId
                    )
                    guard sent else { continue }
                    await markAnnotationDirectFlushDelivered(
                        surfaceId: surfaceId, paneId: paneId, eventId: stagedFlush.eventId
                    )
                }
                guard let frame = await adapter.snapshot().annotationPublisher?
                    .openFrame(surfaceId: surfaceId, paneId: paneId),
                    frame.frameId == initialFrame.frameId,
                    frame.commitRequested == true,
                    frame.pendingDirectFlush == nil,
                    (frame.deliveredDirectStrokeCount ?? 0) == frame.sourceStrokeCount else {
                    continue
                }
                let frameKey = "\(surfaceId):\(paneId)"
                if frame.directCommitDelivered != true &&
                    annotationReentryRequested.contains(frameKey) && frameKey != allowReentryForFrame {
                    continue
                }
                if frame.directCommitDelivered != true {
                    let pane = state.liveSurfaces[surfaceId]?.panes[paneKey]
                    let payload: [String: Any] = [
                        "paneId": paneId, "contentId": frame.contentId,
                        "revision": Int(pane?.history.visible.revision ?? Int64(frame.revision ?? 0)),
                        "committedAt": timestampNow(),
                    ]
                    guard let stagedCommit = await stageAnnotationDirectCommit(
                        surfaceId: surfaceId, paneId: paneId, payload: payload
                    ), let eventPayload = Self.annotationDirectPayload(stagedCommit) else { continue }
                    guard !annotationReentryRequested.contains(frameKey) ||
                          frameKey == allowReentryForFrame else {
                        continue
                    }
                    guard await markAnnotationDirectCommitAttempted(
                        surfaceId: surfaceId, paneId: paneId, eventId: stagedCommit.eventId
                    ) else { continue }
                    guard !annotationReentryRequested.contains(frameKey) ||
                          frameKey == allowReentryForFrame else { continue }
                    let sent = await sendEventAsync(
                        surfaceId: surfaceId, op: "event.annotation_committed", payload: eventPayload,
                        sentAt: stagedCommit.sentAt, eventId: stagedCommit.eventId
                    )
                    guard sent, await markAnnotationDirectCommitDelivered(
                        surfaceId: surfaceId, paneId: paneId, eventId: stagedCommit.eventId
                    ) else { continue }
                }
                let pane = state.liveSurfaces[surfaceId]?.panes[paneKey]
                await finalizeAnnotationSourceFrame(
                    adapter: adapter, surfaceId: surfaceId, paneId: paneId,
                    revision: Int(pane?.history.visible.revision ?? Int64(frame.revision ?? 0)),
                    contentType: pane?.history.visible.contentType ?? frame.contentType
                )
            }
        }
    }

    private func stageRecoveredAnnotationDirectFlush(
        adapter: SurfAceLocklessRuntimeAdapter, state: SurfAceLocklessAuthorityState,
        surfaceId: String, paneId: Int, frame: SurfAceAnnotationOpenFrame
    ) async -> SurfAceAnnotationDirectEvent? {
        let delivered = frame.deliveredDirectStrokeCount ?? 0
        let strokeIds = frame.directStrokeIds ?? frame.strokes.map(\.strokeId)
        guard strokeIds.count == frame.sourceStrokeCount,
              delivered < frame.sourceStrokeCount,
              let viewport = frame.lastSourceViewport,
              let authorityPane = state.liveSurfaces[surfaceId]?.panes[String(paneId)],
              authorityPane.history.visible.contentId == frame.contentId,
              case .object(let annotations) = authorityPane.history.visible.annotations,
              let strokeJSON = annotations["strokesById"],
              let decoded = try? JSONDecoder().decode([String: SurfAceStroke].self,
                                                       from: JSONEncoder().encode(strokeJSON)) else {
            surfAceServerRuntimeLog("event=annotation_unstaged_flush_unavailable \(surfAceDiagnosticFields([("frame_id", frame.frameId)]))")
            return nil
        }
        let ids = Array(strokeIds.dropFirst(delivered))
        let strokes = ids.compactMap { decoded[$0] }
        guard strokes.count == ids.count, let first = strokes.first, let last = strokes.last else {
            surfAceServerRuntimeLog("event=annotation_unstaged_strokes_unavailable \(surfAceDiagnosticFields([("frame_id", frame.frameId)]))")
            return nil
        }
        let config = SurfAceDrawingFlushConfig.default
        let payload: [String: Any] = [
            "paneId": paneId, "contentId": frame.contentId,
            "revision": frame.revision ?? 0,
            "flushId": randomHex(prefix: "fl", byteCount: 8),
            "flushReason": "idle_window", "idleWindowMs": config.idleWindowMs,
            "maxIntervalMs": config.maxIntervalMs,
            "strokes": jsonObject(fromEncodable: strokes) ?? [],
            "strokeCount": strokes.count,
            "pointsCount": strokes.reduce(0) { $0 + $1.points.count },
            "firstStrokeAt": first.points.first?.timestamp ?? frame.openedAt,
            "lastStrokeAt": last.points.last?.timestamp ?? frame.updatedAt,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let serialized = String(data: data, encoding: .utf8) else { return nil }
        let event = SurfAceAnnotationDirectEvent(
            eventId: randomHex(prefix: "ev", byteCount: 8), payload: serialized,
            sentAt: timestampNow(), throughStrokeCount: frame.sourceStrokeCount,
            sourceViewport: viewport
        )
        do {
            return try await adapter.transactAnnotationPublisher(surfaceId: surfaceId) { outbox in
                guard let current = outbox.openFrame(surfaceId: surfaceId, paneId: paneId),
                      current.frameId == frame.frameId, current.commitRequested == true,
                      current.pendingDirectFlush == nil,
                      (current.deliveredDirectStrokeCount ?? 0) == delivered,
                      current.sourceStrokeCount == frame.sourceStrokeCount else { return nil }
                try outbox.stageDirectFlush(surfaceId: surfaceId, paneId: paneId, event: event)
                return event
            }
        } catch {
            surfAceServerRuntimeLog("event=annotation_unstaged_flush_stage_failed \(surfAceDiagnosticFields([("error", String(describing: error))]))")
            return nil
        }
    }

    func pane(surfaceId: String, paneId: Int) -> SurfAcePaneModel? {
        surfaceById[surfaceId]?.panesById[paneId]
    }

    private func applyContentSet(frame: SurfAceFrame, to pane: SurfAcePaneModel, historyOwnerToken: String) -> [String: Any]? {
        let nextEntry = SurfAcePaneEntry.from(frame: frame, historyOwnerToken: historyOwnerToken)
        let shouldReplaceInPlace = !surfAceEntryIsVisibleEmpty(pane.currentEntry)
            && pane.currentEntry.historyOwnerToken == historyOwnerToken

        if shouldReplaceInPlace {
            pane.currentEntry = nextEntry
            return nil
        }

        var historyInfo: [String: Any]?
        if !surfAceEntryIsVisibleEmpty(pane.currentEntry) {
            let displacedEntry = pane.currentEntry
            pane.backStack.append(displacedEntry)
            trimVisibleHistory(pane)

            if let displacedContentId = displacedEntry.contentId,
               let displacedHistoryOwnerToken = displacedEntry.historyOwnerToken,
               displacedHistoryOwnerToken != historyOwnerToken {
                historyInfo = [
                    "historyAction": "displaced",
                    "displaced": [
                        "contentId": displacedContentId,
                        "historyOwnerToken": displacedHistoryOwnerToken,
                    ],
                ]
            }
        }
        pane.forwardStack.removeAll()
        pane.currentEntry = nextEntry
        return historyInfo
    }

    func shouldPreserveHTMLViewportAcrossContentSet(
        currentEntry: SurfAcePaneEntry,
        incomingFrame: SurfAceFrame,
        historyOwnerToken: String
    ) -> Bool {
        currentEntry.contentId != nil
            && currentEntry.contentType == .html
            && incomingFrame.contentType == .html
            && currentEntry.historyOwnerToken == historyOwnerToken
    }

    private func ensureActiveKeyboardPane(surface: SurfAceSurfaceModel) {
        if let activePaneId = surface.activeKeyboardPaneId,
           surface.panesById[activePaneId] != nil {
            return
        }
        surface.activeKeyboardPaneId = surface.paneLayout.paneIDs.first
    }

    private func parseTopologyLayoutNode(
        _ payload: [String: Any],
        panesById: [Int: SurfAcePaneModel]
    ) -> SurfAcePaneLayoutNode? {
        guard let type = payload["type"] as? String else {
            return nil
        }

        switch type {
        case "pane":
            guard let paneId = payload["paneId"] as? Int,
                  panesById[paneId] != nil else {
                return nil
            }
            return .leaf(paneId, weight: payload["weight"] as? Double)
        case "split":
            guard let directionRaw = payload["direction"] as? String,
                  let direction = SurfAceLayoutDirection(rawValue: directionRaw),
                  let childrenPayload = payload["children"] as? [[String: Any]] else {
                return nil
            }
            let children = childrenPayload.compactMap { parseTopologyLayoutNode($0, panesById: panesById) }
            guard children.count == childrenPayload.count else {
                return nil
            }
            return .split(direction: direction, children: children, weight: payload["weight"] as? Double)
        default:
            return nil
        }
    }

    private func viewportPayload(for surface: SurfAceSurfaceModel) -> [String: Any] {
        [
            "width": max(Int(surface.viewportSize.width.rounded()), 1),
            "height": max(Int(surface.viewportSize.height.rounded()), 1),
            "scale": Double(max(surface.viewportScale, 1)),
        ]
    }

    private func topologyLayoutPayload(_ node: SurfAcePaneLayoutNode) -> [String: Any] {
        switch node {
        case .empty:
            return ["type": "split", "direction": "horizontal", "children": []]
        case .leaf(let paneId, let weight):
            var payload: [String: Any] = ["type": "pane", "paneId": paneId]
            if let weight { payload["weight"] = weight }
            return payload
        case .split(let direction, let children, let weight):
            var payload: [String: Any] = [
                "type": "split",
                "direction": direction.rawValue,
                "children": children.map(topologyLayoutPayload),
            ]
            if let weight { payload["weight"] = weight }
            return payload
        }
    }

    private func topologyChangedPayload(for surface: SurfAceSurfaceModel) -> [String: Any] {
        [
            "surfaceId": surface.surfaceId,
            "topologyRevision": max(surface.topologyEpoch, 1),
            "layout": topologyLayoutPayload(surface.paneLayout),
            "panes": surface.panes.map { pane in
                [
                    "paneId": pane.paneId,
                    "paneLabel": pane.paneLabel > 0 ? pane.paneLabel as Any : NSNull(),
                    "name": jsonValue(pane.name),
                ]
            },
        ]
    }

    func paneViewportPayload(surfaceId: String, paneId: Int) -> [String: Any] {
        guard let surface = surfaceById[surfaceId],
              let pane = surface.panesById[paneId] else {
            return [
                "width": 1,
                "height": 1,
                "scale": 1,
            ]
        }
        guard let snapshot = currentPaneGeometrySnapshot(surface: surface, pane: pane) else {
            return viewportPayload(for: surface)
        }
        let rect = snapshot.contentViewport
        return [
            "width": max(Int(rect.width.rounded()), 1),
            "height": max(Int(rect.height.rounded()), 1),
            "scale": Double(max(snapshot.scale, 1)),
        ]
    }

    func paneGeometryPayload(surfaceId: String, paneId: Int) -> [String: Any] {
        guard let surface = surfaceById[surfaceId],
              let pane = surface.panesById[paneId] else {
            return fallbackPaneGeometryPayload(
                paneId: paneId,
                paneInstanceId: "",
                topologyEpoch: 0,
                surfaceEpoch: 0,
                scale: 1,
                surfaceBounds: CGRect(x: 0, y: 0, width: 1, height: 1)
            )
        }
        guard let snapshot = currentPaneGeometrySnapshot(surface: surface, pane: pane) else {
            return fallbackPaneGeometryPayload(
                paneId: paneId,
                paneInstanceId: pane.paneInstanceId,
                topologyEpoch: surface.topologyEpoch,
                surfaceEpoch: surface.surfaceEpoch,
                scale: surface.viewportScale,
                surfaceBounds: CGRect(origin: .zero, size: surface.viewportSize)
            )
        }
        let viewport = paneViewportPayload(surfaceId: surfaceId, paneId: paneId)
        return paneGeometryPayload(from: snapshot, viewport: viewport)
    }

    private func currentPaneGeometrySnapshot(surface: SurfAceSurfaceModel, pane: SurfAcePaneModel) -> SurfAcePaneGeometrySnapshot? {
        guard let snapshot = pane.geometrySnapshot,
              snapshot.topologyEpoch == surface.topologyEpoch,
              snapshot.surfaceEpoch == surface.surfaceEpoch else {
            return nil
        }
        return snapshot
    }

    private func paneGeometryPayload(from snapshot: SurfAcePaneGeometrySnapshot, viewport: [String: Any]) -> [String: Any] {
        [
            "paneId": snapshot.paneId,
            "paneInstanceId": snapshot.paneInstanceId,
            "topologyEpoch": snapshot.topologyEpoch,
            "surfaceEpoch": String(snapshot.surfaceEpoch),
            "geometryRevision": snapshot.geometryRevision,
            "coordinateSpace": snapshot.coordinateSpace,
            "surfaceBounds": rectPayload(snapshot.surfaceBounds),
            "paneFrame": rectPayload(snapshot.paneFrame),
            "contentViewport": rectPayload(snapshot.contentViewport),
            "protocolViewport": [
                "coordinateSpace": "protocol_viewport",
                "rect": rectPayload(snapshot.contentViewport),
                "viewport": viewport,
            ],
            "splitSpacingInsets": zeroInsetsPayload(),
            "safeAreaInsets": zeroInsetsPayload(),
            "scale": Double(max(snapshot.scale, 1)),
        ]
    }

    private func fallbackPaneGeometryPayload(
        paneId: Int,
        paneInstanceId: String,
        topologyEpoch: Int,
        surfaceEpoch: Int,
        scale: CGFloat,
        surfaceBounds: CGRect
    ) -> [String: Any] {
        let width = max(surfaceBounds.width, 1)
        let height = max(surfaceBounds.height, 1)
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        let viewport: [String: Any] = [
            "width": Int(width.rounded()),
            "height": Int(height.rounded()),
            "scale": Double(max(scale, 1)),
        ]
        return [
            "paneId": paneId,
            "paneInstanceId": paneInstanceId.isEmpty ? "unknown" : paneInstanceId,
            "topologyEpoch": topologyEpoch,
            "surfaceEpoch": String(surfaceEpoch),
            "geometryRevision": 0,
            "geometryUnavailable": true,
            "unavailableReason": "missing_resolved_snapshot",
            "coordinateSpace": SurfAcePaneGeometrySnapshot.coordinateSpace,
            "surfaceBounds": rectPayload(surfaceBounds),
            "paneFrame": rectPayload(rect),
            "contentViewport": rectPayload(rect),
            "protocolViewport": [
                "coordinateSpace": "protocol_viewport",
                "rect": rectPayload(rect),
                "viewport": viewport,
            ],
            "splitSpacingInsets": zeroInsetsPayload(),
            "safeAreaInsets": zeroInsetsPayload(),
            "scale": Double(max(scale, 1)),
        ]
    }

    private func rectPayload(_ rect: CGRect) -> [String: Any] {
        [
            "x": Double(rect.minX),
            "y": Double(rect.minY),
            "width": Double(rect.width),
            "height": Double(rect.height),
        ]
    }

    private func zeroInsetsPayload() -> [String: Any] {
        [
            "top": 0,
            "right": 0,
            "bottom": 0,
            "left": 0,
        ]
    }

    private func publishBonjour() {
        guard !isIsolatedTestHost, isStarted, enableFleetDiscovery else { return }
        surfAceServerRuntimeLog(
            "event=bonjour_publish_request \(surfAceDiagnosticFields([("name", screenName), ("port", serverPort)]))"
        )
        bonjourPublisher.publish(name: screenName, port: serverPort, txtRecord: bonjourTXTRecord())
    }

    private func refreshBonjourTXT() {
        guard isStarted, !isIsolatedTestHost, enableFleetDiscovery else { return }
        surfAceServerRuntimeLog(
            "event=bonjour_refresh \(surfAceDiagnosticFields([("busy", 0), ("surface_count", surfaces.count)]))"
        )
        bonjourPublisher.updateTXTRecord(bonjourTXTRecord())
    }

    private func bonjourTXTRecord() -> [String: String] {
        let firstSurface = surfaces.first
        let viewport = firstSurface.map(viewportPayload(for:)) ?? ["width": 1, "height": 1, "scale": 1]
        return [
            "name": screenName,
            "v": "1",
            "w": "\(viewport["width"] ?? 1)",
            "h": "\(viewport["height"] ?? 1)",
            "s": "\(viewport["scale"] ?? 1)",
            "cap": "\(contentBitmask(for: supportedContentTypes))",
            "busy": "0",
            "pk": fingerprint,
            "ws": webSocketPath,
            "tls": "0",
        ]
    }

    private func defaultViewport(surface: SurfAceSurfaceModel?) -> SurfAceViewport {
        SurfAceViewport(
            scrollOffset: SurfAcePoint(x: 0, y: 0),
            visibleRect: SurfAceRect(
                x: 0,
                y: 0,
                width: Double(max(surface?.viewportSize.width ?? 1, 1)),
                height: Double(max(surface?.viewportSize.height ?? 1, 1))
            ),
            contentSize: SurfAceSize(
                width: Double(max(surface?.viewportSize.width ?? 1, 1)),
                height: Double(max(surface?.viewportSize.height ?? 1, 1))
            ),
            zoomLevel: 1
        )
    }

    private func normalizeURL(_ url: String) -> String? {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let components = URLComponents(string: trimmed) else { return trimmed }
        return components.string ?? trimmed
    }

    private func renderableEntry(_ entry: SurfAcePaneEntry) -> SurfAcePaneEntry? {
        surfAceEntryIsVisibleEmpty(entry) ? nil : entry
    }

    private func trimVisibleHistory(_ pane: SurfAcePaneModel) {
        while pane.backStack.count + 1 + pane.forwardStack.count > 20 {
            if !pane.backStack.isEmpty {
                pane.backStack.removeFirst()
            } else if !pane.forwardStack.isEmpty {
                pane.forwardStack.removeLast()
            } else {
                break
            }
        }
    }

    private func payloadByteCount(_ payload: [String: Any]) -> Int {
        (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]).count) ?? 0
    }

    private func locklessAdapterErrorResult(
        op: String,
        id: String,
        error: SurfAceLocklessRuntimeAdapterError
    ) -> SurfAceProcessedRequestResult {
        let mapped = Self.locklessProtocolError(for: error)
        var details = mapped.details.mapValues { $0 as Any }
        details["targetErrorCode"] = mapped.targetErrorCode
        return SurfAceProcessedRequestResult(
            responseObject: makeErrorResponse(
                op: op,
                id: id,
                code: mapped.code,
                message: mapped.message,
                details: details.isEmpty ? nil : details
            )
        )
    }

    private func locklessCommittedFailureResult(
        _ committed: SurfAceLocklessCommittedMutation,
        adapter: SurfAceLocklessRuntimeAdapter
    ) -> SurfAceProcessedRequestResult? {
        guard committed.outcome == "resolved_failure" else { return nil }
        return try? locklessCommittedResponseResult(committed, adapter: adapter)
    }

    private func locklessCommittedResponseResult(
        _ committed: SurfAceLocklessCommittedMutation,
        adapter: SurfAceLocklessRuntimeAdapter,
        postSendAction: (@MainActor () async -> Void)? = nil
    ) throws -> SurfAceProcessedRequestResult {
        guard let response = Self.foundationJSON(committed.terminalResponse) as? [String: Any] else {
            throw SurfAceLocklessAuthorityError.invalidState("operation_terminal_response")
        }
        return SurfAceProcessedRequestResult(
            responseObject: response,
                postSendAction: { [weak self, weak adapter] in
                guard let self, let adapter else { return }
                if let postSendAction {
                    await postSendAction()
                }
                await self.drainControllerRetentionReclamations(adapter: adapter)
            }
        )
    }

    private func commitLocklessFailure(
        op: String,
        id: String,
        code: String,
        message _: String,
        details: [String: Any]? = nil,
        error: Error,
        connectionUUID: String,
        adapter: SurfAceLocklessRuntimeAdapter
    ) async -> SurfAceProcessedRequestResult {
        if let adapterError = error as? SurfAceLocklessRuntimeAdapterError {
            switch adapterError {
            case .receiptCapacity, .surfaceStateCapacity:
                return locklessAdapterErrorResult(op: op, id: id, error: adapterError)
            default:
                break
            }
        }
        if case .surfaceStateCapacity = error as? SurfAceLocklessTopologyOperationError {
            return SurfAceProcessedRequestResult(
                responseObject: makeErrorResponse(op: op, id: id, code: code, message: code, details: details)
            )
        }
        let response = makeErrorResponse(op: op, id: id, code: code, message: code, details: details)
        do {
            let exact = try Self.locklessJSON(fromFoundation: response)
            let committed = try await adapter.commitFailedMutation(
                connectionToken: connectionUUID,
                requestId: id,
                operation: op,
                terminalResponse: exact
            )
            return locklessCommittedFailureResult(committed, adapter: adapter) ?? SurfAceProcessedRequestResult(
                responseObject: response
            )
        } catch let adapterError as SurfAceLocklessRuntimeAdapterError {
            return locklessAdapterErrorResult(op: op, id: id, error: adapterError)
        } catch {
            return SurfAceProcessedRequestResult(responseObject: response)
        }
    }

    private func makeErrorResponse(
        op: String,
        id: String,
        code: String,
        message: String,
        details: [String: Any]? = nil
    ) -> [String: Any] {
        var error: [String: Any] = [
            "code": code,
            "message": message,
        ]
        if let details {
            error["details"] = details
        }

        return [
            "v": 1,
            "type": "response",
            "op": op,
            "id": id,
            "ok": false,
            "sentAt": timestampNow(),
            "error": error,
        ]
    }

    private func decodeJSONObject(from text: String) -> [String: Any]? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return object
    }

    private func jsonValue<T>(_ value: T?) -> Any {
        value ?? NSNull()
    }

    private func targetStatePayload(_ target: SurfAcePaneTargetState?) -> [String: Any]? {
        guard let target else { return nil }
        var payload: [String: Any] = [
            "targetId": target.targetId,
            "targetKind": target.targetKind,
            "paneLineageId": target.paneLineageId,
            "targetEpoch": target.targetEpoch,
            "restorePolicy": target.restorePolicy,
            "currentState": target.currentState,
        ]
        if let targetHeader = target.targetHeader {
            payload["targetHeader"] = targetHeader
        }
        if let targetPayload = target.targetPayload {
            payload["targetPayload"] = targetPayload
        }
        if let lastApplyEvidence = target.lastApplyEvidence {
            payload["lastApplyEvidence"] = lastApplyEvidence
        }
        return payload
    }

    static func browserURLApplyResultPayload(
        requestId: String,
        targetId: String,
        paneLineageId: String,
        targetEpoch: Int,
        url: String,
        status: String,
        errorMessage: String?,
        errorDomain: String? = nil,
        errorCode: Int? = nil,
        appliedAt: String
    ) -> [String: Any] {
        let applyStatus: String
        let navigationStatus: String
        let message: String
        switch status {
        case "applied":
            applyStatus = "applied"
            navigationStatus = "loaded"
            message = "browser_url navigation loaded"
        case "started_unverified":
            applyStatus = "applied"
            navigationStatus = "started_unverified"
            message = errorMessage ?? "browser_url navigation started but was not verified"
        default:
            applyStatus = "failed"
            navigationStatus = "failed"
            message = errorMessage ?? "browser_url navigation failed"
        }

        var payload: [String: Any] = [
            "requestId": requestId,
            "targetId": targetId,
            "paneLineageId": paneLineageId,
            "targetEpoch": targetEpoch,
            "status": applyStatus,
            "message": message,
            "materializedState": ["url": url, "replaySemantics": "navigate", "navigationStatus": navigationStatus],
            "appliedAt": appliedAt,
        ]
        if applyStatus == "failed" {
            payload["errorCode"] = browserURLNavigationErrorCode(errorDomain: errorDomain, errorCode: errorCode)
        }
        return payload
    }

    static func browserURLNavigationErrorCode(errorDomain: String?, errorCode: Int?) -> String {
        if errorDomain == "WebKitErrorDomain", errorCode == 102 {
            return "policy_denied"
        }
        return "materialization_failed"
    }

    private func safeBrowserURL(_ value: String) -> URL? {
        guard let url = URL(string: value),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    private func encodeJSON(_ object: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        return text
    }

    private func jsonObject(fromEncodable value: Encodable?) -> Any? {
        guard let value else { return nil }
        let encoder = JSONEncoder()
        guard let data = try? encoder.encode(AnyEncodable(value)),
              let object = try? JSONSerialization.jsonObject(with: data) else {
            return nil
        }
        return object
    }

    private func payloadHash(_ payload: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            return UUID().uuidString
        }
        return SHA256.hash(data: data).compactMap { String(format: "%02x", $0) }.joined()
    }

    private func jsonResponse(statusCode: Int, body: [String: Any]) -> HTTPServerResponse {
        let data = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data()
        return HTTPServerResponse(
            statusCode: statusCode,
            headers: ["Content-Type": "application/json"],
            body: data
        )
    }

    private func loadIdentityMapping() {
        guard let data = userDefaults.data(forKey: mappingStoreKey),
              let mapping = try? JSONDecoder().decode(SurfAceIdentityMapping.self, from: data) else {
            identityMapping = SurfAceIdentityMapping()
            return
        }
        identityMapping = mapping
    }

    private func persistIdentityMapping() {
        guard let data = try? JSONEncoder().encode(identityMapping) else { return }
        userDefaults.set(data, forKey: mappingStoreKey)
    }

    private func loadPersistedSurfaceTopologies() {
        guard let data = userDefaults.data(forKey: surfaceTopologyStoreKey),
              let mapping = try? JSONDecoder().decode([String: SurfAcePersistedSurfaceTopology].self, from: data) else {
            persistedSurfaceTopologies = [:]
            return
        }
        persistedSurfaceTopologies = mapping
        surfAceLifecycleLog(
            "event=state_restore_read_ok \(surfAceDiagnosticFields([("surface_count", mapping.count), ("surface_ids", mapping.keys.sorted().joined(separator: ","))]))"
        )
    }

    func persistSurfaceTopology(surfaceId: String) {
        guard let surface = surfaceById[surfaceId] else { return }
        persistedSurfaceTopologies[surfaceId] = SurfAcePersistedSurfaceTopology(surface: surface)
        persistSurfaceTopologies()
    }

    private func persistSurfaceTopologies() {
        guard let data = try? JSONEncoder().encode(persistedSurfaceTopologies) else { return }
        userDefaults.set(data, forKey: surfaceTopologyStoreKey)
    }

    private func normalizedHistoryOwnerToken(from value: Any?) -> String? {
        guard let value = value as? String else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func contentBitmask(for contentTypes: [SurfAceContentType]) -> Int {
        let bits: [SurfAceContentType: Int] = [
            .html: 1 << 0,
            .image: 1 << 1,
            .pdf: 1 << 2,
            .terminal: 1 << 3,
            .markdown: 1 << 4,
            .video: 1 << 5,
            .canvas: 1 << 6,
        ]
        return contentTypes.reduce(0) { $0 | (bits[$1] ?? 0) }
    }

    private func randomHex(prefix: String? = nil, byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        let hex: String
        if status == errSecSuccess {
            hex = bytes.map { String(format: "%02x", $0) }.joined()
        } else {
            hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        }
        if let prefix {
            return "\(prefix)_\(hex)"
        }
        return hex
    }

    private func timestampNow() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    private func isoTimestampNow() -> String {
        ISO8601DateFormatter().string(from: Date())
    }

    private func paneByLineage(surfaceId: String, paneLineageId: String) -> SurfAcePaneModel? {
        surfaceById[surfaceId]?.panes.first { $0.paneLineageId == paneLineageId }
    }

    private func startupFailureMessage(for error: Error) -> String {
        if case let NWError.posix(code) = error, code == .EADDRINUSE {
            return "Server failed after trying ports \(fixedServerPort)-\(fixedServerPort + SurfAceHTTPServer.fallbackPortOffsetLimit): port is already in use"
        }
        return "Server failed on fixed port \(fixedServerPort): \(error.localizedDescription)"
    }

    private static func provenanceDisplayName(from display: [String: Any]?) -> String? {
        guard let provenance = display?["provenance"] as? [String: Any] else { return nil }
        if let displayName = nonEmptyString(provenance["displayName"]) {
            return displayName
        }
        if let streamLabel = nonEmptyString(provenance["streamLabel"]) {
            return streamLabel
        }
        return nil
    }

    private static func senderDisplayName(from display: [String: Any]?) -> String? {
        nonEmptyString(display?["senderDisplayName"])
    }

    private static func nonEmptyString(_ value: Any?) -> String? {
        guard let string = value as? String, !string.isEmpty else { return nil }
        return string
    }
}

private struct AnyEncodable: Encodable {
    private let encodeImpl: (Encoder) throws -> Void

    init(_ value: Encodable) {
        self.encodeImpl = { encoder in
            try value.encode(to: encoder)
        }
    }

    func encode(to encoder: Encoder) throws {
        try encodeImpl(encoder)
    }
}

extension SurfAceRuntime {
    private var outboundStorage: URL {
        locklessStateURLOverride?.deletingLastPathComponent()
            ?? URL.applicationSupportDirectory.appending(path: "SurfAce/Outbound", directoryHint: .isDirectory)
    }

    func outboundAnnotationTransferFile() -> URL {
        outboundStorage.appendingPathComponent("annotation-transfer-" + UUID().uuidString)
    }

    private var outboundOwnership: SurfAceOutboundOwnershipStore {
        SurfAceOutboundOwnershipStore(file: outboundStorage.appendingPathComponent("local-ownership.json"))
    }

    var committedOutboundState: SurfAceLocklessAuthorityState? {
        locklessAdapter?.committedRegistrationSnapshot()
    }

    var outboundConnectionDescription: String? { centralConnectionError }
    var outboundFleetId: String? { committedOutboundState?.outbound?.selectedFleet }
    var outboundBinding: SurfAceFleetBinding? { committedOutboundState?.outbound?.current?.binding }
    var outboundInventoryRevision: Int64? { committedOutboundState?.outbound?.inventoryRevision }

    var outboundServiceLocations: [URL] {
        currentRegistrySources().compactMap(\.url) + (committedOutboundState?.outbound?.current.map { [$0.location] } ?? [])
    }

    var outboundCapabilities: SurfAceFleetFields {
        var actions = ["show", "split", "close", "inspect", "capture", "resize", "rename", "history",
                       "history.move", "clear", "read", "native.list", "annotations.remove"]
        var content = ["pdf", "image", "markdown"]
        #if !os(tvOS)
        if UIApplication.shared.supportsMultipleScenes { actions.append("open") }
        if SurfAceFeatureFlags.browserControlEnabled {
            actions.append(contentsOf: SurfAceFeatureFlags.browserControlActions)
        }
        content += ["url", "html", "video", "canvas"]
        #endif
        return ["actions": .array(actions.map(SurfAceLocklessJSON.string)),
                "contentKinds": .array(content.map(SurfAceLocklessJSON.string)),
                "annotations": .array([.string("append")]), "binaryParts": .bool(true)]
    }

    #if !os(tvOS)
    func handleBrowserControlFramesInvalidated(tokens: [String]) {
        outboundBrowserControl.handleFramesInvalidated(tokens: tokens)
    }
    #endif

    private func restoreOutboundOwnership() async throws {
        let adapter = try ensureLocklessAdapter()
        let owners = try outboundOwnership.read()
        try await adapter.outboundEdit { state in
            var outbound = state.outbound ?? SurfAceOutboundState()
            for (fleet, member) in outbound.memberships {
                guard let owner = owners[fleet], owner.binding == member.binding else {
                    outbound.memberships.removeValue(forKey: fleet)
                    continue
                }
                if owner.nextRef > outbound.nextRef || owner.inventoryRevision > outbound.inventoryRevision {
                    outbound.memberships[fleet]?.ownershipPending = true
                    outbound.nextRef = max(outbound.nextRef, owner.nextRef)
                    outbound.inventoryRevision = max(outbound.inventoryRevision, owner.inventoryRevision) + 1
                }
            }
            state.outbound = outbound
        }
    }

    func selectOutboundFleet(_ fleet: String, deliberately: Bool) async throws {
        if outboundOwnershipReadFailed {
            try await restoreOutboundOwnership()
            outboundOwnershipReadFailed = false
            outboundForceUnname = false
        }
        guard outboundFleetId != fleet else { return }
        let adapter = try ensureLocklessAdapter()
        outboundForceUnname = true
        await updateOutboundPresentation()
        do {
            try await adapter.outboundEdit { state in
                if let saved = state.outbound?.selectedFleet, saved != fleet, !deliberately {
                    throw SurfAceFleetError("fleet_mismatch", "The saved fleet is still selected")
                }
                state.outbound?.select(fleet)
            }
        } catch {
            outboundForceUnname = false
            await updateOutboundPresentation()
            throw error
        }
    }

    func saveOutboundEnrollment(_ binding: SurfAceFleetBinding, location: URL, highestRef: UInt64) async throws {
        let adapter = try ensureLocklessAdapter()
        let ownership = outboundOwnership
        try await adapter.outboundEdit { state in
            guard var outbound = state.outbound, outbound.selectedFleet == binding.fleetId else {
                throw SurfAceFleetError("fleet_mismatch", "The fleet selection changed during enrollment")
            }
            try outbound.enroll(binding, at: location, highestRef: highestRef)
            try outbound.editAnnotations { $0.bindFirstFleet(binding.fleetId) }
            if let member = outbound.current {
                try ownership.write(SurfAceOutboundOwnership(member: member, state: outbound))
            }
            state.outbound = outbound
        }
        outboundForceUnname = false
        await updateOutboundPresentation()
    }

    func outboundAnnouncement(for binding: SurfAceFleetBinding) async throws -> SurfAceFleetInventory {
        let adapter = try ensureLocklessAdapter()
        let ownership = outboundOwnership
        await updateOutboundPresentation()
        return try await adapter.outboundEdit { state in
            guard var outbound = state.outbound, outbound.current?.binding == binding else {
                throw SurfAceFleetError("fleet_mismatch", "The inventory belongs to another enrollment")
            }
            let inventory = try outbound.announcement()
            if let member = outbound.current {
                try ownership.write(SurfAceOutboundOwnership(member: member, state: outbound))
            }
            state.outbound = outbound
            return inventory
        }
    }

    func applyOutboundAssignment(_ reply: SurfAceFleetAssignmentReply, binding: SurfAceFleetBinding,
                                 session: String) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard state.outbound?.current?.binding == binding else {
                throw SurfAceFleetError("fleet_mismatch", "The assignment belongs to another enrollment")
            }
            try state.outbound?.apply(reply, session: session)
        }
        try projectLocklessAuthorityState(adapter.committedRegistrationSnapshot())
        await updateOutboundPresentation()
    }

    func recoverOutboundInventory(_ refusal: SurfAceFleetError, binding: SurfAceFleetBinding) async -> Bool {
        guard let adapter = try? ensureLocklessAdapter() else { return false }
        let progressed = try? await adapter.outboundEdit { state in
            try state.outbound?.recoverInventory(refusal: refusal, binding: binding) ?? false
        }
        guard progressed == true else { return false }
        await updateOutboundPresentation()
        return true
    }

    func holdOutboundNames() async {
        outboundForceUnname = true
        if let adapter = try? ensureLocklessAdapter() {
            try? await adapter.outboundEdit { state in
                guard var outbound = state.outbound, var member = outbound.current else { return }
                member.ownershipPending = true
                outbound.current = member
                state.outbound = outbound
            }
        }
        await updateOutboundPresentation()
    }

    func confirmOutboundInventory(_ revision: Int64, binding: SurfAceFleetBinding) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard var outbound = state.outbound, var member = outbound.current, member.binding == binding else {
                throw SurfAceFleetError("fleet_mismatch", "The confirmation belongs to another enrollment")
            }
            member.confirmedRevision = max(member.confirmedRevision ?? revision, revision)
            outbound.current = member
            try outbound.reconcileAnnotationAssignments(revision)
            state.outbound = outbound
        }
    }

    func reserveOutboundAnnotationOrigin(eventId: String, kind: String, source: SurfAceOutboundJournalOrigin,
                                         binding: SurfAceFleetBinding) async throws -> SurfAceOutboundJournalOrigin {
        let adapter = try ensureLocklessAdapter()
        return try await adapter.outboundEdit { state in
            guard var outbound = state.outbound else { throw SurfAceFleetError("offline", "Display is restoring") }
            let prepared = try outbound.prepareAnnotationOrigin(eventId: eventId, kind: kind, origin: source, binding: binding)
            state.outbound = outbound
            return prepared
        }
    }

    func recordOutboundAnnotationAcceptance(eventId: String, kind: String, noteMapping: SurfAceFleetFields? = nil, journalReceipt: SurfAceFleetFields? = nil) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            if let journalReceipt, var capture = state.outbound?.journalCaptures?[eventId] {
                capture["receipt"] = .object(journalReceipt)
                state.outbound?.journalCaptures?[eventId] = capture
            }
            if let noteMapping {
                var mappings = state.outbound?.noteMigrationReceipts ?? [:]
                mappings[eventId] = noteMapping
                state.outbound?.noteMigrationReceipts = mappings
            }
            guard let references = state.outbound?.annotationReferences else { return }
            for (entryId, reference) in references where reference.eventId == eventId {
                state.outbound?.annotationReferences?[entryId]?.delivery = kind == "source_gap" ? "gap" : "delivered"
            }
        }
        projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
    }

    func setOutboundAnnotationSession(_ session: OutboundAnnotationDelivery.Session?) {
        outboundAnnotationDelivery.setSession(session)
    }

    func reportOutboundConnection(_ state: SurfAceConnectionBarState, error: String?) {
        centralConnectionState = state
        centralConnectionError = error
        for surface in surfaces {
            surface.connectionBarState = state
            surface.centralConnectionError = error
        }
    }

    private func projectOutboundBadges(_ state: SurfAceLocklessAuthorityState) {
        guard let outbound = state.outbound else { return }
        let member = !outboundForceUnname && outbound.current?.ownershipPending == false ? outbound.current : nil
        for surface in surfaces {
            let mapping = outbound.windows[surface.surfaceId]
            let windowLabel = mapping.flatMap { member?.name(for: $0.ref)?.windowLabel } ?? ""
            if surface.windowLabel != windowLabel { surface.windowLabel = windowLabel }
            for pane in surface.panes {
                let ref = mapping?.panes[pane.paneLineageId]
                let label = ref.flatMap { member?.name(for: $0)?.paneLabel }.flatMap(Int.init(exactly:)) ?? 0
                if pane.paneLabel != label { pane.paneLabel = label }
            }
        }
    }

    private func updateOutboundPresentation() async {
        guard let state = committedOutboundState, let outbound = state.outbound else { return }
        projectOutboundBadges(state)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async { continuation.resume() }
        }
        guard committedOutboundState?.outbound?.inventoryRevision == outbound.inventoryRevision else { return }
        if let member = outbound.current {
            let windows: [SurfAceLocklessJSON] = surfaces.compactMap { surface in
                guard !surface.windowLabel.isEmpty, let window = outbound.windows[surface.surfaceId],
                      let windowName = member.name(for: window.ref) else { return nil }
                let panes: [SurfAceLocklessJSON] = surface.panes.compactMap { pane in
                    guard pane.paneLabel > 0, let ref = window.panes[pane.paneLineageId],
                          let name = member.name(for: ref) else { return nil }
                    return .object(["ref": .string(member.wireRef(ref)), "paneLabel": .integer(Int64(pane.paneLabel)),
                                    "paneId": .string(name.assignment.id), "paneGeneration": .integer(name.assignment.generation)])
                }
                return .object(["ref": .string(member.wireRef(window.ref)), "windowLabel": .string(surface.windowLabel),
                                "windowId": .string(windowName.assignment.id),
                                "windowGeneration": .integer(windowName.assignment.generation), "panes": .array(panes)])
            }
            var trace: SurfAceFleetFields = [
                "type": .string("badgeTrace"), "fleetId": .string(member.binding.fleetId),
                "installationId": .string(member.binding.installationId),
                "revision": .integer(outbound.inventoryRevision), "windows": .array(windows),
            ]
            trace["sessionId"] = member.presentationSession.map(SurfAceLocklessJSON.string)
            trace["confirmedRevision"] = member.confirmedRevision.map(SurfAceLocklessJSON.integer)
            if trace != lastOutboundBadgeTrace {
                lastOutboundBadgeTrace = trace
                runtimeFleetTrace(trace)
            }
        }
        outboundSession.publishIfNeeded()
    }

    @discardableResult
    private func orderOutboundWindowEdit(_ key: [String], reserve: Bool = true,
                                         _ edit: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let previous = outboundMutationTails[key]?.1
        let token = UUID()
        let task = Task { @MainActor in
            defer {
                if outboundMutationTails[key]?.0 == token { outboundMutationTails.removeValue(forKey: key) }
            }
            await previous?.value
            await edit()
        }
        if reserve { outboundMutationTails[key] = (token, task) }
        return task
    }

    private func runLocalWindowEdit<T: Sendable>(_ surface: String,
                                                  _ edit: @escaping @MainActor () async throws -> T) async throws -> T {
        guard committedOutboundState?.outbound != nil else { return try await edit() }
        return try await withCheckedThrowingContinuation { continuation in
            orderOutboundWindowEdit([surface]) {
                do { continuation.resume(returning: try await edit()) }
                catch { continuation.resume(throwing: error) }
            }
        }
    }

    func receiveOutboundCommand(_ message: SurfAceFleetMessage, on connection: SurfAceFleetConnection) {
        guard message.type == "invoke" || message.type == "status", let id = message.id else { return }
        let request: SurfAceOutboundRequest
        do {
            request = try SurfAceOutboundRequest(message: message)
        } catch {
            let fields = (error as? SurfAceFleetError)?.fields ?? ["message": .string(error.localizedDescription)]
            Task { try? await connection.send(SurfAceFleetMessage("error", id: id, fields: fields)) }
            return
        }
        if message.type == "status" || SurfAceOutboundCommands.readActions.contains(request.action) {
            Task { await answerOutboundRead(request, id: id, status: message.type == "status", on: connection) }
            return
        }
        #if !os(tvOS)
        if SurfAceBrowserControl.isBrowserAction(request.action) {
            guard SurfAceFeatureFlags.browserControlEnabled else {
                let error = SurfAceFleetError("unsupported_action", "This Apple target does not support " + request.action)
                Task { await answerOutbound(request, id: id, fields: Self.outboundFailure(error), on: connection) }
                return
            }
            if request.action == "browser.snapshot" {
                outboundBrowserControl.handleSnapshot(request: request, runtime: self) { [weak self] fields in
                    await self?.answerOutbound(request, id: id, fields: fields, on: connection)
                }
                return
            }
            do {
                if let saved = try outboundBrowserControl.existingLedgerResult(for: request) {
                    Task { await answerOutbound(request, id: id, fields: saved, on: connection) }
                    return
                }
            } catch {
                Task { await answerOutbound(request, id: id, fields: SurfAceBrowserController.failureFields(error), on: connection) }
                return
            }
            if let pending = outboundPending[request.key] {
                let fields: SurfAceFleetFields = pending == request.canonical ? ["state": .string("pending")]
                    : Self.outboundFailure(SurfAceFleetError("request_conflict", "This ID already names another operation"))
                Task { await answerOutbound(request, id: id, fields: fields, on: connection) }
                return
            }
            if let receipt = committedOutboundState?.outbound?.receipts[request.key] {
                let fields: SurfAceFleetFields = receipt.request == request.canonical ? receipt.result
                    : Self.outboundFailure(SurfAceFleetError("request_conflict", "This ID already names another operation"))
                Task { await answerOutbound(request, id: id, fields: fields, on: connection) }
                return
            }
            outboundPending[request.key] = request.canonical
            let window: [String]
            if let state = committedOutboundState,
               let (surface, _) = try? state.outbound?.locate(request.target, in: state.liveSurfaces) {
                window = [surface.surfaceId]
            } else {
                window = [request.target.fleetId, request.target.installationId, request.target.windowId]
            }
            let task = orderOutboundWindowEdit(window, reserve: true) { [self] in
                defer {
                    self.outboundPending.removeValue(forKey: request.key)
                    self.outboundCommands.removeValue(forKey: request.key)
                }
                guard !Task.isCancelled else { return }
                outboundBrowserControl.admitActOnWindowSeam(request: request, runtime: self) { [weak self] fields in
                    await self?.answerOutbound(request, id: id, fields: fields, on: connection)
                }
            }
            outboundCommands[request.key] = task
            return
        }
        if SurfAceFeatureFlags.browserControlEnabled {
            do {
                if let saved = try outboundBrowserControl.existingLedgerResult(for: request) {
                    Task { await answerOutbound(request, id: id, fields: saved, on: connection) }
                    return
                }
            } catch {
                Task { await answerOutbound(request, id: id, fields: Self.outboundFailure(error), on: connection) }
                return
            }
        }
        #endif
        if let pending = outboundPending[request.key] {
            let fields: SurfAceFleetFields = pending == request.canonical ? ["state": .string("pending")]
                : Self.outboundFailure(SurfAceFleetError("request_conflict", "This ID already names another operation"))
            Task { await answerOutbound(request, id: id, fields: fields, on: connection) }
            return
        }
        outboundPending[request.key] = request.canonical
        let window: [String]
        if let state = committedOutboundState,
           let (surface, _) = try? state.outbound?.locate(request.target, in: state.liveSurfaces) {
            window = [surface.surfaceId]
        } else {
            window = [request.target.fleetId, request.target.installationId, request.target.windowId]
        }
        let task = orderOutboundWindowEdit(window, reserve: request.action != "capture") { [self] in
            defer {
                self.outboundPending.removeValue(forKey: request.key)
                self.outboundCommands.removeValue(forKey: request.key)
            }
            do {
                try Task.checkCancellation()
                guard outboundCapabilities["actions"]?.fleetArray?.contains(.string(request.action)) == true else {
                    throw SurfAceFleetError("unsupported_action", "This Apple target does not support " + request.action)
                }
                if request.action == "show", let kind = request.arguments["kind"],
                   outboundCapabilities["contentKinds"]?.fleetArray?.contains(kind) != true {
                    throw SurfAceFleetError("unsupported_content_kind", "This Apple target does not support that content")
                }
                let adapter = try ensureLocklessAdapter()
                if let receipt = adapter.committedRegistrationSnapshot().outbound?.receipts[request.key] {
                    guard receipt.request == request.canonical else {
                        throw SurfAceFleetError("request_conflict", "This ID already names another operation")
                    }
                    let result = try await outboundReceipt(receipt, on: connection)
                    await answerOutbound(request, id: id, fields: result, on: connection)
                    return
                }
                // Validate the target before accepting upload traffic.
                guard let state = committedOutboundState, let outbound = state.outbound else {
                    throw SurfAceFleetError("offline", "Display is restoring")
                }
                let (targetSurface, targetPane) = try outbound.locate(request.target, in: state.liveSurfaces)
                if request.action == "capture" {
                    var captureMetadata: SurfAceFleetFields = ["entryId": request.arguments["entryId"] ?? .null]
                    if let pane = pane(surfaceId: targetSurface.surfaceId, paneId: Int(targetPane.paneId)),
                       let geometry = pane.geometrySnapshot {
                        captureMetadata["viewport"] = .object(Self.outboundViewport(pane.lastViewport,
                            scale: Double(geometry.scale), size: geometry.contentViewport.size))
                    }
                    var pending = captureMetadata
                    pending["state"] = .string("pending")
                    await answerOutbound(request, id: id, fields: pending, on: connection)
                    do {
                        try await captureOutbound(request, adapter: adapter)
                    } catch {
                        let failure = Self.outboundFailure(error, stage: "capture")
                            .merging(captureMetadata) { observed, _ in observed }
                        let receipt = SurfAceOutboundReceipt(request: request.canonical, result: failure)
                        outboundLoadedReceipts[request.key] = receipt
                        if (try? await adapter.outboundEdit({ state in
                            state.outbound?.receipts[request.key] = receipt
                        })) != nil {
                            outboundLoadedReceipts.removeValue(forKey: request.key)
                        }
                    }
                    return
                }
                let upload = try await prepareOutboundUpload(request, on: connection)
                let result: SurfAceFleetFields
                do {
                    let replacesContent = ["show", "clear", "history.move"].contains(request.action)
                    let opening = outboundDrawingStarts.contains(Self.outboundFrameKey(targetSurface.surfaceId, targetPane.paneLineageId))
                    if replacesContent && opening {
                        throw SurfAceFleetError("annotation_mode_active", "Finish annotation (Done) to navigate")
                    }
                    result = try await adapter.outboundEdit { state in
                        try SurfAceOutboundCommands.edit(request, file: upload, state: &state)
                    }
                } catch {
                    var failure: any Error = error
                    if let operationError = error as? SurfAceLocklessContentOperationError,
                       case .annotationModeActive = operationError {
                        failure = SurfAceFleetError("annotation_mode_active", "Finish annotation (Done) to navigate")
                    }
                    if let refusal = failure as? SurfAceFleetError, refusal.code == "annotation_mode_active" {
                        pane(surfaceId: targetSurface.surfaceId, paneId: Int(targetPane.paneId))?.toast = refusal.localizedDescription
                    }
                    if upload?["kind"] == .string("localFile"), let name = upload?["name"]?.fleetString {
                        try? FileManager.default.removeItem(at: surfAceLocalContentFile(name))
                    }
                    throw failure
                }
                let updated = adapter.committedRegistrationSnapshot()
                if request.action == "close", updated.liveSurfaces[targetSurface.surfaceId] == nil {
                    for key in targetSurface.sceneKeys {
                        removeSurfaceModel(sceneKey: key, persistProjection: false, broadcastRemoval: false)
                        #if !os(tvOS)
                        if let scene = UIApplication.shared.connectedScenes.first(where: { $0.session.persistentIdentifier == key }) {
                            UIApplication.shared.requestSceneSessionDestruction(scene.session, options: nil)
                        }
                        #endif
                    }
                }
                try projectLocklessAuthorityState(updated)
                if request.action == "open" {
                    #if !os(tvOS)
                    SurfAceSceneActivation.requestNewWindow(source: "fleet")
                    #endif
                }
                await answerOutbound(request, id: id, fields: result, on: connection)
            } catch {
                await answerOutbound(request, id: id, fields: Self.outboundFailure(error, stage: "save"), on: connection)
            }
        }
        outboundCommands[request.key] = task
    }

    private func answerOutboundRead(_ request: SurfAceOutboundRequest, id: String, status: Bool,
                                    on connection: SurfAceFleetConnection) async {
        do {
            guard let state = committedOutboundState else { throw SurfAceFleetError("offline", "Display is restoring") }
            var result: SurfAceFleetFields
            if status {
                if let receipt = state.outbound?.receipts[request.key] {
                    guard receipt.request.target == request.target else {
                        throw SurfAceFleetError("request_conflict", "This ID names a different target")
                    }
                    result = try await outboundReceipt(receipt, on: connection)
                    if receipt.request.action == "show" {
                        result = outboundPresentedResult(receipt, state: state)
                    }
                } else if let pending = outboundPending[request.key] {
                    guard pending.target == request.target else {
                        throw SurfAceFleetError("request_conflict", "This ID names a different target")
                    }
                    #if !os(tvOS)
                    if SurfAceBrowserControl.isBrowserAction(pending.action) {
                        result = ["state": .string("pending")]
                    } else {
                        result = ["state": .string("pending"), "entryId": pending.arguments["entryId"] ?? .null]
                    }
                    #else
                    result = ["state": .string("pending"), "entryId": pending.arguments["entryId"] ?? .null]
                    #endif
                } else if let receipt = outboundLoadedReceipts[request.key] {
                    guard receipt.request.target == request.target else {
                        throw SurfAceFleetError("request_conflict", "This ID names a different target")
                    }
                    result = receipt.result
                } else {
                    #if !os(tvOS)
                    if SurfAceFeatureFlags.browserControlEnabled,
                       let browserResult = try outboundBrowserControl.statusResult(for: request) {
                        result = browserResult
                    } else if SurfAceFeatureFlags.browserControlEnabled {
                        result = [
                            "state": .string("not_committed"),
                            "details": .object(["browserEpoch": .string(outboundBrowserControl.browserEpoch)])
                        ]
                    } else {
                        result = ["state": .string("not_committed")]
                    }
                    #else
                    result = ["state": .string("not_committed")]
                    #endif
                }
            } else {
                result = try SurfAceOutboundCommands.read(request, state: state)
                if request.action == "read", let outbound = state.outbound {
                    let (surface, material) = try outbound.locate(request.target, in: state.liveSurfaces)
                    result["annotation"] = .object(outboundAnnotationStatus(outbound, entryId: material.history.visible.historyEntryId))
                    if let pane = pane(surfaceId: surface.surfaceId, paneId: Int(material.paneId)),
                       pane.currentEntry.contentId == material.history.visible.contentId {
                        result["selection"] = pane.lastSelection?.text.map(SurfAceLocklessJSON.string) ?? .null
                        if let geometry = pane.geometrySnapshot {
                            result["viewport"] = .object(Self.outboundViewport(pane.lastViewport, scale: Double(geometry.scale),
                                                                               size: geometry.contentViewport.size))
                        }
                    }
                }
            }
            await answerOutbound(request, id: id, fields: result, on: connection)
        } catch {
            await answerOutbound(request, id: id, fields: Self.outboundFailure(error), on: connection)
        }
    }

    private func outboundReceipt(_ receipt: SurfAceOutboundReceipt, on connection: SurfAceFleetConnection)
        async throws -> SurfAceFleetFields {
        var result = receipt.result
        if let captureFile = receipt.captureFile {
            let blob = try await connection.offerFile(outboundStorage.appendingPathComponent(captureFile),
                                                      mediaType: "image/png")
            result["png"] = try SurfAceLocklessJSON.fleetEncode(blob)
        }
        return result
    }

    private func outboundPresentedResult(_ receipt: SurfAceOutboundReceipt,
                                         state: SurfAceLocklessAuthorityState) -> SurfAceFleetFields {
        var result = receipt.result
        guard let outbound = state.outbound,
              let (surface, material) = try? outbound.locate(receipt.request.target, in: state.liveSurfaces),
              result["entryId"] == .string(material.history.visible.historyEntryId) else {
            result["state"] = .string("superseded")
            return result
        }
        if let pane = pane(surfaceId: surface.surfaceId, paneId: Int(material.paneId)) {
            let presentationKey = Self.outboundFrameKey(surface.surfaceId, material.paneLineageId)
            if let captured = outboundObservedFrames[presentationKey],
               captured.entryId == material.history.visible.historyEntryId {
                let pixelsAreCurrent = outboundPaneIsVisible(pane) && captured.geometry == pane.geometrySnapshot?.geometryRevision
                let phase = captured.phase == "displayed" && !pixelsAreCurrent ? "loaded" : captured.phase
                result["state"] = .string(phase)
                result["presentationRevision"] = .integer(captured.revision)
                if let message = captured.message {
                    result["code"] = .string("render_failed")
                    result["message"] = .string(message)
                    result["stage"] = .string("load")
                }
            } else if pane.bridge != nil {
                result["state"] = .string("loading")
            }
        }
        return result
    }

    private func answerOutbound(_ request: SurfAceOutboundRequest, id: String, fields: SurfAceFleetFields,
                                on connection: SurfAceFleetConnection) async {
        var result = fields
        result["controllerId"] = .string(request.controllerId)
        result["requestId"] = .string(request.requestId)
        try? await connection.send(SurfAceFleetMessage("result", id: id, fields: result))
    }

    nonisolated private static func outboundFailure(_ error: any Error, stage: String? = nil) -> SurfAceFleetFields {
        var fields = (error as? SurfAceFleetError)?.fields ?? [
            "code": .string(stage == "capture" ? "capture_failed" : "save_failed"),
            "message": .string(error.localizedDescription),
        ]
        if fields["stage"] == nil, let stage { fields["stage"] = .string(stage) }
        fields["state"] = .string("failed")
        return fields
    }

    private func prepareOutboundUpload(_ request: SurfAceOutboundRequest, on connection: SurfAceFleetConnection)
        async throws -> SurfAceFleetFields? {
        guard request.action == "show", let descriptor = request.arguments["file"] else { return nil }
        let blob = try descriptor.fleetDecode(SurfAceFleetBlob.self)
        let file = try await connection.receiveFile(blob, into: outboundStorage)
        let kind = request.arguments["kind"]?.fleetString
        return try await Task.detached {
            defer { try? FileManager.default.removeItem(at: file) }
            if kind == "canvas" {
                var fields = try JSONDecoder().decode(SurfAceFleetFields.self, from: Data(contentsOf: file))
                fields["kind"] = .string("canvas")
                return fields
            }
            guard let kind, ["pdf", "image", "video", "html", "markdown"].contains(kind) else {
                throw SurfAceFleetError("unsupported_content_kind", "This Apple target does not support that file viewer")
            }
            let fileExtension = UTType(mimeType: blob.mediaType)?.preferredFilenameExtension ?? kind
            let name = UUID().uuidString + "." + fileExtension
            let destination = surfAceLocalContentFile(name)
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try FileManager.default.moveItem(at: file, to: destination)
            return ["kind": .string("localFile"), "type": .string(kind),
                    "name": .string(name), "mediaType": .string(blob.mediaType),
                    "title": blob.name.map(SurfAceLocklessJSON.string) ?? .null]
        }.value
    }

    private func captureOutbound(_ request: SurfAceOutboundRequest, adapter: SurfAceLocklessRuntimeAdapter) async throws {
        let state = adapter.committedRegistrationSnapshot()
        guard let outbound = state.outbound else { throw SurfAceFleetError("offline", "Display is restoring") }
        let (surface, material) = try outbound.locate(request.target, in: state.liveSurfaces)
        var result = SurfAceOutboundCommands.contentResult(material)
        guard result["entryId"] == request.arguments["entryId"] else {
            throw SurfAceFleetError("stale_content", "The requested entry is no longer displayed", details: result)
        }
        guard let pane = pane(surfaceId: surface.surfaceId, paneId: Int(material.paneId)),
              outboundPaneIsVisible(pane), let geometry = pane.geometrySnapshot, let bridge = pane.bridge,
              pane.currentEntry.contentId == material.history.visible.contentId else {
            throw SurfAceFleetError("capture_unavailable", "The requested pane has no visible presentation")
        }
        let projection = outboundObservedFrames[Self.outboundFrameKey(surface.surfaceId, material.paneLineageId)]
        if projection?.entryId == material.history.visible.historyEntryId, projection?.phase == "failed" {
            throw SurfAceFleetError("render_failed", projection?.message ?? "The pane could not render its entry",
                                    details: result, stage: "load")
        }
        #if !os(tvOS)
        let preCaptureDocumentId = SurfAceFeatureFlags.browserControlEnabled
            ? pane.retainedHostView?.currentBrowserDocumentId
            : nil
        #endif
        let snapshot: SurfAceSurfaceSnapshot?
        if request.arguments["includeDrawings"] == .bool(true) {
            snapshot = await bridge.fetchSnapshot()
        } else {
            snapshot = await bridge.fetchAnnotationBackgroundSnapshot()
        }
        guard pane.currentEntry.contentId == material.history.visible.contentId,
              outboundPaneIsVisible(pane), pane.geometrySnapshot == geometry,
              let snapshot, let base64 = snapshot.imageBase64,
              let bytes = Data(base64Encoded: base64), let image = UIImage(data: bytes)?.cgImage else {
            throw SurfAceFleetError("capture_unavailable", "The requested pane changed or could not be captured")
        }
        let fileName = "capture-" + UUID().uuidString + ".png"
        let file = outboundStorage.appendingPathComponent(fileName)
        result["width"] = .integer(Int64(image.width))
        result["height"] = .integer(Int64(image.height))
        let scale = Double(geometry.scale)
        let size = CGSize(width: Double(image.width) / scale, height: Double(image.height) / scale)
        let viewportFields = Self.outboundViewport(snapshot.viewport, scale: scale, size: size)
        result["viewport"] = .object(viewportFields)
        #if !os(tvOS)
        if SurfAceFeatureFlags.browserControlEnabled,
           let hostView = pane.retainedHostView,
           SurfAceBrowserControl.entryKind(for: material).isWebView {
            if let preCaptureDocumentId, hostView.currentBrowserDocumentId != preCaptureDocumentId {
                throw SurfAceFleetError("capture_unavailable", "The requested pane changed while being captured")
            }
            if let browserField = await outboundBrowserControl.captureBrowserField(
                material: material,
                pane: pane,
                hostView: hostView,
                viewport: viewportFields
            ) {
                guard pane.currentEntry.contentId == material.history.visible.contentId,
                      outboundPaneIsVisible(pane), pane.geometrySnapshot == geometry,
                      preCaptureDocumentId == nil || hostView.currentBrowserDocumentId == preCaptureDocumentId else {
                    throw SurfAceFleetError("capture_unavailable", "The requested pane changed while being captured")
                }
                result["browser"] = .object(browserField)
            }
        }
        #endif
        result["state"] = .string("displayed")
        outboundPresentationRevision += 1
        result["presentationRevision"] = .integer(outboundPresentationRevision)
        let revision = outboundPresentationRevision
        let entryId = material.history.visible.historyEntryId
        let receipt = SurfAceOutboundReceipt(request: request.canonical, result: result, captureFile: fileName)
        try await Task.detached { try bytes.write(to: file, options: .atomic) }.value
        do {
            try await adapter.outboundEdit { state in state.outbound?.receipts[request.key] = receipt }
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
        outboundObservedFrames[Self.outboundFrameKey(surface.surfaceId, material.paneLineageId)] =
            (entryId, "displayed", revision, geometry.geometryRevision, nil)
    }

    func setPanePresentationCoverage(surfaceId: String, paneId: Int, covered: Bool) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId), pane.coveredForPresentation != covered else { return }
        pane.coveredForPresentation = covered
        guard !covered else { return }
        Task { @MainActor in
            await Task.yield()
            let key = Self.outboundFrameKey(surfaceId, pane.paneLineageId)
            let observed = outboundObservedFrames[key]
            guard outboundPaneIsVisible(pane), let contentId = pane.currentEntry.contentId,
                  let material = committedOutboundState?.liveSurfaces[surfaceId]?.panes[String(paneId)],
                  material.history.visible.contentId == contentId,
                  observed?.entryId == material.history.visible.historyEntryId,
                  observed?.phase == "loaded" || observed?.phase == "displayed",
                  let geometry = pane.geometrySnapshot,
                  let frame = await pane.bridge?.fetchAnnotationBackgroundSnapshot(), frame.imageBase64 != nil,
                  pane.currentEntry.contentId == contentId, pane.geometrySnapshot == geometry,
                  outboundObservedFrames[key]?.revision == observed?.revision,
                  outboundPaneIsVisible(pane) else { return }
            noteOutboundPresentation(surfaceId: surfaceId, paneId: paneId, contentId: contentId, phase: "displayed", message: nil)
        }
    }

    func noteOutboundPresentation(surfaceId: String, paneId: Int, contentId: String,
                                  phase: String, message: String?) {
        guard let material = committedOutboundState?.liveSurfaces[surfaceId]?.panes[String(paneId)],
              material.history.visible.contentId == contentId,
              let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        guard phase != "displayed" || outboundPaneIsVisible(pane) else { return }
        outboundPresentationRevision += 1
        outboundObservedFrames[Self.outboundFrameKey(surfaceId, material.paneLineageId)] =
            (material.history.visible.historyEntryId, phase, outboundPresentationRevision, pane.geometrySnapshot?.geometryRevision, message)
    }

    private func outboundPaneIsVisible(_ pane: SurfAcePaneModel) -> Bool {
        !pane.coveredForPresentation
            && pane.retainedHostView?.window?.windowScene?.activationState == .foregroundActive
    }

    nonisolated private static func outboundFrameKey(_ surface: String, _ lineage: String) -> String {
        surface + ":" + lineage
    }

    nonisolated private static func outboundViewport(_ viewport: SurfAceViewport, scale: Double,
                                                     size: CGSize?) -> SurfAceFleetFields {
        let rect = viewport.visibleRect
        return ["x": .double(0), "y": .double(0), "width": .double(size.map { Double($0.width) } ?? rect.width),
                "height": .double(size.map { Double($0.height) } ?? rect.height), "scale": .double(scale),
                "scrollOffset": .object(["x": .double(viewport.scrollOffset.x), "y": .double(viewport.scrollOffset.y)])]
    }
}

extension SurfAceRuntime {
    private func freezeOutboundDrawing(_ pane: SurfAcePaneModel, entry: SurfAceLocklessHistoryEntry,
                                       windowRef: String, paneRef: String, fleet: String?, openedAt: Int64)
        async throws -> SurfAceOutboundDrawingDraft {
        guard outboundPaneIsVisible(pane), let geometry = pane.geometrySnapshot,
              let bridge = pane.bridge, pane.currentEntry.contentId == entry.contentId else {
            throw SurfAceFleetError("capture_unavailable", "The drawing source is unavailable")
        }
        let sourceURL = pane.currentEntry.url
        let presentationRevision = Int(max(1, outboundPresentationRevision))
        let snapshot = await bridge.fetchAnnotationBackgroundSnapshot()
        guard outboundPaneIsVisible(pane), pane.currentEntry.contentId == entry.contentId,
              pane.currentEntry.revision == Int(entry.revision), pane.geometrySnapshot == geometry,
              let snapshot, let encoded = snapshot.imageBase64, let image = Data(base64Encoded: encoded),
              !image.isEmpty else {
            throw SurfAceFleetError("capture_unavailable", "The drawing source changed while its frame was being captured")
        }
        var context: SurfAceFleetFields = ["contentId": entry.contentId.map(SurfAceLocklessJSON.string) ?? .null,
            "contentRevision": .integer(entry.revision), "provenance": try .fleetEncode(entry.provenance)]
        if let selection = snapshot.selection { context["selection"] = try .fleetEncode(selection) }
        if let page = pane.lastPage { context["page"] = .object(["page": .integer(Int64(page.page)), "totalPages": .integer(Int64(page.totalPages))]) }
        return SurfAceOutboundDrawingDraft(
            notesContext: context, conversationRef: entry.provenance.conversationRef,
            entryId: entry.historyEntryId, frameId: UUID().uuidString.lowercased(),
            windowRef: windowRef, paneRef: paneRef, fleetId: fleet, url: sourceURL,
            presentationRevision: presentationRevision, openedAt: openedAt, updatedAt: timestampNow(),
            viewport: Self.outboundViewport(snapshot.viewport, scale: Double(geometry.scale), size: geometry.contentViewport.size),
            image: image
        )
    }

    private func commitOutboundStrokes(_ adapter: SurfAceLocklessRuntimeAdapter, surfaceId: String,
                                       pane: SurfAcePaneModel, strokes: [SurfAceStroke], drawingData: Data) async throws {
        let paneId = String(pane.paneId)
        let lineage = pane.paneLineageId
        guard let entry = adapter.committedRegistrationSnapshot().liveSurfaces[surfaceId]?.panes[paneId]?.history.visible else { return }
        let encodedStrokes = try SurfAceLocklessJSON.fleetEncode(Dictionary(uniqueKeysWithValues: strokes.map { ($0.strokeId, $0) }))
        let ordered = strokes.map(Self.annotationFrameStroke)
        let currentSize = pane.geometrySnapshot?.contentViewport.size
        let frame = try await adapter.outboundEdit { state in
            guard var outbound = state.outbound, var surface = state.liveSurfaces[surfaceId],
                  var pane = surface.panes[paneId], pane.paneLineageId == lineage,
                  pane.history.visible.historyEntryId == entry.historyEntryId else {
                throw SurfAceFleetError("superseded", "The drawing source has changed")
            }
            guard let paneRef = outbound.windows[surfaceId]?.panes[lineage],
                  var draft = outbound.drawingDrafts?[paneRef], draft.entryId == entry.historyEntryId else {
                throw SurfAceFleetError("capture_unavailable", "Open the drawing tool when the current pane is visible")
            }
            var annotations = pane.history.visible.annotations.fleetObject ?? [:]
            var savedStrokes = annotations["strokesById"]?.fleetObject ?? [:]
            savedStrokes.merge(encodedStrokes.fleetObject ?? [:]) { _, updated in updated }
            annotations["strokesById"] = .object(savedStrokes)
            annotations["drawingData"] = .string(drawingData.base64EncodedString())
            pane.history.visible.annotations = .object(annotations)
            pane.annotationMode = true
            surface.panes[paneId] = pane
            surface.surfaceRevision += 1
            state.liveSurfaces[surfaceId] = surface
            for var stroke in ordered {
                if let size = currentSize, size.width > 0, size.height > 0,
                   let width = draft.viewport["width"]?.fleetNumber,
                   let height = draft.viewport["height"]?.fleetNumber {
                    let sx = width / Double(size.width), sy = height / Double(size.height)
                    stroke.points = stroke.points.map { point in
                        var point = point; point.x *= sx; point.y *= sy; return point
                    }
                    stroke.bbox.x *= sx; stroke.bbox.y *= sy
                    stroke.bbox.width *= sx; stroke.bbox.height *= sy
                }
                if let index = draft.strokes.firstIndex(where: { $0.strokeId == stroke.strokeId }) {
                    draft.strokes[index] = stroke
                } else {
                    draft.strokes.append(stroke)
                }
            }
            draft.updatedAt = max(draft.updatedAt, ordered.map(\.endedAt).max() ?? draft.updatedAt)
            var drafts = outbound.drawingDrafts ?? [:]
            drafts[paneRef] = draft
            outbound.drawingDrafts = drafts
            state.outbound = outbound
            return draft
        }
        try projectLocklessAuthorityState(adapter.committedRegistrationSnapshot())
        runtimeFleetTrace(["type": .string("annotationStrokeSaved"), "entryId": .string(frame.entryId),
                           "frameId": .string(frame.frameId), "strokeCount": .integer(Int64(strokes.count))])
        for stroke in strokes {
            if let index = pane.pendingFlushStrokes.firstIndex(where: { $0.strokeId == stroke.strokeId }) {
                pane.pendingFlushStrokes[index] = stroke
            } else {
                pane.pendingFlushStrokes.append(stroke)
            }
        }
        let now = timestampNow()
        pane.firstPendingStrokeAt = pane.firstPendingStrokeAt ?? now
        pane.lastPendingStrokeAt = now
        scheduleDrawingFlush(surfaceId: surfaceId, paneId: pane.paneId)
    }

    private func flushOutboundDrawing(surfaceId: String, paneId: Int, pane: SurfAcePaneModel) {
        guard let adapter = locklessAdapter else { return }
        let key = "\(surfaceId):\(paneId)"
        let lineage = pane.paneLineageId
        let pending = pane.pendingFlushStrokes
        let strokes = pending.map(Self.annotationFrameStroke)
        let timestamp = Self.annotationSourceTimestamp()
        pane.isDrawingFlushSending = true
        annotationFlushTasks[key] = Task { @MainActor in
            defer {
                pane.isDrawingFlushSending = false
                annotationFlushTasks.removeValue(forKey: key)
            }
            do {
                try await adapter.outboundEdit { state in
                    guard var outbound = state.outbound,
                          let ref = outbound.windows[surfaceId]?.panes[lineage],
                          let draft = outbound.drawingDrafts?[ref] else { return }
                    let origin = draft.source(in: outbound)
                    try outbound.editAnnotations { _ = try $0.stageLiveDelta(draft.delta(for: strokes, at: timestamp), source: origin) }
                    state.outbound = outbound
                }
                let sent = Dictionary(uniqueKeysWithValues: pending.map { ($0.strokeId, $0) })
                pane.pendingFlushStrokes.removeAll { sent[$0.strokeId] == $0 }
                if pane.pendingFlushStrokes.isEmpty {
                    pane.firstPendingStrokeAt = nil
                    pane.lastPendingStrokeAt = nil
                } else {
                    scheduleDrawingFlush(surfaceId: surfaceId, paneId: paneId)
                }
                outboundAnnotationDelivery.wake()
            } catch {
                reportOutboundConnection(.connected, error: error.localizedDescription)
            }
        }
    }

    private func commitOutboundAnnotationMode(_ adapter: SurfAceLocklessRuntimeAdapter, surfaceId: String,
                                              paneId: Int, enabled: Bool, finger: Bool, pane: SurfAcePaneModel,
                                              done: SurfAcePaneModel.AnnotationDoneContext?, send: Bool = false) async {
        let lineage = pane.paneLineageId
        let entryId = pane.currentEntry.contentId
        let revision = pane.currentEntry.revision
        let drawingKey = Self.outboundFrameKey(surfaceId, lineage)
        if enabled { outboundDrawingStarts.insert(drawingKey) }
        defer { if enabled { outboundDrawingStarts.remove(drawingKey) } }
        do {
            if !enabled, let bridge = pane.bridge {
                let savedIds = Set(pane.currentEntry.strokesById.keys)
                let newStrokes = bridge.captureStrokes().filter { !savedIds.contains($0.strokeId) }
                runtimeFleetTrace(["type": .string("annotationDoneCapture"), "savedStrokes": .integer(Int64(savedIds.count)),
                                   "newStrokes": .integer(Int64(newStrokes.count))])
                if !newStrokes.isEmpty {
                    try await commitOutboundStrokes(adapter, surfaceId: surfaceId, pane: pane,
                                                    strokes: newStrokes, drawingData: bridge.captureDrawingData())
                }
            }
            let snapshot = adapter.committedRegistrationSnapshot()
            let begun: SurfAceOutboundDrawingDraft?
            if enabled, !pane.annotationMode {
                guard let outbound = snapshot.outbound, let window = outbound.windows[surfaceId],
                      let paneRef = window.panes[lineage],
                      let material = snapshot.liveSurfaces[surfaceId]?.panes[String(paneId)] else {
                    throw SurfAceFleetError("capture_unavailable", "The drawing source is unavailable")
                }
                if outbound.drawingDrafts?[paneRef]?.entryId == material.history.visible.historyEntryId {
                    begun = nil
                } else {
                    begun = try await freezeOutboundDrawing(pane, entry: material.history.visible, windowRef: window.ref,
                                                          paneRef: paneRef, fleet: outbound.selectedFleet, openedAt: timestampNow())
                }
            } else {
                begun = nil
            }
            try await annotationModeMutationPreparation?(enabled)
            try await adapter.outboundEdit { state in
                guard var outbound = state.outbound, var surface = state.liveSurfaces[surfaceId],
                      var pane = surface.panes[String(paneId)], pane.paneLineageId == lineage,
                      pane.history.visible.contentId == entryId, pane.history.visible.revision == Int64(revision) else {
                    throw SurfAceFleetError("superseded", "The drawing source has changed")
                }
                if var begun {
                    guard let window = outbound.windows[surfaceId], let ref = window.panes[lineage] else {
                        throw SurfAceFleetError("superseded", "The drawing pane has changed")
                    }
                    pane.history.visible.annotations = .object(["drawingData": .string(""), "strokesById": .object([:])])
                    begun.windowRef = window.ref
                    begun.paneRef = ref
                    if begun.fleetId == nil { begun.fleetId = outbound.selectedFleet }
                    outbound.retainDrawingSource(begun)
                    if outbound.drawingDrafts?[ref]?.entryId != begun.entryId {
                        var drafts = outbound.drawingDrafts ?? [:]
                        drafts[ref] = begun
                        outbound.drawingDrafts = drafts
                    }
                }
                if !enabled, let paneRef = outbound.windows[surfaceId]?.panes[lineage],
                   let draft = outbound.drawingDrafts?.removeValue(forKey: paneRef),
                   draft.entryId == pane.history.visible.historyEntryId, !draft.strokes.isEmpty {
                    let origin = draft.source(in: outbound)
                    var eventId = ""
                    let completed = try draft.completed()
                    try outbound.editAnnotations { eventId = try $0.stageDone(completed, source: origin) }
                    try outbound.archivePendingNotes()
                    var noteOrigin: SurfAceFleetFields = ["sourceEventId": .string(eventId)]
                    if let migration = outbound.annotationOutbox.notesMigrationFrames().first(where: { $0.2["sourceEventId"] == eventId }) {
                        noteOrigin.merge(migration.2.mapValues(SurfAceLocklessJSON.string)) { _, current in current }
                    }
                    if let installationId = origin.fleetId.flatMap({ outbound.memberships[$0]?.binding.installationId }) {
                        noteOrigin["installationId"] = .string(installationId)
                    }
                    try outbound.saveNote(completed, source: origin, origin: noteOrigin, send: send)
                    var references = outbound.annotationReferences ?? [:]
                    references[draft.entryId] = SurfAceOutboundAnnotationReference(eventId: eventId, frameId: draft.frameId)
                    outbound.annotationReferences = references
                }
                if !enabled, send, let reference = outbound.annotationReferences?[pane.history.visible.historyEntryId],
                   let index = outbound.localNotes?.lastIndex(where: { $0.sourceKey.hasSuffix("/" + reference.frameId) }) {
                    let requestId = outbound.localNotes?[index].requestId ?? UUID().uuidString.lowercased()
                    outbound.localNotes?[index].requestId = requestId
                }
                pane.annotationMode = enabled
                surface.panes[String(paneId)] = pane
                surface.surfaceRevision += 1
                state.liveSurfaces[surfaceId] = surface
                state.outbound = outbound
            }
            try projectLocklessAuthorityState(adapter.committedRegistrationSnapshot())
            activateKeyboardPane(surfaceId: surfaceId, paneId: paneId)
            pane.fingerDrawEnabled = enabled && finger
            restorePaneDrawing(surfaceId: surfaceId, pane: pane)
            pane.bridge?.setInteraction(annotationMode: enabled, fingerDrawEnabled: pane.fingerDrawEnabled)
            if let done {
                pane.pendingFlushTask?.cancel()
                pane.pendingFlushStrokes.removeAll()
                pane.firstPendingStrokeAt = nil
                pane.lastPendingStrokeAt = nil
                pane.finishAnnotationDone(generation: done.generation, failed: false, localSaveProven: true)
                let snapshot = adapter.committedRegistrationSnapshot()
                projectOutboundAnnotationFeedback(snapshot)
                if let historyEntryId = snapshot.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible.historyEntryId,
                   let annotation = snapshot.outbound?.annotationReferences?[historyEntryId] {
                    runtimeFleetTrace(["type": .string("annotationDoneSaved"), "entryId": .string(historyEntryId),
                                       "frameId": .string(annotation.frameId), "sourceEventId": .string(annotation.eventId)])
                }
            }
            outboundAnnotationDelivery.wake()
            retryNotesSync()
        } catch {
            if let done { pane.finishAnnotationDone(generation: done.generation, failed: true, localSaveProven: false) }
            runtimeFleetTrace(["type": .string("annotationSaveError"), "message": .string(error.localizedDescription)])
            pane.toast = error.localizedDescription
        }
    }

    private func outboundAnnotationStatus(_ outbound: SurfAceOutboundState, entryId: String) -> SurfAceFleetFields {
        guard let ref = outbound.annotationReferences?[entryId] else {
            return ["saved": .bool(false), "delivery": .string("none")]
        }
        let delivery: String
        switch outbound.annotationOutbox.deliveryState(for: ref.eventId) {
        case .saved: delivery = ref.delivery ?? "pending"
        case .unavailable: delivery = "gap"
        case .delivered: delivery = "delivered"
        case nil: delivery = ref.delivery ?? "pending"
        }
        return ["saved": .bool(true), "delivery": .string(delivery)]
    }

    private func projectOutboundAnnotationFeedback(_ state: SurfAceLocklessAuthorityState) {
        notesUIRevision += 1
        guard let outbound = state.outbound else { return }
        for surface in surfaces {
            for pane in surface.panes {
                guard let entry = state.liveSurfaces[surface.surfaceId]?.panes[String(pane.paneId)]?.history.visible,
                      entry.contentId == pane.currentEntry.contentId else { continue }
                pane.noteReplies = []
                let status = outboundAnnotationStatus(outbound, entryId: entry.historyEntryId)
                if let reference = outbound.annotationReferences?[entry.historyEntryId],
                   let note = outbound.localNotes?.last(where: { $0.sourceKey.hasSuffix("/" + reference.frameId) }) {
                    pane.annotationDeliveryStatus = note.status + (notesSession == nil &&
                        (note.saveReceipt == nil || (note.requestId != nil && note.sendReceipt == nil)) ? " · Notes sync unavailable" : "")
                    pane.noteReplies = note.replies
                    continue
                }
                if let reference = outbound.annotationReferences?[entry.historyEntryId],
                   let failure = outbound.noteMigrationFailures?[reference.eventId] {
                    pane.annotationDeliveryStatus = "Saved on device · \(failure) · Retry"
                    continue
                }
                switch status["delivery"]?.fleetString {
                case "pending":
                    let reference = outbound.annotationReferences?[entry.historyEntryId]
                    let deferred = reference.map { outbound.annotationOutbox.deliveryIsDeferred(for: $0.eventId) } ?? false
                    pane.annotationDeliveryStatus = deferred ? "Saved on device · delivery deferred" : "Saved on device · pending delivery"
                case "delivered": pane.annotationDeliveryStatus = "Delivered to fleet"
                case "gap": pane.annotationDeliveryStatus = "Saved on device · delivery gap"
                default: pane.annotationDeliveryStatus = nil
                }
            }
        }
    }
}

extension SurfAceRuntime {
    func refreshNotesLibrary() async {
        do {
            let adapter = try ensureLocklessAdapter()
            try await adapter.outboundEdit { state in
                guard var outbound = state.outbound else { throw CancellationError() }
                try outbound.materializePendingNotes()
                var records = outbound.localNotes ?? []
                for (entry, reference) in outbound.annotationReferences ?? [:] {
                    let retained = records.contains { note in
                        note.sourceKey.hasSuffix("/" + reference.frameId) ||
                        note.legacyReference?["sourceEventId"]?.fleetString == reference.eventId ||
                        note.revision["views"]?.fleetArray?.contains(where: {
                            $0.fleetObject?["origin"]?.fleetObject?["frameId"]?.fleetString == reference.frameId
                        }) == true
                    }
                    if !retained {
                        let id = UUID().uuidString.lowercased()
                        records.append(.init(localId: UUID().uuidString.lowercased(),
                            legacyReference: ["sourceEventId": .string(reference.eventId), "frameId": .string(reference.frameId), "entryId": .string(entry)],
                            sourceKey: "saved/" + reference.frameId, fleetId: outbound.selectedFleet,
                            revision: ["noteId": .string(id), "revisionId": .string(id), "views": .array([])], assets: [:],
                            failure: "Original saved drawing retained; reconnect to recover its store view"))
                    }
                }
                outbound.localNotes = records
                state.outbound = outbound
            }
            notesUIRevision += 1
        } catch { composerFailures["library"] = error.localizedDescription }
        retryNotesSync()
        guard let readNotesLibrary else { return }
        do {
            let notes = try await readNotesLibrary()
            let fleet = outboundFleetId
            let adapter = try ensureLocklessAdapter()
            try await adapter.outboundEdit { state in
                guard var outbound = state.outbound, outbound.selectedFleet == fleet else { throw CancellationError() }
                var records = outbound.localNotes ?? []
                for note in notes where note.fleetId == fleet {
                    let indices = records.indices.filter { records[$0].revisionId == note.revisionId }
                    if !indices.isEmpty {
                        // Never rewrite an old save/retry or a captured source payload.
                        for index in indices {
                            records[index].history = note.history
                            records[index].assets.merge(note.assets) { old, _ in old }
                        }
                    } else { records.append(note) }
                }
                outbound.localNotes = records
                state.outbound = outbound
            }
            composerFailures["library"] = nil
            projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
        } catch { composerFailures["library"] = error.localizedDescription }
    }

    func composerDraft(_ id: String) -> SurfAceComposerDraft? {
        _ = notesUIRevision
        return composerEdits[id] ?? committedOutboundState?.outbound?.composerDrafts?[id]
    }

    var parkedNotes: [SurfAceComposerDraft] {
        _ = notesUIRevision
        var drafts = committedOutboundState?.outbound?.composerDrafts ?? [:]
        drafts.merge(composerEdits) { _, new in new }
        return drafts.values.sorted { $0.capture.updatedAt > $1.capture.updatedAt }
    }

    var recentNotes: [SurfAceLocalNote] {
        _ = notesUIRevision
        let fleet = outboundFleetId
        var seen = Set<String>()
        return (committedOutboundState?.outbound?.localNotes ?? []).filter { $0.fleetId == nil || $0.fleetId == fleet }.sorted {
            ($0.revision["savedAt"]?.fleetInteger ?? 0) > ($1.revision["savedAt"]?.fleetInteger ?? 0)
        }.filter { seen.insert($0.revisionId).inserted }
    }

    func paneHasNotes(surfaceId: String, paneId: Int) -> Bool {
        _ = notesUIRevision
        guard let entryId = committedOutboundState?.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible.historyEntryId else { return false }
        return committedOutboundState?.outbound?.annotationReferences?[entryId] != nil ||
            recentNotes.contains { note in note.revision["views"]?.fleetArray?.contains(where: {
                $0.fleetObject?["origin"]?.fleetObject?["entryId"]?.fleetString == entryId
            }) == true }
    }

    func savedNoteOnPane(surfaceId: String, paneId: Int) -> SurfAceLocalNote? {
        guard let outbound = committedOutboundState?.outbound,
              let entryId = committedOutboundState?.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible.historyEntryId else { return nil }
        let reference = outbound.annotationReferences?[entryId]
        return recentNotes.first { note in
            note.revision["views"]?.fleetArray?.contains(where: {
                $0.fleetObject?["origin"]?.fleetObject?["entryId"]?.fleetString == entryId
            }) == true || (reference != nil && note.legacyReference?["sourceEventId"]?.fleetString == reference?.eventId)
        }
    }

    func composerHasNewPaneView(_ draft: SurfAceComposerDraft, surfaceId: String, paneId: Int) -> Bool {
        guard !draft.blank, let entry = committedOutboundState?.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible else { return false }
        return entry.historyEntryId != draft.capture.entryId ||
            draft.capture.notesContext?["contentRevision"]?.fleetInteger != entry.revision
    }

    func beginNoteComposer(surfaceId: String, paneId: Int, blank: Bool) async throws -> String {
        let adapter = try ensureLocklessAdapter()
        if let pane = pane(surfaceId: surfaceId, paneId: paneId), pane.annotationMode {
            // Finish the transitional drawing quietly before entering the independent composer.
            setAnnotationMode(surfaceId: surfaceId, paneId: paneId, enabled: false,
                              fingerDrawEnabled: false, source: "notes-composer")
            await annotationModeTasks["\(surfaceId):\(paneId)"]?.value
            guard !pane.annotationMode else {
                throw SurfAceFleetError("drawing_save_pending", "The earlier drawing is retained. Retry Done before opening a new note.")
            }
        }
        let snapshot = adapter.committedRegistrationSnapshot()
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId), let outbound = snapshot.outbound,
              let window = outbound.windows[surfaceId], let ref = window.panes[pane.paneLineageId],
              let entry = snapshot.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible else {
            throw SurfAceFleetError("capture_unavailable", "The original view is unavailable. Blank sheets remain available in a pane.")
        }
        let capture: SurfAceOutboundDrawingDraft
        if blank {
            let format = UIGraphicsImageRendererFormat(); format.scale = 1; format.opaque = true
            let image = UIGraphicsImageRenderer(size: CGSize(width: 800, height: 600), format: format).pngData { output in
                UIColor.white.setFill(); output.fill(CGRect(x: 0, y: 0, width: 800, height: 600))
            }
            capture = .init(entryId: "blank:" + UUID().uuidString.lowercased(), frameId: UUID().uuidString.lowercased(),
                windowRef: window.ref, paneRef: ref, fleetId: outbound.selectedFleet, url: nil,
                presentationRevision: 1, openedAt: timestampNow(), updatedAt: timestampNow(),
                viewport: ["x": .integer(0), "y": .integer(0), "width": .integer(800), "height": .integer(600),
                    "scale": .integer(1), "scrollOffset": .object(["x": .integer(0), "y": .integer(0)])], image: image)
        } else {
            capture = try await freezeOutboundDrawing(pane, entry: entry, windowRef: window.ref,
                paneRef: ref, fleet: outbound.selectedFleet, openedAt: timestampNow())
        }
        let source = capture.source(in: outbound)
        var origin: SurfAceFleetFields = ["windowRef": .string(source.windowRef), "paneRef": .string(source.paneRef ?? ref),
            "entryId": .string(capture.entryId), "frameId": .string(capture.frameId)]
        if let value = source.windowAssignment { origin["windowAssignment"] = try .fleetEncode(value) }
        if let value = source.paneAssignment { origin["paneAssignment"] = try .fleetEncode(value) }
        let draft = SurfAceComposerDraft(id: UUID().uuidString.lowercased(), noteId: UUID().uuidString.lowercased(),
            revisionId: UUID().uuidString.lowercased(), viewId: UUID().uuidString.lowercased(), capture: capture, origin: origin, blank: blank)
        try await persistComposer(draft)
        return draft.id
    }

    @discardableResult
    private func persistComposer(_ draft: SurfAceComposerDraft) async throws -> SurfAceComposerDraft {
        let adapter = try ensureLocklessAdapter()
        let persisted = try await adapter.outboundEdit { state in
            guard var outbound = state.outbound else { throw CancellationError() }
            var value = draft
            if let current = outbound.composerDrafts?[draft.id] {
                if (current.editGeneration ?? 0) > (value.editGeneration ?? 0) { return current }
                value.capture.windowRef = current.capture.windowRef
                value.capture.paneRef = current.capture.paneRef
                value.capture.fleetId = current.capture.fleetId
            }
            // An edit may have arrived while an earlier Save was suspended.
            // Once that Save commits, all later buffers become its child.
            if let saved = outbound.localNotes?.first(where: { $0.revisionId == value.revisionId }) {
                let view = saved.revision["views"]?.fleetArray?.compactMap(\.fleetObject).first {
                    $0["viewId"]?.fleetString == value.viewId
                }
                let ink = try SurfAceLocklessJSON.fleetEncode(value.contents.strokes)
                if saved.revision["text"]?.fleetString != value.contents.text || view?["strokes"] != ink {
                    if let current = outbound.composerDrafts?[draft.id], current.parentRevisionId == value.revisionId {
                        value.revisionId = current.revisionId
                    } else {
                        value.revisionId = UUID().uuidString.lowercased()
                    }
                    value.parentRevisionId = saved.revisionId
                    value.baseRevision = saved.revision
                    value.baseAssets = saved.assets
                    if let origin = view?["origin"]?.fleetObject { value.origin = origin }
                }
            }
            var drafts = outbound.composerDrafts ?? [:]; drafts[draft.id] = value
            outbound.composerDrafts = drafts
            outbound.retainDrawingSource(value.capture)
            state.outbound = outbound
            return value
        }
        if (composerEdits[draft.id]?.editGeneration ?? 0) <= (persisted.editGeneration ?? 0) {
            composerEdits[draft.id] = persisted
            composerFailures[draft.id] = nil
        }
        return persisted
    }

    private func enqueueComposer<T: Sendable>(_ id: String,
        operation: @escaping @MainActor () async throws -> T) -> Task<T, Error> {
        let previous = composerWrites[id]
        let token = UUID()
        composerWriteTokens[id] = token
        let job = Task { @MainActor in
            await previous?.value
            return try await operation()
        }
        composerWrites[id] = Task { @MainActor in
            do { _ = try await job.value }
            catch { composerFailures[id] = error.localizedDescription }
            if composerWriteTokens[id] == token {
                composerWrites[id] = nil
                composerWriteTokens[id] = nil
            }
        }
        return job
    }

    func changeComposer(_ id: String, text: String? = nil, strokes: [SurfAceAnnotationFrameStroke]? = nil,
                        undo: Bool = false, erase: Bool = false, checkpoint: Bool = true) {
        guard var draft = composerDraft(id) else { return }
        let old = draft.contents
        if undo {
            guard let previous = draft.undo.popLast() else { return }
            draft.contents = previous
        } else {
            if let text { draft.contents.text = text }
            if let strokes { draft.contents.strokes = strokes }
            if erase { draft.contents.strokes = [] }
            guard old != draft.contents else { return }
            if checkpoint { draft.undo.append(old) }
        }
        // A locally committed revision is immutable even when the caller lost its result.
        if let saved = committedOutboundState?.outbound?.localNotes?.first(where: { $0.revisionId == draft.revisionId }) {
            draft.parentRevisionId = draft.revisionId
            draft.revisionId = UUID().uuidString.lowercased()
            draft.baseRevision = saved.revision
            draft.baseAssets = saved.assets
            if let original = saved.revision["views"]?.fleetArray?.compactMap(\.fleetObject).first(where: {
                $0["viewId"]?.fleetString == draft.viewId
            })?["origin"]?.fleetObject {
                draft.origin = original
            }
        }
        draft.editGeneration = (draft.editGeneration ?? 0) + 1
        draft.capture.updatedAt = timestampNow()
        composerEdits[id] = draft
        let captured = draft
        _ = enqueueComposer(id) { try await self.persistComposer(captured) }
    }

    func parkComposer(_ id: String) async throws {
        let job = enqueueComposer(id) {
            guard let draft = self.composerDraft(id) else { return }
            _ = try await self.persistComposer(draft)
        }
        try await job.value
    }

    func cancelComposer(_ id: String) async throws {
        let generation = composerDraft(id)?.editGeneration ?? 0
        let job = enqueueComposer(id) {
            // Another window may have resumed and changed the same private draft.
            guard (self.composerDraft(id)?.editGeneration ?? 0) <= generation else { return }
            let adapter = try self.ensureLocklessAdapter()
            try await adapter.outboundEdit { state in
                if (state.outbound?.composerDrafts?[id]?.editGeneration ?? 0) <= generation {
                    state.outbound?.composerDrafts?.removeValue(forKey: id)
                }
            }
            if (self.composerEdits[id]?.editGeneration ?? 0) <= generation {
                self.composerEdits.removeValue(forKey: id); self.composerFailures.removeValue(forKey: id)
            }
            self.notesUIRevision += 1
        }
        try await job.value
    }

    func editSavedNote(_ note: SurfAceLocalNote, viewId: String?) async throws -> String {
        let views = note.revision["views"]?.fleetArray?.compactMap(\.fleetObject) ?? []
        guard let view = views.first(where: { $0["viewId"]?.fleetString == viewId }) ?? views.first,
              let clean = view["cleanImage"]?.fleetObject?["sha256"]?.fleetString,
              let image = note.assets[clean], let viewport = view["viewport"]?.fleetObject,
              let origin = view["origin"]?.fleetObject else {
            throw SurfAceFleetError("notes_original_unavailable", "The saved original is retained, but its editable captured view is unavailable. Reconnect and Retry sync.")
        }
        let capture = SurfAceOutboundDrawingDraft(notesContext: view["context"]?.fleetObject,
            conversationRef: view["conversationRef"]?.fleetString, entryId: origin["entryId"]?.fleetString ?? note.revisionId,
            frameId: UUID().uuidString.lowercased(), windowRef: origin["windowRef"]?.fleetString ?? "",
            paneRef: origin["paneRef"]?.fleetString ?? "", fleetId: note.fleetId,
            url: view["context"]?.fleetObject?["url"]?.fleetString,
            presentationRevision: Int(view["presentationRevision"]?.fleetInteger ?? 1),
            openedAt: view["context"]?.fleetObject?["openedAt"]?.fleetInteger ?? timestampNow(), updatedAt: timestampNow(),
            viewport: viewport, image: image)
        let ink = try view["strokes"]?.fleetDecode([SurfAceAnnotationFrameStroke].self) ?? []
        let draft = SurfAceComposerDraft(id: UUID().uuidString.lowercased(), noteId: note.noteId,
            revisionId: UUID().uuidString.lowercased(), parentRevisionId: note.revisionId,
            viewId: view["viewId"]?.fleetString ?? UUID().uuidString.lowercased(), capture: capture, origin: origin,
            baseRevision: note.revision, baseAssets: note.assets,
            contents: .init(text: note.revision["text"]?.fleetString ?? "", strokes: ink))
        try await persistComposer(draft)
        return draft.id
    }

    func saveComposer(_ id: String, send: Bool) async throws -> String {
        let job = enqueueComposer(id) { try await self.commitComposer(id, send: send) }
        return try await job.value
    }

    private func commitComposer(_ id: String, send: Bool) async throws -> String {
        guard let edited = composerDraft(id) else { throw CancellationError() }
        // Persist private bytes before rendering or touching either delivery outbox.
        let draft = try await persistComposer(edited)
        let frame = try composerFrame(draft)
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard var outbound = state.outbound else { throw CancellationError() }
            var notes = outbound.localNotes ?? []
            if let index = notes.firstIndex(where: { $0.revisionId == draft.revisionId }) {
                if send { notes[index].requestId = notes[index].requestId ?? UUID().uuidString.lowercased() }
            } else {
                // Composer saves never rewrite a legacy event or its association.
                var assets = draft.baseAssets ?? [:]
                func asset(_ data: Data) -> SurfAceLocklessJSON {
                    let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                    assets[hash] = data
                    return .object(["sha256": .string(hash), "byteLength": .string(String(data.count)), "mediaType": .string("image/png")])
                }
                guard let marked = frame.markedPreview.flatMap({ Data(base64Encoded: $0) }) else { throw CancellationError() }
                let originalView = draft.baseRevision?["views"]?.fleetArray?.compactMap(\.fleetObject).first {
                    $0["viewId"]?.fleetString == draft.viewId
                }
                var view = originalView ?? [:]
                view["viewId"] = .string(draft.viewId); view["formatVersion"] = .integer(1)
                view["coordinateSpace"] = .string("viewport-points")
                if let originalViewport = originalView?["viewport"] { view["viewport"] = originalViewport }
                else { view["viewport"] = try .fleetEncode(frame.viewport) }
                view["presentationRevision"] = .integer(Int64(frame.presentationRevision))
                view["cleanImage"] = originalView?["cleanImage"] ?? asset(frame.image)
                let priorHash = originalView?["markedPreview"]?.fleetObject?["sha256"]?.fleetString
                if let priorHash, draft.baseAssets?[priorHash] == marked {
                    view["markedPreview"] = originalView?["markedPreview"]
                } else { view["markedPreview"] = asset(marked) }
                view["strokes"] = try .fleetEncode(frame.strokes)
                view["origin"] = .object(draft.origin)
                var context = draft.capture.notesContext ?? [:]
                if draft.baseRevision == nil {
                    context["openedAt"] = .integer(draft.capture.openedAt)
                    if let url = draft.capture.url { context["url"] = .string(url) }
                }
                view["context"] = .object(context)
                if let conversation = draft.capture.conversationRef { view["conversationRef"] = .string(conversation) }
                var views = draft.baseRevision?["views"]?.fleetArray ?? [.object(view)]
                if let index = views.firstIndex(where: { $0.fleetObject?["viewId"]?.fleetString == draft.viewId }) {
                    views[index] = .object(view)
                }
                var revision = draft.baseRevision ?? [:]
                revision["noteId"] = .string(draft.noteId); revision["revisionId"] = .string(draft.revisionId)
                revision["parentRevisionId"] = draft.parentRevisionId.map(SurfAceLocklessJSON.string) ?? .null
                revision["savedAt"] = .integer(draft.capture.updatedAt); revision["text"] = .string(draft.contents.text)
                revision["views"] = .array(views)
                notes.append(.init(localId: UUID().uuidString.lowercased(), savePrepared: true, journalLinked: true,
                    sourceKey: "composer/" + draft.capture.entryId + "/" + frame.frameId, fleetId: draft.capture.fleetId,
                    revision: revision, assets: assets, requestViewId: draft.viewId,
                    requestId: send ? UUID().uuidString.lowercased() : nil))
            }
            outbound.localNotes = notes
            if (outbound.composerDrafts?[id]?.editGeneration ?? 0) <= (draft.editGeneration ?? 0) {
                outbound.composerDrafts?.removeValue(forKey: id)
            }
            state.outbound = outbound
        }
        if (composerEdits[id]?.editGeneration ?? 0) <= (draft.editGeneration ?? 0) {
            composerEdits.removeValue(forKey: id); composerFailures.removeValue(forKey: id)
        }
        projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
        outboundAnnotationDelivery.wake(); retryNotesSync()
        return draft.revisionId
    }

    private func composerFrame(_ draft: SurfAceComposerDraft) throws -> CompletedAnnotationFrame {
        let viewport = try SurfAceLocklessJSON.object(draft.capture.viewport).fleetDecode(OutboundAnnotationViewport.self)
        guard let picture = UIImage(data: draft.capture.image), let cg = picture.cgImage else {
            throw SurfAceFleetError("capture_unavailable", "Original capture retained; image cannot be opened")
        }
        let size = CGSize(width: CGFloat(cg.width), height: CGFloat(cg.height))
        let format = UIGraphicsImageRendererFormat(); format.scale = 1; format.opaque = true
        let originalView = draft.baseRevision?["views"]?.fleetArray?.compactMap(\.fleetObject).first {
            $0["viewId"]?.fleetString == draft.viewId
        }
        let encodedInk = try SurfAceLocklessJSON.fleetEncode(draft.contents.strokes)
        let previewHash = originalView?["markedPreview"]?.fleetObject?["sha256"]?.fleetString
        let priorPreview = previewHash.flatMap { draft.baseAssets?[$0] }
        let marked: Data
        if originalView?["strokes"] == encodedInk, let priorPreview {
            marked = priorPreview
        } else {
            marked = UIGraphicsImageRenderer(size: size, format: format).pngData { output in
            picture.draw(in: CGRect(origin: .zero, size: size))
            let context = output.cgContext
            context.scaleBy(x: size.width / viewport.width, y: size.height / viewport.height)
            context.setStrokeColor(UIColor(red: 242/255, green: 101/255, blue: 76/255, alpha: 1).cgColor)
            context.setFillColor(UIColor(red: 242/255, green: 101/255, blue: 76/255, alpha: 1).cgColor)
            context.setLineCap(.round); context.setLineJoin(.round)
            for stroke in draft.contents.strokes {
                guard let first = stroke.points.first else { continue }
                let width = max(2, (first.pressure.flatMap { $0 == 0 ? nil : $0 } ?? 0.5) * 6)
                context.setLineWidth(width)
                if stroke.points.count == 1 {
                    context.fillEllipse(in: CGRect(x: first.x - width/2, y: first.y - width/2, width: width, height: width))
                } else {
                    context.beginPath(); context.move(to: CGPoint(x: first.x, y: first.y))
                    for point in stroke.points.dropFirst() { context.addLine(to: CGPoint(x: point.x, y: point.y)) }
                    context.strokePath()
                }
            }
            }
        }
        let strokes = try SurfAceLocklessJSON.fleetEncode(draft.contents.strokes).fleetDecode([OutboundAnnotationStroke].self)
        return CompletedAnnotationFrame(notesContext: draft.capture.notesContext, formatVersion: 1,
            coordinateSpace: "viewport-points", conversationRef: draft.capture.conversationRef,
            markedPreview: marked.base64EncodedString(), entryId: draft.capture.entryId,
            presentationRevision: draft.capture.presentationRevision, frameId: draft.capture.frameId,
            contextKey: draft.capture.url ?? draft.capture.entryId, url: draft.capture.url,
            openedAt: draft.capture.openedAt, updatedAt: draft.capture.updatedAt, viewport: viewport,
            strokes: strokes, image: draft.capture.image)
    }

    func savedNoteStatus(_ note: SurfAceLocalNote, viewId: String?) -> String {
        _ = notesUIRevision
        let matching = committedOutboundState?.outbound?.localNotes?.last {
            $0.revisionId == note.revisionId && $0.viewId == viewId && $0.requestId != nil
        }
        if let matching { return matching.status }
        var display = note
        display.requestId = nil; display.sendReceipt = nil
        if let request = note.history?["requests"]?.fleetArray?.compactMap(\.fleetObject).last(where: {
            $0["revisionId"]?.fleetString == note.revisionId && $0["viewId"]?.fleetString == viewId
        }) {
            switch request["status"]?.fleetString {
            case "answered": return "Answered"
            case "accepted": return "Accepted by agent"
            default: return request["unassigned"] == .bool(true) ? "Sent · Unassigned" : "Sent · Waiting for agent"
            }
        }
        return display.status
    }

    func sendSavedNote(_ note: SurfAceLocalNote, viewId: String?) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            var records = state.outbound?.localNotes ?? []
            guard records.contains(where: { $0.revisionId == note.revisionId }) else { throw CancellationError() }
            let priorRequestId = note.history?["requests"]?.fleetArray?.compactMap(\.fleetObject).last(where: {
                $0["revisionId"]?.fleetString == note.revisionId && $0["viewId"]?.fleetString == viewId
            })?["requestId"]?.fleetString
            if let index = records.firstIndex(where: { $0.revisionId == note.revisionId && $0.viewId == viewId }) {
                records[index].requestId = records[index].requestId ?? priorRequestId ?? UUID().uuidString.lowercased()
            } else {
                var request = note
                request.localId = UUID().uuidString.lowercased()
                request.requestViewId = viewId
                request.requestId = priorRequestId ?? UUID().uuidString.lowercased()
                request.sendReceipt = nil
                request.journalLinked = true
                records.append(request)
            }
            state.outbound?.localNotes = records
        }
        notesUIRevision += 1; retryNotesSync()
    }

    func setNotesSession(fleetId: String?, exchange: ((String, SurfAceLocalNote) async throws -> SurfAceFleetFields)? = nil) {
        notesDeliveryTask?.cancel()
        notesDeliveryTask = nil
        if let fleetId, let exchange { notesSession = (UUID(), fleetId, exchange) }
        else { notesSession = nil; readNotesLibrary = nil }
        retryNotesSync()
    }

    func retryNotesSync() {
        notesChanged = true
        guard notesDeliveryTask == nil, let session = notesSession else { return }
        let deliveryFleetId = session.fleetId
        notesDeliveryTask = Task { @MainActor in
            var ceiling = 0.25
            while !Task.isCancelled, notesSession?.id == session.id {
                notesChanged = false
                var activeRevision: String?
                var failed = false
                do {
                    let adapter = try ensureLocklessAdapter()
                    try await adapter.outboundEdit { state in
                        guard var outbound = state.outbound else { return }
                        try outbound.materializePendingNotes()
                        state.outbound = outbound
                    }
                    for original in adapter.committedRegistrationSnapshot().outbound?.localNotes ?? [] {
                        try Task.checkCancellation()
                        guard notesSession?.id == session.id else { return }
                        if let fleetId = original.fleetId, fleetId != session.fleetId { continue }
                        activeRevision = original.revisionId
                        do {
                            try await adapter.outboundEdit { state in
                                guard let index = state.outbound?.localNotes?.firstIndex(where: { original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId }) else { return }
                                state.outbound?.localNotes?[index].fleetId = deliveryFleetId
                            }
                            func update(_ mutation: @escaping @Sendable (inout SurfAceLocalNote) -> Void) async throws {
                                try await adapter.outboundEdit { state in
                                    guard let index = state.outbound?.localNotes?.firstIndex(where: { original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId }),
                                          var note = state.outbound?.localNotes?[index] else { return }
                                    mutation(&note)
                                    state.outbound?.localNotes?[index] = note
                                }
                            }
                            var record = original
                            if (record.migration != nil || record.legacyReference != nil), record.remoteVerified != true {
                                let recovery = try await session.exchange("notes.recover", record)
                                if let revision = recovery["revision"]?.fleetObject {
                                    let history = recovery["history"]?.fleetObject
                                    try await update { note in
                                        note.originalRevision = note.originalRevision ?? note.revision
                                        note.revision = revision
                                        note.remoteVerified = true
                                        note.history = history
                                        note.failure = nil
                                    }
                                    record.revision = revision
                                    record.remoteVerified = true
                                }
                            }
                            if record.saveReceipt == nil, record.remoteVerified != true {
                                let receipt = try await session.exchange("notes.save", record)
                                try await update { $0.saveReceipt = receipt; $0.failure = nil }
                            }
                            _ = try await session.exchange("notes.link", record)
                            if record.requestId != nil, record.sendReceipt == nil {
                                let receipt = try await session.exchange("notes.send", record)
                                try await update { $0.sendReceipt = receipt; $0.failure = nil }
                            }
                            let history = try await session.exchange("notes.get", record)
                            try await update { $0.history = history; $0.failure = nil }
                            projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
                        } catch {
                            if Task.isCancelled || notesSession?.id != session.id { break }
                            let message = error.localizedDescription
                            try? await adapter.outboundEdit { state in
                                guard let index = state.outbound?.localNotes?.firstIndex(where: { original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId }) else { return }
                                state.outbound?.localNotes?[index].failure = message
                            }
                            projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
                            failed = true
                        }
                    }
                    if failed {
                        try? await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
                        ceiling = min(30, ceiling * 2)
                        continue
                    }
                    ceiling = 0.25
                    if !notesChanged { break }
                } catch {
                    if Task.isCancelled || notesSession?.id != session.id { break }
                    if let activeRevision, let adapter = locklessAdapter {
                        let message = error.localizedDescription
                        try? await adapter.outboundEdit { state in
                            guard let index = state.outbound?.localNotes?.firstIndex(where: { $0.revisionId == activeRevision }) else { return }
                            state.outbound?.localNotes?[index].failure = message
                        }
                        projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
                    }
                    try? await Task.sleep(for: .seconds(Double.random(in: 0...ceiling)))
                    ceiling = min(30, ceiling * 2)
                }
            }
            if notesSession?.id == session.id { notesDeliveryTask = nil }
        }
    }
}

extension SurfAceRuntime {
    func sendNote(surfaceId: String, paneId: Int) {
        guard let pane = pane(surfaceId: surfaceId, paneId: paneId) else { return }
        if pane.annotationMode {
            setAnnotationMode(surfaceId: surfaceId, paneId: paneId, enabled: false,
                              fingerDrawEnabled: false, source: "notes-send")
            return
        }
        Task { @MainActor in
            do {
                let adapter = try ensureLocklessAdapter()
                try await adapter.outboundEdit { state in
                    guard var outbound = state.outbound,
                          let entry = state.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible,
                          let reference = outbound.annotationReferences?[entry.historyEntryId] else { return }
                    try outbound.materializePendingNotes()
                    if let index = outbound.localNotes?.lastIndex(where: { $0.sourceKey.hasSuffix("/" + reference.frameId) }) {
                        let requestId = outbound.localNotes?[index].requestId ?? UUID().uuidString.lowercased()
                        outbound.localNotes?[index].requestId = requestId
                    } else {
                        let id = UUID().uuidString.lowercased()
                        var notes = outbound.localNotes ?? []
                        notes.append(SurfAceLocalNote(localId: UUID().uuidString.lowercased(),
                            legacyReference: ["sourceEventId": .string(reference.eventId), "frameId": .string(reference.frameId),
                                "entryId": .string(entry.historyEntryId)],
                            sourceKey: surfaceId + "/" + String(paneId) + "/" + reference.frameId,
                            fleetId: outbound.selectedFleet, revision: ["noteId": .string(id), "revisionId": .string(id), "views": .array([])],
                            assets: [:], requestId: UUID().uuidString.lowercased(), failure: "Recovering original saved drawing"))
                        outbound.localNotes = notes
                    }
                    state.outbound = outbound
                }
                projectOutboundAnnotationFeedback(adapter.committedRegistrationSnapshot())
                retryNotesSync()
            } catch { pane.toast = error.localizedDescription }
        }
    }
}


extension SurfAceRuntime {
    func retainOutboundJournalCapture(eventId: String, fleetId: String, installationId: String,
                                      record: SurfAceFleetFields) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard var outbound = state.outbound else { throw CancellationError() }
            try outbound.archivePendingNotes()
            var captures = outbound.journalCaptures ?? [:]
            if captures[eventId] == nil {
                captures[eventId] = ["fleetId": .string(fleetId), "installationId": .string(installationId), "record": .object(record)]
            }
            outbound.journalCaptures = captures
            state.outbound = outbound
        }
    }
}

extension SurfAceRuntime {
    func currentNotesRecord(_ note: SurfAceLocalNote) -> SurfAceLocalNote {
        committedOutboundState?.outbound?.localNotes?.first(where: {
            note.localId != nil ? $0.localId == note.localId : $0.revisionId == note.revisionId
        }) ?? note
    }

    func noteForJournalEvent(_ event: String) -> SurfAceLocalNote? {
        committedOutboundState?.outbound?.localNotes?.first(where: {
            $0.migration == nil && $0.legacyReference == nil &&
            $0.revision["views"]?.fleetArray?.first?.fleetObject?["origin"]?.fleetObject?["sourceEventId"]?.fleetString == event
        })
    }

    func noteJournalContext(_ note: SurfAceLocalNote) -> SurfAceFleetFields {
        guard let outbound = committedOutboundState?.outbound else { return [:] }
        let migration = try? note.migration?.fleetDecode(SurfAceNoteMigration.self)
        let origin = note.revision["views"]?.fleetArray?.first?.fleetObject?["origin"]?.fleetObject ??
            migration?.identity.mapValues(SurfAceLocklessJSON.string) ?? note.legacyReference ?? [:]
        guard let event = origin["sourceEventId"]?.fleetString else { return ["origin": .object(origin)] }
        let pending: Bool
        if case .saved = outbound.annotationOutbox.deliveryState(for: event) { pending = true } else { pending = false }
        var context: SurfAceFleetFields = ["origin": .object(origin), "pending": .bool(pending)]
        if let capture = outbound.journalCaptures?[event] { context["capture"] = .object(capture) }
        if let mapping = outbound.noteMigrationReceipts?[event] { context["mapping"] = .object(mapping) }
        return context
    }

    func prepareNotesSave(_ original: SurfAceLocalNote, installationId: String) async throws -> SurfAceLocalNote {
        let context = noteJournalContext(original)
        let adapter = try ensureLocklessAdapter()
        return try await adapter.outboundEdit { state in
            guard var outbound = state.outbound, let index = outbound.localNotes?.firstIndex(where: {
                original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId
            }), var note = outbound.localNotes?[index] else { throw CancellationError() }
            // Absent marker identifies an original older save; never retrofit its payload.
            if note.savePrepared == false {
                let origin = context["origin"]?.fleetObject ?? [:]
                let capture = context["capture"]?.fleetObject
                if let event = origin["sourceEventId"]?.fleetString,
                   let epoch = origin["sourceEpoch"]?.fleetString ?? capture?["record"]?.fleetObject?["sourceEpoch"]?.fleetString {
                    note.saveJournalSource = ["installationId": capture?["installationId"] ?? origin["installationId"] ?? .string(installationId),
                        "sourceEpoch": .string(epoch), "sourceEventId": .string(event),
                        "viewId": note.viewId.map(SurfAceLocklessJSON.string) ?? .null]
                }
                note.savePrepared = true
                outbound.localNotes?[index] = note
                state.outbound = outbound
            }
            return note
        }
    }

    func recordNotesSaveReceipt(_ original: SurfAceLocalNote, receipt: SurfAceFleetFields) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard let index = state.outbound?.localNotes?.firstIndex(where: {
                original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId
            }) else { throw CancellationError() }
            state.outbound?.localNotes?[index].saveReceipt = receipt
        }
        outboundAnnotationDelivery.wake()
    }

    func recordNotesJournalLink(_ original: SurfAceLocalNote) async throws {
        let adapter = try ensureLocklessAdapter()
        try await adapter.outboundEdit { state in
            guard let index = state.outbound?.localNotes?.firstIndex(where: {
                original.localId != nil ? $0.localId == original.localId : $0.revisionId == original.revisionId
            }) else { throw CancellationError() }
            state.outbound?.localNotes?[index].journalLinked = true
        }
    }
}
