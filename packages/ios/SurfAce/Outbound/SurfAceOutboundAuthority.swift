import Foundation
import CryptoKit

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
    // The local topology can be rekeyed by another fleet without changing this fleet’s refs.
    var localRefs: [String: String]?
    var announcement: SurfAceFleetInventory?
    var confirmedRevision: Int64?
    var presentationSession: String?
    var ownershipPending = false

    func wireRef(_ localRef: String) -> String { localRefs?[localRef] ?? localRef }

    func name(for localRef: String) -> SurfAceOutboundName? { names[wireRef(localRef)] }

    func hasSource(_ localRef: String) -> Bool {
        let ref = wireRef(localRef)
        return localRefs?[localRef] != nil || names[ref] != nil || announcement?.windows.contains {
            $0.ref == ref || $0.panes.contains { $0.ref == ref }
        } == true
    }

    mutating func retainRef(_ local: String) {
        setWireRef(wireRef(local), for: local)
    }

    mutating func setWireRef(_ wire: String, for local: String) {
        if localRefs == nil { localRefs = [:] }
        localRefs?[local] = wire
    }

    mutating func release(_ ref: String) {
        releases.append(SurfAceFleetRelease(ref: ref, assignment: names[ref]?.assignment))
    }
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
    // Private drafts are never included in Notes delivery or journal staging.
    var composerDrafts: [String: SurfAceComposerDraft]?
    var localNotes: [SurfAceLocalNote]?
    var noteMigrationArchive: [String: SurfAceLocklessJSON]?
    var noteMigrationOrder: [String]?
    var noteMigrationFailures: [String: String]?
    var journalCaptures: [String: SurfAceFleetFields]?
    var noteMigrationReceipts: [String: SurfAceFleetFields]?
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
        for id in composerDrafts?.keys.sorted() ?? [] where composerDrafts?[id]?.capture.fleetId == nil {
            composerDrafts?[id]?.capture.fleetId = fleetId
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
        for draft in (drawingDrafts ?? [:]).values where draft.fleetId == binding.fleetId {
            retainDrawingSource(draft)
        }
        for draft in (composerDrafts ?? [:]).values where draft.capture.fleetId == binding.fleetId {
            retainDrawingSource(draft.capture)
        }
        try repairUnsubmittedRefs(through: highestRef)
    }

    mutating func retainDrawingSource(_ draft: SurfAceOutboundDrawingDraft) {
        guard let fleetId = draft.fleetId, var member = memberships[fleetId] else { return }
        member.retainRef(draft.windowRef)
        member.retainRef(draft.paneRef)
        memberships[fleetId] = member
    }

    private mutating func repairUnsubmittedRefs(through highestRef: UInt64) throws {
        if highestRef >= nextRef {
            nextRef = highestRef + 1
            current?.ownershipPending = true
        }
        guard let member = current else { return }
        let collisions = (unsubmittedRefs ?? []).filter { ref in
            UInt64(member.wireRef(ref)).map { $0 <= highestRef } ?? false
                && member.names[member.wireRef(ref)] == nil
                && member.announcement?.windows.contains(where: {
                    $0.ref == member.wireRef(ref) || $0.panes.contains { $0.ref == member.wireRef(ref) }
                }) != true
        }.sorted(by: Self.refLess)
        guard !collisions.isEmpty else { return }
        try moveUnverifiedRefs(collisions.map { (local: $0, wire: member.wireRef($0)) }, rebindPending: true)
    }

    private mutating func preserveParkedRef(from previous: String, to next: String) {
        for fleet in memberships.keys {
            guard fleet != selectedFleet, var member = memberships[fleet], member.hasSource(previous) else { continue }
            member.setWireRef(member.wireRef(previous), for: next)
            member.localRefs?.removeValue(forKey: previous)
            memberships[fleet] = member
        }
        current?.localRefs?.removeValue(forKey: previous)
    }

    private mutating func moveUnverifiedRefs(_ refs: [(local: String, wire: String)], rebindPending: Bool = false) throws {
        var localMoves: [String: String] = [:]
        var wireMoves: [String: String] = [:]
        for (local, wire) in refs {
            let next = createRef()
            localMoves[local] = next
            wireMoves[wire] = next
            preserveParkedRef(from: local, to: next)
        }
        unsubmittedRefs?.subtract(localMoves.keys)
        if rebindPending && memberships.count == 1 {
            try editAnnotations { $0.rebindUnsubmittedRefs(wireMoves) }
        }

        for key in windows.keys.sorted() {
            guard let window = windows[key] else { continue }
            let panes = window.panes.mapValues { localMoves[$0] ?? $0 }
            windows[key] = SurfAceOutboundWindow(ref: localMoves[window.ref] ?? window.ref, panes: panes)
        }
        for key in drawingDrafts?.keys.sorted() ?? [] {
            guard var draft = drawingDrafts?.removeValue(forKey: key) else { continue }
            draft.windowRef = localMoves[draft.windowRef] ?? draft.windowRef
            draft.paneRef = localMoves[draft.paneRef] ?? draft.paneRef
            drawingDrafts?[draft.paneRef] = draft
        }
        for id in composerDrafts?.keys.sorted() ?? [] {
            guard var draft = composerDrafts?[id] else { continue }
            draft.capture.windowRef = localMoves[draft.capture.windowRef] ?? draft.capture.windowRef
            draft.capture.paneRef = localMoves[draft.capture.paneRef] ?? draft.capture.paneRef
            composerDrafts?[id] = draft
        }
        guard var member = current else { return }
        member.releases = member.releases.map { release in
            guard let replacement = wireMoves[release.ref] else { return release }
            return SurfAceFleetRelease(ref: replacement, assignment: nil)
        }
        for ref in wireMoves.keys { member.names.removeValue(forKey: ref) }
        var aliases = (member.annotationRefMoves ?? [:]).mapValues { wireMoves[$0] ?? $0 }
        aliases.merge(wireMoves) { _, new in new }
        member.annotationRefMoves = aliases
        member.announcement = nil
        member.ownershipPending = true
        current = member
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
            try moveUnverifiedRefs([(local: member.localRefs?.first(where: { $0.value == ref })?.key ?? ref, wire: ref)])
            if let updated = current { member = updated }
        } else if refusal.code == "retired_ref" && details["retiredRefs"] == nil,
                  let ref = details["ref"]?.fleetString {
            // A ref-only refusal does not establish which local object owned that ref.
            guard member.releases.contains(where: { $0.ref == ref }) else { return false }
            try moveUnverifiedRefs([(local: ref, wire: ref)])
            if let updated = current { member = updated }
        } else if refusal.code == "retired_ref" || refusal.code == "stale_inventory" ||
                    (refusal.code == "invalid_inventory" && authoritativeRevision != nil) {
            let retired = Set(details["retiredRefs"]?.fleetArray?.compactMap(\.fleetString) ?? [])
            guard authoritativeRevision != nil || !retired.isEmpty else { return false }
            for key in windows.keys.sorted() {
                guard var window = windows[key] else { continue }
                let oldWindow = member.wireRef(window.ref)
                if retired.contains(oldWindow) {
                    var panes: [String: String] = [:]
                    current?.release(oldWindow)
                    let windowRef = createRef()
                    preserveParkedRef(from: window.ref, to: windowRef)
                    for (lineage, previous) in window.panes.sorted(by: { $0.key < $1.key }) {
                        let oldPane = member.wireRef(previous)
                        // A terminal child keeps its journal origin under its historical parent.
                        let unused = highestRef.flatMap { highest in UInt64(oldPane).map { $0 > highest } } ?? false
                        if retired.contains(oldPane) || unused { current?.release(oldPane) }
                        let preservesAssignment = !retired.contains(oldPane) && member.names[oldPane] != nil
                        let next = preservesAssignment ? previous : createRef()
                        if next != previous { preserveParkedRef(from: previous, to: next) }
                        panes[lineage] = next
                        moveDraft(from: previous, to: next, in: windowRef)
                    }
                    window = SurfAceOutboundWindow(ref: windowRef, panes: panes)
                } else {
                    for (lineage, previous) in window.panes.sorted(by: { $0.key < $1.key }) {
                        let oldPane = member.wireRef(previous)
                        guard retired.contains(oldPane) else { continue }
                        current?.release(oldPane)
                        let next = createRef()
                        preserveParkedRef(from: previous, to: next)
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
        if var draft = drawingDrafts?.removeValue(forKey: previous) {
            draft.windowRef = window
            draft.paneRef = next
            drawingDrafts?[next] = draft
        }
        for id in composerDrafts?.keys.sorted() ?? [] where composerDrafts?[id]?.capture.paneRef == previous {
            composerDrafts?[id]?.capture.windowRef = window
            composerDrafts?[id]?.capture.paneRef = next
        }
    }

    mutating func reconcileWindows(_ live: [String: SurfAceLocklessSurfaceMaterial]) throws {
        let before = windows
        for id in windows.keys.sorted() where live[id] == nil {
            guard let removed = windows.removeValue(forKey: id) else { continue }
            // Explicit terminal refs also cover sources that closed before their first claim.
            for pane in removed.panes.values.sorted() { retire(pane) }
            let origins = Set(memberships.values.map { $0.wireRef(removed.ref) }).union([removed.ref])
            retire(removed.ref)
            if annotationMaterial != nil {
                try editAnnotations { outbox in
                    for ref in origins.sorted() { outbox.finalizeWindow(windowRef: ref) }
                }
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
        current?.setWireRef(ref, for: ref)
        return ref
    }

    private mutating func retire(_ ref: String) {
        if current == nil {
            unboundReleases.append(SurfAceFleetRelease(ref: ref, assignment: nil))
        }
        for fleet in memberships.keys {
            guard var member = memberships[fleet], fleet == selectedFleet || member.hasSource(ref) else { continue }
            member.release(member.wireRef(ref))
            member.localRefs?.removeValue(forKey: ref)
            memberships[fleet] = member
        }
    }

    mutating func announcement() throws -> SurfAceFleetInventory {
        guard var member = current else { throw SurfAceFleetError("offline", "Display has no saved enrollment") }
        if let snapshot = member.announcement, snapshot.revision == inventoryRevision { return snapshot }
        // Persist the projected offer before sending it, including claims with no reply or drawing.
        for window in windows.values {
            member.retainRef(window.ref)
            for ref in window.panes.values { member.retainRef(ref) }
        }
        let snapshot = SurfAceFleetInventory(
            revision: inventoryRevision,
            windows: windows.values.sorted { Self.refLess($0.ref, $1.ref) }.map { window in
                SurfAceFleetWindowClaim(
                    ref: member.wireRef(window.ref),
                    assignment: member.name(for: window.ref)?.assignment,
                    panes: window.panes.values.sorted(by: Self.refLess).map {
                        SurfAceFleetRelease(ref: member.wireRef($0), assignment: member.name(for: $0)?.assignment)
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
        let live = Set(windows.values.flatMap { [$0.ref] + Array($0.panes.values) }.map(member.wireRef))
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
            let windowRef = member.wireRef(window.ref)
            guard let windowName = member.names[windowRef] else { continue }
            var panes: [String: OutboundAnnotationAssignment] = [:]
            for ref in window.panes.values.map(member.wireRef) {
                guard let name = member.names[ref] else { continue }
                panes[ref] = name.assignment.annotationAssignment
                for (old, destination) in aliases where destination == ref { panes[old] = name.assignment.annotationAssignment }
            }
            for origin in [windowRef] + aliases.filter({ $0.value == windowRef }).map(\.key) {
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
        for (key, window) in windows where member.name(for: window.ref)?.assignment == windowID {
            guard let surface = live[key] else { continue }
            for pane in surface.panes.values {
                if let ref = window.panes[pane.paneLineageId], member.name(for: ref)?.assignment == paneID {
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
    var notesContext: SurfAceFleetFields?
    var conversationRef: String?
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
        let wireWindow = member?.wireRef(windowRef) ?? windowRef
        let wirePane = member?.wireRef(paneRef) ?? paneRef
        return OutboundAnnotationSource(fleetId: fleetId, windowRef: wireWindow, paneRef: wirePane,
                                        windowAssignment: assignment(wireWindow), paneAssignment: assignment(wirePane))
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
        let frozen = Dictionary(uniqueKeysWithValues: self.strokes.map { ($0.strokeId, $0) })
        return OutboundAnnotationLiveDelta(formatVersion: 1, coordinateSpace: "viewport-points",
                                    presentationRevision: presentationRevision, conversationRef: conversationRef, entryId: entryId, frameId: frameId, viewport: try wireViewport(),
                                    strokes: wireStrokes(strokes.compactMap { frozen[$0.strokeId] }), sourceTimestamp: date)
    }

    func completed() throws -> CompletedAnnotationFrame {
        var frame = CompletedAnnotationFrame(
            notesContext: notesContext, formatVersion: 1, coordinateSpace: "viewport-points", conversationRef: conversationRef,
            entryId: entryId, presentationRevision: presentationRevision, frameId: frameId,
            contextKey: url ?? entryId, url: url, openedAt: openedAt, updatedAt: updatedAt,
            viewport: try wireViewport(), strokes: wireStrokes(strokes), image: image
        )
        try frame.prepareImages()
        return frame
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

struct SurfAceComposerContents: Codable, Equatable, Sendable {
    var text = ""
    var strokes: [SurfAceAnnotationFrameStroke] = []
}

struct SurfAceComposerDraft: Codable, Equatable, Sendable, Identifiable {
    let id: String
    var editGeneration: Int64?
    var noteId: String
    var revisionId: String
    var parentRevisionId: String?
    var viewId: String
    var capture: SurfAceOutboundDrawingDraft
    var origin: SurfAceFleetFields
    var baseRevision: SurfAceFleetFields?
    var baseAssets: [String: Data]?
    var contents = SurfAceComposerContents()
    var undo: [SurfAceComposerContents] = []
    var blank = false

    var title: String { contents.text.isEmpty ? (blank ? "Blank sheet" : "Captured view") : String(contents.text.prefix(80)) }
}

// Kept in installation custody, independently of pane history and journal staging.
struct SurfAceLocalNote: Codable, Equatable, Sendable {
    var localId: String?
    var migration: SurfAceLocklessJSON?
    var legacyReference: SurfAceFleetFields?
    var remoteVerified: Bool?
    var originalRevision: SurfAceFleetFields?
    var savePrepared: Bool?
    var saveJournalSource: SurfAceFleetFields?
    var journalLinked: Bool?
    var sourceKey: String
    var fingerprint: String?
    var fleetId: String?
    var revision: SurfAceFleetFields
    var assets: [String: Data]
    var requestViewId: String?
    var requestId: String?
    var saveReceipt: SurfAceFleetFields?
    var sendReceipt: SurfAceFleetFields?
    var history: SurfAceFleetFields?
    var failure: String?

    var noteId: String { revision["noteId"]?.fleetString ?? "" }
    var revisionId: String { revision["revisionId"]?.fleetString ?? "" }
    var viewId: String? { requestViewId ?? revision["views"]?.fleetArray?.first?.fleetObject?["viewId"]?.fleetString }
    var status: String {
        if let failure { return "Saved on device · \(failure) · Retry" }
        let requests = history?["requests"]?.fleetArray?.compactMap(\.fleetObject) ?? []
        let request = requests.first { $0["requestId"]?.fleetString == requestId }
        switch request?["status"]?.fleetString {
        case "answered": return "Answered"
        case "accepted": return "Accepted by agent"
        default: break
        }
        if sendReceipt != nil { return request?["unassigned"] == .bool(true) ? "Sent · Unassigned" : "Sent · Waiting for agent" }
        if saveReceipt != nil || remoteVerified == true { return requestId == nil ? "Saved in fleet" : "Saved in fleet · Send pending" }
        return requestId == nil ? "Saved on device · Fleet sync pending" : "Saved on device · Send pending"
    }
    var replies: [String] {
        history?["replies"]?.fleetArray?.compactMap { $0.fleetObject?["text"]?.fleetString } ?? []
    }
}

extension SurfAceOutboundState {
    mutating func saveNote(_ frame: CompletedAnnotationFrame, source: OutboundAnnotationSource,
                           origin: SurfAceFleetFields = [:], send: Bool = false) throws {
        let key = "\(source.windowRef)/\(source.paneRef)/\(frame.frameId)"
        var notes = localNotes ?? []
        var frozen = try SurfAceLocklessJSON.fleetEncode(frame).fleetObject ?? [:]
        frozen.removeValue(forKey: "updatedAt")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let fingerprint = SHA256.hash(data: try encoder.encode(frozen)).map { String(format: "%02x", $0) }.joined()
        let previousIndex = notes.lastIndex { note in
            note.sourceKey == key || note.revision["views"]?.fleetArray?.first?.fleetObject?["origin"]?.fleetObject?["frameId"]?.fleetString == frame.frameId
        }
        let previous = previousIndex.map { notes[$0] }
        if let index = notes.firstIndex(where: { $0.fingerprint == fingerprint &&
            ($0.sourceKey == key || $0.revision["views"]?.fleetArray?.first?.fleetObject?["origin"]?.fleetObject?["frameId"]?.fleetString == frame.frameId) }) {
            if send {
                let requestId = notes[index].requestId ?? UUID().uuidString.lowercased()
                notes[index].requestId = requestId
            }
            localNotes = notes
            return
        }
        guard let encoded = frame.markedPreview, let preview = Data(base64Encoded: encoded) else {
            throw SurfAceFleetError("preview_unavailable", "Drawing retained locally; marked preview unavailable for Notes")
        }
        var assets: [String: Data] = [:]
        func asset(_ bytes: Data) -> SurfAceLocklessJSON {
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            assets[hash] = bytes
            return .object(["sha256": .string(hash), "byteLength": .string(String(bytes.count)), "mediaType": .string("image/png")])
        }
        var original = origin
        original["windowRef"] = .string(source.windowRef)
        original["paneRef"] = .string(source.paneRef)
        original["entryId"] = .string(frame.entryId)
        original["frameId"] = .string(frame.frameId)
        if let assignment = source.windowAssignment { original["windowAssignment"] = try .fleetEncode(assignment) }
        if let assignment = source.paneAssignment { original["paneAssignment"] = try .fleetEncode(assignment) }
        var context = frame.notesContext ?? [:]
        context["contextKey"] = .string(frame.contextKey)
        context["openedAt"] = .integer(frame.openedAt)
        if let url = frame.url { context["url"] = .string(url) }
        var view: SurfAceFleetFields = ["viewId": .string(UUID().uuidString.lowercased()), "formatVersion": .integer(1),
            "coordinateSpace": .string("viewport-points"), "viewport": try .fleetEncode(frame.viewport),
            "presentationRevision": .integer(Int64(frame.presentationRevision)), "strokes": try .fleetEncode(frame.strokes),
            "cleanImage": asset(frame.image), "markedPreview": asset(preview), "origin": .object(original), "context": .object(context)]
        if let conversation = frame.conversationRef { view["conversationRef"] = .string(conversation) }
        notes.append(SurfAceLocalNote(localId: UUID().uuidString.lowercased(), savePrepared: false, sourceKey: key, fingerprint: fingerprint, fleetId: previous?.fleetId ?? source.fleetId,
            revision: ["noteId": .string(previous?.noteId ?? UUID().uuidString.lowercased()), "revisionId": .string(UUID().uuidString.lowercased()),
                "parentRevisionId": previous.map { .string($0.revisionId) } ?? .null, "savedAt": .integer(frame.updatedAt), "views": .array([.object(view)])],
            assets: assets, requestId: send ? UUID().uuidString.lowercased() : nil))
        localNotes = notes
    }
}

struct SurfAceNoteMigration: Codable, Sendable {
    var frame: CompletedAnnotationFrame
    var fleetId: String?
    var windowRef: String
    var paneRef: String
    var windowAssignment: OutboundAnnotationAssignment?
    var paneAssignment: OutboundAnnotationAssignment?
    var identity: [String: String]

    var source: OutboundAnnotationSource {
        .init(fleetId: fleetId, windowRef: windowRef, paneRef: paneRef,
              windowAssignment: windowAssignment, paneAssignment: paneAssignment)
    }
}

extension SurfAceOutboundState {
    mutating func archivePendingNotes() throws {
        var archived = noteMigrationArchive ?? [:]
        var order = noteMigrationOrder ?? []
        for (frame, source, identity) in annotationOutbox.notesMigrationFrames() {
            guard let event = identity["sourceEventId"], archived[event] == nil else { continue }
            order.append(event)
            archived[event] = try .fleetEncode(SurfAceNoteMigration(frame: frame, fleetId: source.fleetId,
                windowRef: source.windowRef, paneRef: source.paneRef, windowAssignment: source.windowAssignment,
                paneAssignment: source.paneAssignment, identity: identity))
        }
        noteMigrationArchive = archived
        noteMigrationOrder = order
    }
}


extension SurfAceOutboundState {
    mutating func materializePendingNotes() throws {
        try self.archivePendingNotes()
        for event in self.noteMigrationOrder ?? [] {
            guard let raw = self.noteMigrationArchive?[event] else { continue }
            do {
                let migration = try raw.fleetDecode(SurfAceNoteMigration.self)
                try self.stageLegacyNote(migration)
                self.noteMigrationFailures?.removeValue(forKey: event)
            } catch {
                var failures = self.noteMigrationFailures ?? [:]
                failures[event] = error.localizedDescription
                self.noteMigrationFailures = failures
            }
        }
    }
}

extension SurfAceOutboundState {
    mutating func stageLegacyNote(_ migration: SurfAceNoteMigration) throws {
        let frame = migration.frame
        let event = migration.identity["sourceEventId"]
        let key = "\(migration.windowRef)/\(migration.paneRef)/" + (event.map { $0 + "/" } ?? "") + frame.frameId
        if localNotes?.contains(where: { note in
            guard let event else { return note.sourceKey == key }
            let old = try? note.migration?.fleetDecode(SurfAceNoteMigration.self)
            return old?.identity["sourceEventId"] == event ||
                note.revision["views"]?.fleetArray?.first?.fleetObject?["origin"]?.fleetObject?["sourceEventId"]?.fleetString == event
        }) == true { return }
        var assets: [String: Data] = [:]
        func asset(_ bytes: Data) -> SurfAceLocklessJSON {
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            assets[hash] = bytes
            return .object(["sha256": .string(hash), "byteLength": .string(String(bytes.count)), "mediaType": .string("image/png")])
        }
        let clean = asset(frame.image)
        var raw = try SurfAceLocklessJSON.fleetEncode(frame).fleetObject ?? [:]
        raw["image"] = clean
        var record = migration.identity.mapValues(SurfAceLocklessJSON.string)
        record["frame"] = .object(raw)
        record["localOriginal"] = try .fleetEncode(frame)
        record["kind"] = .string("frame_commit")
        record["entryId"] = .string(frame.entryId)
        record["source"] = .object(["windowRef": .string(migration.windowRef), "paneRef": .string(migration.paneRef)])
        var legacy: SurfAceFleetFields = ["record": .object(record), "cleanImage": clean,
            "windowId": migration.windowAssignment.map { .string($0.id) } ?? .null,
            "paneId": migration.paneAssignment.map { .string($0.id) } ?? .null]
        if let conversation = frame.conversationRef { legacy["conversationRef"] = .string(conversation) }
        var views: [SurfAceLocklessJSON] = []
        if frame.formatVersion == 1, frame.coordinateSpace == "viewport-points",
           let encoded = frame.markedPreview, let preview = Data(base64Encoded: encoded) {
            var context = frame.notesContext ?? [:]
            context["contextKey"] = .string(frame.contextKey)
            if let url = frame.url { context["url"] = .string(url) }
            var origin = migration.identity.mapValues(SurfAceLocklessJSON.string)
            origin["entryId"] = .string(frame.entryId)
            origin["frameId"] = .string(frame.frameId)
            var view: SurfAceFleetFields = ["viewId": .string(frame.frameId), "formatVersion": .integer(1),
                "coordinateSpace": .string("viewport-points"), "viewport": try .fleetEncode(frame.viewport),
                "presentationRevision": .integer(Int64(frame.presentationRevision)), "cleanImage": clean,
                "markedPreview": asset(preview), "strokes": try .fleetEncode(frame.strokes),
                "context": .object(context), "origin": .object(origin)]
            if let conversation = frame.conversationRef { view["conversationRef"] = .string(conversation) }
            views = [.object(view)]
        }
        let id = UUID().uuidString.lowercased()
        var notes = localNotes ?? []
        notes.append(SurfAceLocalNote(localId: UUID().uuidString.lowercased(), migration: try .fleetEncode(migration),
            savePrepared: false, sourceKey: key, fleetId: migration.fleetId,
            revision: ["noteId": .string(id), "revisionId": .string(id), "parentRevisionId": .null,
                "savedAt": .integer(frame.updatedAt), "views": .array(views), "legacy": .object(legacy)], assets: assets))
        localNotes = notes
    }
}
