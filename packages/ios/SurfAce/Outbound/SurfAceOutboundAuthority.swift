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
    var historicalAssignments: [String: SurfAceFleetAssignment]?
    var annotationRefMoves: [String: String]?
    var announcement: SurfAceFleetInventory?
    var confirmedRevision: Int64?
    var presentationSession: String?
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
    // Refs created since the last persisted announce can belong to different objects in a restored fleet.
    var unsubmittedRefs: Set<String>?
    // Keep the exact wire origin if an append commits but its reply is lost.
    var sentAnnotationOrigins: [String: [String: SurfAceOutboundJournalOrigin]]?
    var inventoryRevision: Int64 = 1
    var selectedFleet: String?
    var memberships: [String: SurfAceOutboundMembership] = [:]
    var windows: [String: SurfAceOutboundWindow] = [:]
    var topologyVersions: [String: Int64] = [:]
    var history: [String: [SurfAceFleetFields]] = [:]
    var unboundReleases: [SurfAceFleetRelease] = []
    var receipts: [SurfAceOutboundRequestKey: SurfAceOutboundReceipt] = [:]
    var drawingDrafts: [String: SurfAceOutboundDrawingDraft]?
    var annotationReferences: [String: SurfAceOutboundAnnotationReference]?
    private var annotationMaterial: SurfAceLocklessJSON?

    var annotationOutbox: AnnotationOutboxState {
        (try? annotationMaterial?.fleetDecode(AnnotationOutboxState.self)) ?? AnnotationOutboxState()
    }

    mutating func editAnnotations(_ edit: (inout AnnotationOutboxState) throws -> Void) throws {
        var state = annotationOutbox
        try edit(&state)
        annotationMaterial = try SurfAceLocklessJSON.fleetEncode(state)
        sentAnnotationOrigins = sentAnnotationOrigins?.filter { item in
            switch state.deliveryState(for: item.key) {
            case .saved, .unavailable(_, _, nil): return true
            case .delivered, .unavailable, nil: return false
            }
        }
    }

    var current: SurfAceOutboundMembership? {
        get { selectedFleet.flatMap { memberships[$0] } }
        set {
            if let newValue { memberships[newValue.binding.fleetId] = newValue }
        }
    }

    mutating func select(_ fleetId: String) {
        guard selectedFleet != fleetId else { return }
        selectedFleet = fleetId
        for ref in drawingDrafts?.keys.sorted() ?? [] where drawingDrafts?[ref]?.fleetId == nil {
            drawingDrafts?[ref]?.fleetId = fleetId
        }
        inventoryRevision += 1
    }

    mutating func enroll(_ binding: SurfAceFleetBinding, at location: URL, highestRef: UInt64) throws {
        selectedFleet = binding.fleetId
        if current?.binding != binding {
            current = SurfAceOutboundMembership(binding: binding, location: location, releases: unboundReleases)
            unboundReleases.removeAll()
        }
        current?.location = location
        try repairUnsubmittedRefs(through: highestRef)
    }

    private mutating func repairUnsubmittedRefs(through highestRef: UInt64) throws {
        if highestRef >= nextRef {
            nextRef = highestRef + 1
            current?.ownershipPending = true
        }
        let collisions = (unsubmittedRefs ?? []).filter { ref in
            UInt64(ref).map { $0 <= highestRef } ?? false
        }.sorted(by: Self.refLess)
        guard !collisions.isEmpty else { return }
        try moveUnverifiedRefs(collisions, rebindPending: true)
    }

    private mutating func moveUnverifiedRefs(_ refs: [String], rebindPending: Bool = false) throws {
        var moves: [String: String] = [:]
        for ref in refs { moves[ref] = createRef() }
        unsubmittedRefs?.subtract(refs)
        if rebindPending {
            try editAnnotations { $0.rebindUnsubmittedRefs(moves) }
        }

        for key in windows.keys.sorted() {
            guard let window = windows[key] else { continue }
            let panes = window.panes.mapValues { moves[$0] ?? $0 }
            windows[key] = SurfAceOutboundWindow(ref: moves[window.ref] ?? window.ref, panes: panes)
        }
        for key in drawingDrafts?.keys.sorted() ?? [] {
            guard var draft = drawingDrafts?.removeValue(forKey: key) else { continue }
            draft.windowRef = moves[draft.windowRef] ?? draft.windowRef
            draft.paneRef = moves[draft.paneRef] ?? draft.paneRef
            drawingDrafts?[draft.paneRef] = draft
        }
        func repairedRelease(_ release: SurfAceFleetRelease) -> SurfAceFleetRelease {
            guard let replacement = moves[release.ref] else { return release }
            return SurfAceFleetRelease(ref: replacement, assignment: nil)
        }
        unboundReleases = unboundReleases.map(repairedRelease)
        for fleet in memberships.keys {
            guard var member = memberships[fleet] else { continue }
            let affected = member.releases.contains { moves[$0.ref] != nil } || fleet == selectedFleet
            guard affected else { continue }
            member.releases = member.releases.map(repairedRelease)
            for ref in refs { member.names.removeValue(forKey: ref) }
            var aliases = (member.annotationRefMoves ?? [:]).mapValues { moves[$0] ?? $0 }
            aliases.merge(moves) { _, new in new }
            member.annotationRefMoves = aliases
            member.announcement = nil
            member.ownershipPending = true
            memberships[fleet] = member
        }
        inventoryRevision += 1
    }

    mutating func recoverInventory(refusal: SurfAceFleetError, binding: SurfAceFleetBinding) throws -> Bool {
        guard var member = current, member.binding == binding else { return false }
        let details = refusal.details ?? [:]
        let authoritativeRevision = details["acceptedRevision"]?.fleetInteger
        let highestRef = details["highestRef"]?.fleetString.flatMap(UInt64.init)
        if let highest = highestRef {
            try repairUnsubmittedRefs(through: highest)
            if let updated = current { member = updated }
        }
        if refusal.code == "stale_assignment", let ref = details["ref"]?.fleetString {
            guard member.names[ref] != nil || member.releases.contains(where: { $0.ref == ref }) else { return false }
            try moveUnverifiedRefs([ref])
            if let updated = current { member = updated }
        } else if refusal.code == "retired_ref" && details["retiredRefs"] == nil,
                  let ref = details["ref"]?.fleetString {
            // A ref-only refusal does not establish which local object owned that ref.
            guard member.releases.contains(where: { $0.ref == ref }) else { return false }
            try moveUnverifiedRefs([ref])
            if let updated = current { member = updated }
        } else if refusal.code == "retired_ref" || refusal.code == "stale_inventory" ||
                    (refusal.code == "invalid_inventory" && authoritativeRevision != nil) {
            let retired = Set(details["retiredRefs"]?.fleetArray?.compactMap(\.fleetString) ?? [])
            guard authoritativeRevision != nil || !retired.isEmpty else { return false }
            for key in windows.keys.sorted() {
                guard var window = windows[key] else { continue }
                if retired.contains(window.ref) {
                    var panes: [String: String] = [:]
                    retire(window.ref)
                    let windowRef = createRef()
                    for (lineage, previous) in window.panes.sorted(by: { $0.key < $1.key }) {
                        // Leave a terminal origin for queued drawings with this historical parent.
                        // The refusal's high-water mark proves the abandoned new child was never allocated.
                        let unused = highestRef.flatMap { highest in UInt64(previous).map { $0 > highest } } ?? false
                        if retired.contains(previous) || unused { retire(previous) }
                        let preservesAssignment = !retired.contains(previous) && member.names[previous] != nil
                        let next = preservesAssignment ? previous : createRef()
                        panes[lineage] = next
                        moveDraft(from: previous, to: next, in: windowRef)
                    }
                    window = SurfAceOutboundWindow(ref: windowRef, panes: panes)
                } else {
                    for (lineage, previous) in window.panes.sorted(by: { $0.key < $1.key }) where retired.contains(previous) {
                        retire(previous)
                        let next = createRef()
                        window.panes[lineage] = next
                        moveDraft(from: previous, to: next, in: window.ref)
                    }
                }
                windows[key] = window
            }
            if let updated = current { member = updated }
        } else {
            return false
        }
        inventoryRevision = max(inventoryRevision, authoritativeRevision ?? inventoryRevision) + 1
        member.ownershipPending = true
        member.announcement = nil
        current = member
        return true
    }

    private mutating func moveDraft(from previous: String, to next: String, in window: String) {
        guard var draft = drawingDrafts?.removeValue(forKey: previous) else { return }
        draft.windowRef = window
        draft.paneRef = next
        drawingDrafts?[next] = draft
    }

    mutating func reconcileWindows(_ live: [String: SurfAceLocklessSurfaceMaterial]) throws {
        let before = windows
        for id in windows.keys.sorted() where live[id] == nil {
            guard let removed = windows.removeValue(forKey: id) else { continue }
            // Explicit terminal refs also cover sources that closed before their first claim.
            for pane in removed.panes.values.sorted() { retire(pane) }
            retire(removed.ref)
            if annotationMaterial != nil {
                try editAnnotations { $0.finalizeWindow(windowRef: removed.ref) }
            }
        }
        for id in live.keys.sorted() {
            guard let surface = live[id] else { continue }
            var window = windows[id] ?? SurfAceOutboundWindow(ref: createRef())
            let lineages = Set(surface.panes.values.map(\.paneLineageId))
            for lineage in window.panes.keys.sorted() where !lineages.contains(lineage) {
                if let ref = window.panes.removeValue(forKey: lineage) { retire(ref) }
            }
            for pane in surface.panes.values.sorted(by: { $0.paneId < $1.paneId }) {
                let lineage = pane.paneLineageId
                var entries = history[lineage] ?? []
                var known = Set(entries.compactMap { $0["entryId"]?.fleetString })
                for entry in SurfAceOutboundCommands.historyEntries(pane) {
                    if let id = entry["entryId"]?.fleetString, known.insert(id).inserted { entries.append(entry) }
                }
                if !entries.isEmpty { history[lineage] = entries }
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
        let ref = String(nextRef)
        nextRef += 1
        var unsubmitted = unsubmittedRefs ?? []
        unsubmitted.insert(ref)
        unsubmittedRefs = unsubmitted
        return ref
    }

    private mutating func retire(_ ref: String) {
        if current == nil {
            unboundReleases.append(SurfAceFleetRelease(ref: ref, assignment: nil))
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
        let submitted = snapshot.windows.flatMap { [$0.ref] + $0.panes.map(\.ref) } + snapshot.releases.map(\.ref)
        unsubmittedRefs?.subtract(submitted)
        return snapshot
    }

    private static func refLess(_ left: String, _ right: String) -> Bool {
        left.count == right.count ? left < right : left.count < right.count
    }

    mutating func apply(_ reply: SurfAceFleetAssignmentReply, session: String) throws {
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
        var historical = member.historicalAssignments ?? [:]
        for ref in released {
            if let assignment = member.names[ref]?.assignment { historical[ref] = assignment }
        }
        member.historicalAssignments = historical
        member.retired.formUnion(released)
        member.releases.removeAll { released.contains($0.ref) }
        for ref in released { member.names.removeValue(forKey: ref) }
        if reply.revision == inventoryRevision {
            member.ownershipPending = false
            member.presentationSession = session
        }
        current = member
    }

    mutating func reconcileAnnotationAssignments(_ revision: Int64) throws {
        guard let member = current, member.announcement?.revision == revision else { return }
        let fleet = member.binding.fleetId
        var outcomes: [AnnotationSourceOutcome] = []
        let aliases = member.annotationRefMoves ?? [:]
        for window in windows.values {
            guard let windowName = member.names[window.ref] else { continue }
            var panes: [String: OutboundAnnotationAssignment] = [:]
            for ref in window.panes.values {
                guard let name = member.names[ref] else { continue }
                panes[ref] = name.assignment.annotationAssignment
                for (old, destination) in aliases where destination == ref { panes[old] = name.assignment.annotationAssignment }
            }
            for origin in [window.ref] + aliases.filter({ $0.value == window.ref }).map(\.key) {
                outcomes.append(AnnotationSourceOutcome(fleetId: fleet, windowRef: origin,
                    windowAssignment: windowName.assignment.annotationAssignment, panes: panes))
            }
        }
        let reclaimed = aliases.filter { member.retired.contains($0.value) }.map(\.key)
        try editAnnotations { outbox in
            outbox.bindFirstFleet(fleet)
            outbox.reconcileAssignments(outcomes)
            outbox.reconcileReleases(fleetId: fleet, releasedRefs: Array(member.retired) + reclaimed)
        }
    }

    mutating func prepareAnnotationOrigin(eventId: String, kind: String, origin: SurfAceOutboundJournalOrigin,
                                        binding: SurfAceFleetBinding) throws -> SurfAceOutboundJournalOrigin {
        guard let member = current, member.binding == binding,
              member.confirmedRevision == inventoryRevision else {
            throw SurfAceFleetError("offline", "The drawing source inventory is not confirmed")
        }
        // A definitively rejected frame can be replaced by a window-scoped gap with the same event ID.
        if let existing = sentAnnotationOrigins?[eventId]?[kind] { return existing }
        let aliases = member.annotationRefMoves ?? [:]
        func savedAssignment(_ ref: String) -> SurfAceFleetAssignment? {
            member.names[ref]?.assignment ?? member.historicalAssignments?[ref]
        }
        var prepared = origin
        if kind == "source_gap", let rejected = sentAnnotationOrigins?[eventId],
           let prior = rejected["frame_commit"] ?? rejected["live_delta"] {
            prepared = prior.windowOnly
        } else {
            if let next = aliases[origin.windowRef], origin.windowAssignment == savedAssignment(next) {
                prepared.windowRef = next
            }
            if let pane = origin.paneRef, let next = aliases[pane], origin.paneAssignment == savedAssignment(next) {
                prepared.paneRef = next
            }
        }
        var submitted = sentAnnotationOrigins ?? [:]
        submitted[eventId, default: [:]][kind] = prepared
        sentAnnotationOrigins = submitted
        return prepared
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

struct SurfAceOutboundOwnership: Codable, Equatable, Sendable {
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
        guard owners[ownership.binding.fleetId] != ownership else { return }
        owners[ownership.binding.fleetId] = ownership
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(owners).write(to: file, options: .atomic)
        var location = file
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try location.setResourceValues(values)
    }
}

struct SurfAceOutboundDrawingDraft: Codable, Equatable, Sendable {
    let entryId: String
    let frameId: String
    var windowRef: String
    var paneRef: String
    var fleetId: String?
    let url: String?
    let presentationRevision: Int
    let openedAt: Int64
    var updatedAt: Int64
    let viewport: SurfAceFleetFields
    let image: Data
    var strokes: [SurfAceAnnotationFrameStroke] = []

    func source(in state: SurfAceOutboundState) -> OutboundAnnotationSource {
        let member = fleetId.flatMap { state.memberships[$0] }
        func assignment(_ ref: String) -> OutboundAnnotationAssignment? {
            guard member?.confirmedRevision != nil, member?.ownershipPending != true else { return nil }
            return (member?.names[ref]?.assignment ?? member?.historicalAssignments?[ref])?.annotationAssignment
        }
        return OutboundAnnotationSource(fleetId: fleetId, windowRef: windowRef, paneRef: paneRef,
                                        windowAssignment: assignment(windowRef), paneAssignment: assignment(paneRef))
    }

    private func wireViewport() throws -> OutboundAnnotationViewport {
        try SurfAceLocklessJSON.object(viewport).fleetDecode(OutboundAnnotationViewport.self)
    }

    private func wireStrokes(_ strokes: [SurfAceAnnotationFrameStroke]) -> [OutboundAnnotationStroke] {
        strokes.map { stroke in
            OutboundAnnotationStroke(
                strokeId: stroke.strokeId,
                points: stroke.points.map { .init(x: $0.x, y: $0.y, pressure: $0.pressure) },
                bbox: .init(x: stroke.bbox.x, y: stroke.bbox.y, width: stroke.bbox.width, height: stroke.bbox.height),
                startedAt: stroke.startedAt, endedAt: stroke.endedAt
            )
        }
    }

    func delta(for strokes: [SurfAceAnnotationFrameStroke], at date: String) throws -> OutboundAnnotationLiveDelta {
        OutboundAnnotationLiveDelta(entryId: entryId, frameId: frameId, viewport: try wireViewport(),
                                    strokes: wireStrokes(strokes), sourceTimestamp: date)
    }

    func completed() throws -> CompletedAnnotationFrame {
        CompletedAnnotationFrame(
            entryId: entryId, presentationRevision: presentationRevision, frameId: frameId,
            contextKey: url ?? entryId, url: url, openedAt: openedAt, updatedAt: updatedAt,
            viewport: try wireViewport(), strokes: wireStrokes(strokes), image: image
        )
    }
}

struct SurfAceOutboundAnnotationReference: Codable, Equatable, Sendable {
    let eventId: String
    let frameId: String
    var delivery: String?
}

extension SurfAceFleetAssignment {
    var annotationAssignment: OutboundAnnotationAssignment {
        OutboundAnnotationAssignment(id: id, generation: Int(generation))
    }
}

struct SurfAceOutboundJournalOrigin: Codable, Equatable, Sendable {
    var windowRef: String
    var paneRef: String?
    let windowAssignment: SurfAceFleetAssignment?
    let paneAssignment: SurfAceFleetAssignment?

    init(_ source: PendingOutboundAnnotation.Record.Origin) {
        windowRef = source.windowRef
        paneRef = source.paneRef
        windowAssignment = source.windowAssignment.map { .init(id: $0.id, generation: Int64($0.generation)) }
        paneAssignment = source.paneAssignment.map { .init(id: $0.id, generation: Int64($0.generation)) }
    }

    var windowOnly: Self {
        Self(.init(windowRef: windowRef, windowAssignment: windowAssignment?.annotationAssignment))
    }

    var wire: PendingOutboundAnnotation.Record.Origin {
        .init(windowRef: windowRef, windowAssignment: windowAssignment?.annotationAssignment,
              paneRef: paneRef, paneAssignment: paneAssignment?.annotationAssignment)
    }
}
