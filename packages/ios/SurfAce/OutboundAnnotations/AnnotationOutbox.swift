import CryptoKit
import Foundation

struct OutboundAnnotationCursor: Codable, Equatable, Sendable {
    var epoch: String
    var sequence: String
}

struct OutboundAnnotationPoint: Codable, Sendable {
    var x: Double
    var y: Double
}

struct OutboundAnnotationRect: Codable, Sendable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double
}

struct OutboundAnnotationViewport: Codable, Sendable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double
    var scale: Double
    var scrollOffset: OutboundAnnotationPoint
}

struct OutboundAnnotationStroke: Codable, Sendable {
    struct Sample: Codable, Sendable {
        var x: Double
        var y: Double
        var pressure: Double?
    }

    var strokeId: String
    var points: [Sample]
    var bbox: OutboundAnnotationRect
    var startedAt: Int64
    var endedAt: Int64
}

struct CompletedAnnotationFrame: Codable, Sendable {
    var entryId: String
    var presentationRevision: Int
    var frameId: String
    var contextKey: String
    var url: String?
    var openedAt: Int64
    var updatedAt: Int64
    var viewport: OutboundAnnotationViewport
    var strokes: [OutboundAnnotationStroke]
    var image: Data
}

struct OutboundAnnotationSource: Sendable {
    var fleetId: String?
    var windowRef: String
    var paneRef: String
    var windowId: String?
    var paneId: String?
}

struct AnnotationSourceOutcome: Sendable {
    var fleetId: String
    var windowRef: String
    var windowId: String
    var panes: [String: String]
}

struct ClosedAnnotationSource: Codable, Sendable {
    var windowRef: String
    var paneRefs: [String]
}

struct PendingOutboundAnnotation: Sendable {
    struct Record: Encodable, Sendable {
        struct Frame: Encodable, Sendable {
            struct Image: Encodable, Sendable {
                var transferId: String
                var byteLength: String
                var mediaType = "image/png"
                var sha256: String
            }

            var frameId: String
            var contextKey: String
            var url: String?
            var openedAt: Int64
            var updatedAt: Int64
            var viewport: OutboundAnnotationViewport
            var strokes: [OutboundAnnotationStroke]
            var image: Image
        }

        var sourceEpoch: String
        var windowId: String
        var paneId: String
        var entryId: String
        var sourceSequence: String
        var sourceEventId: String
        var kind = "frame_commit"
        var frame: Frame
    }

    var record: Record
    var bytes: Data
}

struct AnnotationOutboxState: Codable, Sendable {
    enum DeliveryState: Equatable {
        case saved
        case delivered(OutboundAnnotationCursor)
    }

    enum Failure: Error { case sequenceExhausted }

    private struct Pending: Codable, Sendable {
        var sourceEventId: String
        var sequence: String
        var paneRef: String
        var paneId: String?
        var frame: CompletedAnnotationFrame
    }

    private struct SourceWindow: Codable, Sendable {
        var fleetId: String?
        var windowRef: String
        var windowId: String?
        var sourceEpoch: String
        var nextSequence: Int64 = 1
        var pending: [Pending] = []
    }

    private var windows: [SourceWindow] = []
    private var delivered: [String: OutboundAnnotationCursor] = [:]

    mutating func bindFirstFleet(_ fleetId: String) {
        for index in windows.indices where windows[index].fleetId == nil {
            windows[index].fleetId = fleetId
        }
    }

    /// Mutate the caller's draft. The transaction must commit before sending the frame.
    mutating func stageDone(_ frame: CompletedAnnotationFrame, source: OutboundAnnotationSource) throws -> String {
        if let fleetId = source.fleetId { bindFirstFleet(fleetId) }
        let index: Int
        if let existing = windows.firstIndex(where: { $0.fleetId == source.fleetId && $0.windowRef == source.windowRef }) {
            index = existing
        } else {
            windows.append(SourceWindow(fleetId: source.fleetId, windowRef: source.windowRef, windowId: source.windowId,
                                        sourceEpoch: UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()))
            index = windows.count - 1
        }
        let sequence = windows[index].nextSequence
        guard sequence < Int64.max else { throw Failure.sequenceExhausted }
        let sourceEventId = UUID().uuidString.lowercased()
        if windows[index].windowId == nil { windows[index].windowId = source.windowId }
        windows[index].pending.append(Pending(sourceEventId: sourceEventId, sequence: String(sequence),
                                              paneRef: source.paneRef, paneId: source.paneId, frame: frame))
        windows[index].nextSequence += 1
        return sourceEventId
    }

    mutating func reconcileAssignments(_ outcomes: [AnnotationSourceOutcome]) {
        for outcome in outcomes {
            guard let index = windows.firstIndex(where: {
                $0.fleetId == outcome.fleetId && $0.windowRef == outcome.windowRef
            }) else { continue }
            if windows[index].windowId == nil { windows[index].windowId = outcome.windowId }
            guard windows[index].windowId == outcome.windowId else { continue }
            for pendingIndex in windows[index].pending.indices where windows[index].pending[pendingIndex].paneId == nil {
                let ref = windows[index].pending[pendingIndex].paneRef
                windows[index].pending[pendingIndex].paneId = outcome.panes[ref]
            }
        }
    }

    func unresolvedClosedSources(fleetId: String, isClosed: (String) -> Bool) -> [ClosedAnnotationSource] {
        windows.compactMap { window in
            guard window.fleetId == fleetId || window.fleetId == nil else { return nil }
            let windowClosed = isClosed(window.windowRef)
            let refs = window.pending.filter { (windowClosed || isClosed($0.paneRef)) &&
                (window.windowId == nil || $0.paneId == nil) }.map(\.paneRef)
            return refs.isEmpty ? nil : ClosedAnnotationSource(windowRef: window.windowRef, paneRefs: Array(Set(refs)).sorted())
        }
    }

    func nextPending(fleetId: String) -> PendingOutboundAnnotation? {
        for window in windows where window.fleetId == fleetId {
            guard let windowId = window.windowId, let pending = window.pending.first, let paneId = pending.paneId
            else { continue }
            let frame = pending.frame
            let image = PendingOutboundAnnotation.Record.Frame.Image(
                transferId: UUID().uuidString.lowercased(),
                byteLength: String(frame.image.count),
                sha256: SHA256.hash(data: frame.image).map { String(format: "%02x", $0) }.joined())
            return PendingOutboundAnnotation(record: .init(
                sourceEpoch: window.sourceEpoch, windowId: windowId, paneId: paneId, entryId: frame.entryId,
                sourceSequence: pending.sequence, sourceEventId: pending.sourceEventId,
                frame: .init(frameId: frame.frameId, contextKey: frame.contextKey, url: frame.url,
                             openedAt: frame.openedAt, updatedAt: frame.updatedAt, viewport: frame.viewport,
                             strokes: frame.strokes, image: image)),
                bytes: frame.image)
        }
        return nil
    }

    /// Commit this mutation only in response to the correlated durable service reply.
    mutating func recordAcceptance(fleetId: String, sourceEventId: String, cursor: OutboundAnnotationCursor) {
        guard let index = windows.firstIndex(where: {
            $0.fleetId == fleetId && $0.pending.first?.sourceEventId == sourceEventId
        }) else { return }
        windows[index].pending.removeFirst()
        delivered[sourceEventId] = cursor
    }

    func deliveryState(for sourceEventId: String) -> DeliveryState? {
        if let cursor = delivered[sourceEventId] { return .delivered(cursor) }
        if windows.contains(where: { $0.pending.contains(where: { $0.sourceEventId == sourceEventId }) }) { return .saved }
        return nil
    }
}
