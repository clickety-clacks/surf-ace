import Foundation

struct Enrollment: Codable, Equatable {
    let fleetId: String
    let installationId: String
}

struct PaneName: Codable, Equatable {
    let ref: String
    let paneId: String
    let paneLabel: Int
    let paneGeneration: Int
}

struct WindowName: Codable, Equatable {
    let ref: String
    let windowId: String
    let windowLabel: String
    let windowGeneration: Int
    var panes: [PaneName]
}

struct ObjectRef: Codable, Equatable {
    let ref: String
}

struct WindowInventory: Codable {
    let ref: String
    let panes: [ObjectRef]
}

struct Target: Codable, Equatable {
    let fleetId: String
    let installationId: String
    let windowId: String
    let windowGeneration: Int
    let paneId: String
    let paneGeneration: Int
}

struct Entry: Codable, Equatable {
    enum Kind: String, Codable { case url, pdf }
    let entryId: String
    let kind: Kind
    let url: URL?
}

struct Pane: Codable {
    var ref = UUID().uuidString
    var name: PaneName?
    var history: [Entry] = []
    var current: Int?
    var entry: Entry? { current.map { history[$0] } }
}

struct DisplayWindow: Codable {
    var ref = UUID().uuidString
    var name: WindowName?
    var panes = [Pane()]
}

struct CommandKey: Codable, Hashable {
    let controllerId: String
    let requestId: String
}

enum Outcome: String, Codable {
    case pending, committed, loaded, displayed, failed, superseded
    case notCommitted = "not_committed"
}

struct Result: Codable {
    var state: Outcome
    var message: String?
    var entryId: String?
    var history: [Entry]?
    var revision: Int?
    var width: Int?
    var height: Int?
}

struct CapturePlan: Codable {
    let paneRef: String
    let entryId: String?
}

struct Receipt: Codable {
    let target: Target
    var result: Result
    var capture: CapturePlan?
    var pngFile: String?
}

struct ParkedReleases: Codable {
    let enrollment: Enrollment
    let releases: [ObjectRef]
}

struct DisplayState: Codable {
    var revision = 1
    var confirmedRevision: Int?
    var ownershipHeld = false
    var enrollment: Enrollment?
    var location: URL?
    var hint: URL?
    var selected: String?
    var windows = [DisplayWindow()]
    var releases: [ObjectRef] = []
    var parkedReleases: [ParkedReleases] = []
    var receipts: [CommandKey: Receipt] = [:]

    var inventory: [WindowInventory] {
        windows.map { window in
            WindowInventory(ref: window.ref, panes: window.panes.map { ObjectRef(ref: $0.ref) })
        }
    }

    func indices(of target: Target) -> (Int, Int)? {
        guard enrollment == Enrollment(fleetId: target.fleetId, installationId: target.installationId),
              let window = windows.firstIndex(where: {
                  $0.name?.windowId == target.windowId && $0.name?.windowGeneration == target.windowGeneration
              }),
              let pane = windows[window].panes.firstIndex(where: {
                  $0.name?.paneId == target.paneId && $0.name?.paneGeneration == target.paneGeneration
              }) else { return nil }
        return (window, pane)
    }

    mutating func clearAssignments() {
        for index in windows.indices {
            windows[index].name = nil
            for pane in windows[index].panes.indices { windows[index].panes[pane].name = nil }
        }
    }

    mutating func move(to next: Enrollment?, at location: URL?) {
        if let enrollment, !releases.isEmpty {
            parkedReleases.append(ParkedReleases(enrollment: enrollment, releases: releases))
        }
        enrollment = next
        self.location = location
        ownershipHeld = false
        releases.removeAll()
        confirmedRevision = nil
        revision = 1
        clearAssignments()
    }

    mutating func advanceInventory() {
        if confirmedRevision == revision { releases.removeAll() }
        revision += 1
    }

    mutating func close(window: Int, pane: Int) {
        advanceInventory()
        let closedPane = windows[window].panes.remove(at: pane)
        releases.append(ObjectRef(ref: closedPane.ref))
        supersedeUnpainted(closedPane.entry?.entryId)
        if windows[window].panes.isEmpty {
            let closedWindow = windows.remove(at: window)
            releases.append(ObjectRef(ref: closedWindow.ref))
            if selected == closedWindow.ref { selected = windows.first?.ref }
        }
    }

    mutating func changeEntry(window: Int, pane: Int, _ edit: (inout Pane) -> Void) {
        let previous = windows[window].panes[pane].entry?.entryId
        edit(&windows[window].panes[pane])
        if previous != windows[window].panes[pane].entry?.entryId { supersedeUnpainted(previous) }
    }

    private mutating func supersedeUnpainted(_ entryId: String?) {
        guard let entryId else { return }
        for key in receipts.keys {
            guard receipts[key]?.result.entryId == entryId,
                  receipts[key]?.result.state == .committed else { continue }
            receipts[key]?.result.state = .superseded
        }
    }
}

struct StateStore {
    let root: URL

    init() {
        root = URL.applicationSupportDirectory.appendingPathComponent("OutboundDisplay", isDirectory: true)
    }

    private struct OwnershipStamp: Codable {
        let enrollment: Enrollment
        let revision: Int
    }

    private struct LocalOwnership: Codable {
        let enrollment: Enrollment
        let revision: Int
        var previous: OwnershipStamp?

        func revision(for enrollment: Enrollment) -> Int? {
            if self.enrollment == enrollment { return revision }
            return previous?.enrollment == enrollment ? previous?.revision : nil
        }
    }

    private var ownershipFile: URL { root.appendingPathComponent("local-ownership.json") }

    private func ownership() throws -> LocalOwnership? {
        do {
            return try JSONDecoder().decode(LocalOwnership.self, from: Data(contentsOf: ownershipFile))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
    }

    func ownershipRevision(for enrollment: Enrollment) throws -> Int? {
        try ownership()?.revision(for: enrollment)
    }

    func recordEnrollment(_ enrollment: Enrollment, revision: Int, replacing current: Enrollment?) throws {
        let existing = try ownership()
        // A crash before display.json is replaced must still recognize the current enrollment.
        let previous = current.flatMap { current in
            existing?.revision(for: current).map { OwnershipStamp(enrollment: current, revision: $0) }
        }
        try writeOwnership(LocalOwnership(enrollment: enrollment, revision: revision, previous: previous))
    }

    func reservePublication(_ enrollment: Enrollment, revision: Int) throws {
        let existing = try ownership()
        guard let ownedRevision = existing?.revision(for: enrollment) else {
            throw DemoError("Local enrollment ownership is unavailable")
        }
        guard revision >= ownedRevision else { throw DemoError("Local inventory was rolled back") }
        if existing?.enrollment == enrollment, existing?.revision == revision, existing?.previous == nil { return }
        try writeOwnership(LocalOwnership(enrollment: enrollment, revision: revision))
    }

    private func writeOwnership(_ value: LocalOwnership) throws {
        try JSONEncoder().encode(value).write(to: ownershipFile, options: .atomic)
        var excluded = URLResourceValues()
        excluded.isExcludedFromBackup = true
        var file = ownershipFile
        try file.setResourceValues(excluded)
    }

    private var stateFile: URL { root.appendingPathComponent("display.json") }

    func restore() throws -> DisplayState {
        do {
            return try JSONDecoder().decode(DisplayState.self, from: Data(contentsOf: stateFile))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            let initial = DisplayState()
            try save(initial)
            return initial
        }
    }

    func save(_ state: DisplayState) throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try JSONEncoder().encode(state).write(to: stateFile, options: .atomic)
    }

    func blob(_ name: String) -> URL { root.appendingPathComponent(name) }
}

struct DemoError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
