import Foundation

struct SurfAceOutboundName: Codable, Equatable, Sendable {
    let assignment: SurfAceFleetAssignment
    let windowLabel: String?
    let paneLabel: Int64?
}

struct SurfAceOutboundMembership: Codable, Equatable, Sendable {
    let binding: SurfAceFleetBinding
    var location: URL
    var names: [String: SurfAceOutboundName] = [:]
    var releases: [SurfAceFleetRelease] = []
    var retired: Set<String> = []
    var announcement: SurfAceFleetInventory?
    var confirmedRevision: Int64?
    var ownershipPending = false
}

struct SurfAceOutboundRequest: Codable, Equatable, Sendable {
    let target: SurfAceFleetTarget
    let controllerId: String
    let requestId: String
    let action: String
    let arguments: SurfAceFleetFields

    var key: SurfAceOutboundRequestKey {
        SurfAceOutboundRequestKey(fleetId: target.fleetId, controllerId: controllerId, requestId: requestId)
    }

    var canonical: Self {
        var args = arguments
        if var file = args["file"]?.fleetObject {
            file.removeValue(forKey: "transferId")
            args["file"] = .object(file)
        }
        return Self(target: target, controllerId: controllerId, requestId: requestId, action: action, arguments: args)
    }

    init(message: SurfAceFleetMessage) throws {
        guard let target = message.fields["target"],
              let controller = message.fields["controllerId"]?.fleetString,
              let request = message.fields["requestId"]?.fleetString else {
            throw SurfAceFleetError("invalid_message", "An exact target and request identity are required")
        }
        self.init(
            target: try target.fleetDecode(SurfAceFleetTarget.self), controllerId: controller,
            requestId: request, action: message.fields["action"]?.fleetString ?? "",
            arguments: message.fields["args"]?.fleetObject ?? [:]
        )
    }

    private init(target: SurfAceFleetTarget, controllerId: String, requestId: String,
                 action: String, arguments: SurfAceFleetFields) {
        self.target = target
        self.controllerId = controllerId
        self.requestId = requestId
        self.action = action
        self.arguments = arguments
    }
}

struct SurfAceOutboundRequestKey: Codable, Hashable, Sendable {
    let fleetId: String
    let controllerId: String
    let requestId: String
}

struct SurfAceOutboundReceipt: Codable, Equatable, Sendable {
    let request: SurfAceOutboundRequest
    var result: SurfAceFleetFields
    var captureFile: String?
}

struct SurfAceOutboundWindow: Codable, Equatable, Sendable {
    let ref: String
    // Pane lineage is only a local material key. The counter supplies its wire ref.
    var panes: [String: String] = [:]
}

struct SurfAceOutboundState: Codable, Equatable, Sendable {
    var nextRef: UInt64 = 1
    var inventoryRevision: Int64 = 1
    var selectedFleet: String?
    var memberships: [String: SurfAceOutboundMembership] = [:]
    var windows: [String: SurfAceOutboundWindow] = [:]
    var topologyVersions: [String: Int64] = [:]
    var history: [String: [SurfAceFleetFields]] = [:]
    var unboundReleases: [SurfAceFleetRelease] = []
    var receipts: [SurfAceOutboundRequestKey: SurfAceOutboundReceipt] = [:]

    var current: SurfAceOutboundMembership? {
        get { selectedFleet.flatMap { memberships[$0] } }
        set {
            if let newValue { memberships[newValue.binding.fleetId] = newValue }
        }
    }

    mutating func select(_ fleetId: String) {
        guard selectedFleet != fleetId else { return }
        selectedFleet = fleetId
        inventoryRevision += 1
    }

    mutating func enroll(_ binding: SurfAceFleetBinding, at location: URL, highestRef: UInt64) {
        selectedFleet = binding.fleetId
        if current?.binding != binding {
            current = SurfAceOutboundMembership(binding: binding, location: location, releases: unboundReleases)
            unboundReleases.removeAll()
        }
        current?.location = location
        if highestRef >= nextRef {
            nextRef = highestRef + 1
            current?.ownershipPending = true
        }
    }

    mutating func reconcileWindows(_ live: [String: SurfAceLocklessSurfaceMaterial]) {
        let before = windows
        for id in windows.keys.sorted() where live[id] == nil {
            guard let removed = windows.removeValue(forKey: id) else { continue }
            // Explicit terminal refs also cover sources that closed before their first claim.
            for pane in removed.panes.values.sorted() { retire(pane) }
            retire(removed.ref)
        }
        for id in live.keys.sorted() {
            guard let surface = live[id] else { continue }
            var window = windows[id] ?? SurfAceOutboundWindow(ref: createRef())
            let lineages = Set(surface.panes.values.map(\.paneLineageId))
            for lineage in window.panes.keys.sorted() where !lineages.contains(lineage) {
                if let ref = window.panes.removeValue(forKey: lineage) { retire(ref) }
            }
            for pane in surface.panes.values.sorted(by: { $0.paneId < $1.paneId }) {
                if window.panes[pane.paneLineageId] == nil {
                    window.panes[pane.paneLineageId] = createRef()
                }
            }
            windows[id] = window
        }
        let revisions = live.mapValues(\.topologyRevision)
        if windows != before || revisions != topologyVersions { inventoryRevision += 1 }
        topologyVersions = revisions
    }

    private mutating func createRef() -> String {
        defer { nextRef += 1 }
        return String(nextRef)
    }

    private mutating func retire(_ ref: String) {
        guard let selectedFleet, current != nil else {
            unboundReleases.append(SurfAceFleetRelease(ref: ref, assignment: nil))
            return
        }
        for fleet in memberships.keys {
            guard var member = memberships[fleet] else { continue }
            let knownName = member.names[ref]
            let wasAnnounced = member.announcement?.windows.contains {
                $0.ref == ref || $0.panes.contains { $0.ref == ref }
            } ?? false
            if fleet == selectedFleet || knownName != nil || wasAnnounced {
                member.releases.append(SurfAceFleetRelease(ref: ref, assignment: knownName?.assignment))
                memberships[fleet] = member
            }
        }
    }

    mutating func announcement() throws -> SurfAceFleetInventory {
        guard var member = current else { throw SurfAceFleetError("offline", "Display has no saved enrollment") }
        if let snapshot = member.announcement, snapshot.revision == inventoryRevision { return snapshot }
        let snapshot = SurfAceFleetInventory(
            revision: inventoryRevision,
            windows: windows.values.sorted { Self.refLess($0.ref, $1.ref) }.map { window in
                SurfAceFleetWindowClaim(
                    ref: window.ref,
                    assignment: member.names[window.ref]?.assignment,
                    panes: window.panes.values.sorted(by: Self.refLess).map {
                        SurfAceFleetRelease(ref: $0, assignment: member.names[$0]?.assignment)
                    }
                )
            },
            releases: member.releases
        )
        member.announcement = snapshot
        current = member
        return snapshot
    }

    private static func refLess(_ left: String, _ right: String) -> Bool {
        left.count == right.count ? left < right : left.count < right.count
    }

    mutating func apply(_ reply: SurfAceFleetAssignmentReply) throws {
        guard var member = current, let snapshot = member.announcement,
              snapshot.revision == reply.revision else {
            throw SurfAceFleetError("stale_inventory", "Assignment no longer matches the announced inventory")
        }
        let live = Set(windows.values.flatMap { [$0.ref] + Array($0.panes.values) })
        for window in reply.windows {
            if live.contains(window.ref) {
                member.names[window.ref] = SurfAceOutboundName(
                    assignment: SurfAceFleetAssignment(id: window.windowId, generation: window.windowGeneration),
                    windowLabel: window.windowLabel, paneLabel: nil
                )
            }
            for pane in window.panes where live.contains(pane.ref) {
                member.names[pane.ref] = SurfAceOutboundName(
                    assignment: SurfAceFleetAssignment(id: pane.paneId, generation: pane.paneGeneration),
                    windowLabel: nil, paneLabel: pane.paneLabel
                )
            }
        }
        let released = Set(reply.released.map(\.ref))
        member.retired.formUnion(released)
        member.releases.removeAll { released.contains($0.ref) }
        for ref in released { member.names.removeValue(forKey: ref) }
        if reply.revision == inventoryRevision { member.ownershipPending = false }
        current = member
    }

    func locate(_ target: SurfAceFleetTarget, in live: [String: SurfAceLocklessSurfaceMaterial]) throws
        -> (SurfAceLocklessSurfaceMaterial, SurfAceLocklessPaneMaterial) {
        guard let member = current, member.binding == target.binding, !member.ownershipPending else {
            throw SurfAceFleetError("stale_target", "The target is outside this display's current enrollment")
        }
        let windowID = SurfAceFleetAssignment(id: target.windowId, generation: target.windowGeneration)
        let paneID = SurfAceFleetAssignment(id: target.paneId, generation: target.paneGeneration)
        for (key, window) in windows where member.names[window.ref]?.assignment == windowID {
            guard let surface = live[key] else { continue }
            for pane in surface.panes.values {
                if let ref = window.panes[pane.paneLineageId], member.names[ref]?.assignment == paneID {
                    return (surface, pane)
                }
            }
        }
        throw SurfAceFleetError("stale_target", "The target no longer identifies a live pane")
    }
}

struct SurfAceOutboundOwnership: Codable, Sendable {
    let binding: SurfAceFleetBinding
    var nextRef: UInt64
    var inventoryRevision: Int64

    init(member: SurfAceOutboundMembership, state: SurfAceOutboundState) {
        binding = member.binding
        nextRef = state.nextRef
        inventoryRevision = state.inventoryRevision
    }
}

struct SurfAceOutboundOwnershipStore: Sendable {
    let file: URL

    func read() throws -> [String: SurfAceOutboundOwnership] {
        do {
            return try JSONDecoder().decode([String: SurfAceOutboundOwnership].self, from: Data(contentsOf: file))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return [:]
        }
    }

    func write(_ ownership: SurfAceOutboundOwnership) throws {
        var owners = try read()
        owners[ownership.binding.fleetId] = ownership
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(owners).write(to: file, options: .atomic)
        var location = file
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try location.setResourceValues(values)
    }
}
