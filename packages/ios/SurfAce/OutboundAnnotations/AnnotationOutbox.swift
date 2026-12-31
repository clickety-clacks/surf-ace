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

struct OutboundAnnotationLiveDelta: Codable, Sendable {
    var formatVersion: Int?
    var coordinateSpace: String?
    var presentationRevision: Int?
    var conversationRef: String?
    var entryId: String
    var frameId: String
    var viewport: OutboundAnnotationViewport
    var strokes: [OutboundAnnotationStroke]
    var sourceTimestamp: String
}

struct CompletedAnnotationFrame: Codable, Sendable {
    var notesContext: SurfAceFleetFields?
    var formatVersion: Int?
    var coordinateSpace: String?
    var conversationRef: String?
    var markedPreview: String?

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

struct OutboundAnnotationAssignment: Codable, Sendable {
    var id: String
    var generation: Int
}

struct OutboundAnnotationSource: Sendable {
    var fleetId: String?
    var windowRef: String
    var paneRef: String
    var windowAssignment: OutboundAnnotationAssignment?
    var paneAssignment: OutboundAnnotationAssignment?
}

struct AnnotationSourceOutcome: Sendable {
    var fleetId: String
    var windowRef: String
    var windowAssignment: OutboundAnnotationAssignment
    var panes: [String: OutboundAnnotationAssignment]
}

enum OutboundAnnotationRecordRejected: String, Error {
    case recordTooLarge = "annotation_record_too_large"
    case contextImageInvalid = "annotation_context_image_invalid"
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

            var formatVersion: Int?
            var coordinateSpace: String?
            var presentationRevision: Int?
            var conversationRef: String?
            var markedPreview: String?
            var frameId: String
            var contextKey: String
            var url: String?
            var openedAt: Int64
            var updatedAt: Int64
            var viewport: OutboundAnnotationViewport
            var strokes: [OutboundAnnotationStroke]
            var image: Image
        }

        struct Origin: Encodable, Sendable {
            var windowRef: String
            var windowAssignment: OutboundAnnotationAssignment?
            var paneRef: String?
            var paneAssignment: OutboundAnnotationAssignment?

            private enum CodingKeys: String, CodingKey {
                case windowRef, windowAssignment, paneRef, paneAssignment
            }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(windowRef, forKey: .windowRef)
                try container.encode(windowAssignment, forKey: .windowAssignment)
                if let paneRef {
                    try container.encode(paneRef, forKey: .paneRef)
                    try container.encode(paneAssignment, forKey: .paneAssignment)
                }
            }
        }

        var formatVersion: Int?
        var coordinateSpace: String?
        var presentationRevision: Int?
        var conversationRef: String?
        var sourceEpoch: String
        var source: Origin
        var entryId: String?
        var sourceSequence: String
        var sourceEventId: String
        var kind: String
        var frame: Frame?
        var frameId: String?
        var viewport: OutboundAnnotationViewport?
        var strokes: [OutboundAnnotationStroke]?
        var sourceTimestamp: String?
        var lostFromSequence: String?
        var lostThroughSequence: String?
        var reason: String?
    }

    var record: Record
    var bytes: Data?
}

struct AnnotationOutboxState: Codable, Sendable {
    enum DeliveryState: Equatable {
        case saved
        case delivered(OutboundAnnotationCursor)
        case unavailable(reason: String, errorCode: String?, cursor: OutboundAnnotationCursor?)
    }

    enum Failure: Error { case sequenceExhausted, sourceClosed }

    private enum Attribution: Codable, Sendable {
        case assigned(OutboundAnnotationAssignment)
        case retired

        var assignment: OutboundAnnotationAssignment? {
            if case let .assigned(value) = self { return value }
            return nil
        }
    }

    private struct Gap: Codable, Sendable {
        var sourceEventId: String
        var from: String
        var through: String
        var reason: String
        var errorCode: String?
    }

    private struct Pending: Codable, Sendable {
        var sourceEventId: String
        var sequence: String
        var paneRef: String?
        var paneAttribution: Attribution?
        var frame: CompletedAnnotationFrame?
        var delta: OutboundAnnotationLiveDelta?
        var gap: Gap?
        var deferred: Bool?
    }

    private struct Receipt: Codable, Sendable {
        var sourceEventId: String
        var cursor: OutboundAnnotationCursor
        var gap: Gap?
    }

    private struct SourceWindow: Codable, Sendable {
        var fleetId: String?
        var windowRef: String
        var windowAttribution: Attribution?
        var sourceEpoch: String
        var nextSequence: Int64 = 1
        var pending: [Pending] = []
        var finalized = false
        var trailingGap: Gap?
        var receipts: [Receipt] = []
    }

    private static let publisherBytes = 67_108_864
    private static let publisherRecords = 256
    private static let gapReserveBytes = 2 * 8_192
    private static let maxImageBytes = 10_485_760
    private static let maxRecordBytes = 16_777_216
    private static let receiptHistory = 64
    // Reserve the serialized allocation shape for unresolved local references.
    private static let fleetReservation = "00000000-0000-0000-0000-000000000000"
    private static let windowReservation = OutboundAnnotationAssignment(id: "w9223372036854775807", generation: Int.max)
    private static let paneReservation = OutboundAnnotationAssignment(id: "p9223372036854775807", generation: Int.max)

    private var windows: [SourceWindow] = []

    /// Apply allocator replacements for creation refs that have never been submitted.
    /// Call within the transaction that replaces those refs in the local inventory.
    mutating func rebindUnsubmittedRefs(_ replacements: [String: String]) {
        for index in windows.indices {
            if windows[index].windowAttribution == nil,
               let replacement = replacements[windows[index].windowRef] {
                windows[index].windowRef = replacement
            }
            for pendingIndex in windows[index].pending.indices
                where windows[index].pending[pendingIndex].paneAttribution == nil {
                if let ref = windows[index].pending[pendingIndex].paneRef,
                   let replacement = replacements[ref] {
                    windows[index].pending[pendingIndex].paneRef = replacement
                }
            }
        }
    }

    mutating func bindFirstFleet(_ fleetId: String) {
        for index in windows.indices where windows[index].fleetId == nil {
            windows[index].fleetId = fleetId
        }
    }

    /// The caller commits the completed drawing and this draft before sending.
    mutating func stageDone(_ frame: CompletedAnnotationFrame, source: OutboundAnnotationSource) throws -> String {
        if frame.formatVersion != 1 { return try stage(frame: frame, delta: nil, source: source) }
        var candidate = self
        let eventId = try candidate.stage(frame: frame, delta: nil, source: source)
        self = candidate
        return eventId
    }

    /// Stage only the incremental payload supplied by the existing drawing flush.
    mutating func stageLiveDelta(_ delta: OutboundAnnotationLiveDelta, source: OutboundAnnotationSource) throws -> String {
        try stage(frame: nil, delta: delta, source: source)
    }

    private mutating func stage(
        frame: CompletedAnnotationFrame?, delta: OutboundAnnotationLiveDelta?, source: OutboundAnnotationSource
    ) throws -> String {
        if let fleetId = source.fleetId { bindFirstFleet(fleetId) }
        let index: Int
        if let existing = windows.firstIndex(where: { $0.fleetId == source.fleetId && $0.windowRef == source.windowRef }) {
            index = existing
        } else {
            windows.append(SourceWindow(fleetId: source.fleetId, windowRef: source.windowRef, windowAttribution: source.windowAssignment.map(Attribution.assigned),
                                        sourceEpoch: UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()))
            index = windows.count - 1
        }
        guard !windows[index].finalized else { throw Failure.sourceClosed }
        let sequence = windows[index].nextSequence
        guard sequence < Int64.max else { throw Failure.sequenceExhausted }
        let sourceEventId = UUID().uuidString.lowercased()
        if windows[index].windowAttribution == nil {
            windows[index].windowAttribution = source.windowAssignment.map(Attribution.assigned)
        }
        windows[index].nextSequence += 1
        let sourceSequence = String(sequence)
        let pending = Pending(sourceEventId: sourceEventId, sequence: sourceSequence, paneRef: source.paneRef,
                              paneAttribution: source.paneAssignment.map(Attribution.assigned), frame: frame, delta: delta)
        let completed = frame?.formatVersion == 1
        if completed, try Self.fitsRecord(pending, window: windows[index]) == false {
            throw NSError(domain: "Drawing", code: 3, userInfo: [NSLocalizedDescriptionKey:
                "Drawing exceeds the transfer record size; work retained for retry"])
        }
        if windows[index].trailingGap == nil && !windows[index].pending.contains(where: { $0.gap != nil || $0.deferred == true }),
           windows[index].pending.count < Self.publisherRecords - 1,
           try Self.fitsRecord(pending, window: windows[index]) {
            windows[index].pending.append(pending)
            if try Self.reservedPublisherBytes(windows[index]) <= Self.publisherBytes { return sourceEventId }
            windows[index].pending.removeLast()
        }
        if completed {
            if let gap = windows[index].trailingGap {
                windows[index].pending.append(Pending(sourceEventId: gap.sourceEventId, sequence: gap.through,
                                                      gap: gap, deferred: true))
                windows[index].trailingGap = nil
            }
            var retained = pending
            retained.deferred = true
            windows[index].pending.append(retained)
            return sourceEventId
        }
        if windows[index].trailingGap == nil {
            windows[index].trailingGap = Gap(sourceEventId: sourceEventId, from: sourceSequence, through: sourceSequence,
                                              reason: "source_retention_overflow")
        }
        windows[index].trailingGap!.through = sourceSequence
        return windows[index].trailingGap!.sourceEventId
    }

    mutating func reconcileAssignments(_ outcomes: [AnnotationSourceOutcome]) {
        for outcome in outcomes {
            guard let index = windows.firstIndex(where: {
                $0.fleetId == outcome.fleetId && $0.windowRef == outcome.windowRef
            }) else { continue }
            if windows[index].windowAttribution == nil {
                windows[index].windowAttribution = .assigned(outcome.windowAssignment)
            }
            for pendingIndex in windows[index].pending.indices
                where windows[index].pending[pendingIndex].paneAttribution == nil {
                guard let ref = windows[index].pending[pendingIndex].paneRef else { continue }
                windows[index].pending[pendingIndex].paneAttribution = outcome.panes[ref].map(Attribution.assigned)
            }
        }
    }

    /// A matching durable release resolves an unknown assignment without allocating an ID.
    mutating func reconcileReleases(fleetId: String, releasedRefs: [String]) {
        let released = Set(releasedRefs)
        for index in windows.indices where windows[index].fleetId == fleetId {
            let windowClosed = released.contains(windows[index].windowRef)
            if windowClosed {
                windows[index].finalized = true
                if windows[index].windowAttribution == nil { windows[index].windowAttribution = .retired }
            }
            for pendingIndex in windows[index].pending.indices
                where windows[index].pending[pendingIndex].paneAttribution == nil {
                guard let ref = windows[index].pending[pendingIndex].paneRef else { continue }
                if windowClosed || released.contains(ref) {
                    windows[index].pending[pendingIndex].paneAttribution = .retired
                }
            }
        }
        removeDrainedWindows()
    }

    mutating func finalizeWindow(windowRef: String) {
        for index in windows.indices where windows[index].windowRef == windowRef {
            windows[index].finalized = true
        }
        removeDrainedWindows()
    }

    private mutating func removeDrainedWindows() {
        windows.removeAll { $0.finalized && $0.pending.isEmpty && $0.trailingGap == nil }
    }

    private static func frameRecord(
        _ frame: CompletedAnnotationFrame, pending: Pending, window: SourceWindow, transferId: String
    ) -> PendingOutboundAnnotation.Record {
        let image = PendingOutboundAnnotation.Record.Frame.Image(
            transferId: transferId, byteLength: String(frame.image.count),
            sha256: SHA256.hash(data: frame.image).map { String(format: "%02x", $0) }.joined())
        return .init(sourceEpoch: window.sourceEpoch,
                     source: .init(windowRef: window.windowRef, windowAssignment: window.windowAttribution?.assignment,
                                   paneRef: pending.paneRef, paneAssignment: pending.paneAttribution?.assignment),
                     entryId: frame.entryId, sourceSequence: pending.sequence, sourceEventId: pending.sourceEventId,
                     kind: "frame_commit",
                     frame: .init(formatVersion: frame.formatVersion, coordinateSpace: frame.coordinateSpace,
                                  presentationRevision: frame.formatVersion == 1 ? frame.presentationRevision : nil, conversationRef: frame.conversationRef,
                                  markedPreview: frame.markedPreview, frameId: frame.frameId, contextKey: frame.contextKey, url: frame.url,
                                  openedAt: frame.openedAt, updatedAt: frame.updatedAt, viewport: frame.viewport,
                                  strokes: frame.strokes, image: image))
    }

    private static func liveRecord(
        _ delta: OutboundAnnotationLiveDelta, pending: Pending, window: SourceWindow
    ) -> PendingOutboundAnnotation.Record {
        .init(formatVersion: delta.formatVersion, coordinateSpace: delta.coordinateSpace,
              presentationRevision: delta.presentationRevision, conversationRef: delta.conversationRef,
              sourceEpoch: window.sourceEpoch,
              source: .init(windowRef: window.windowRef, windowAssignment: window.windowAttribution?.assignment,
                            paneRef: pending.paneRef, paneAssignment: pending.paneAttribution?.assignment),
              entryId: delta.entryId, sourceSequence: pending.sequence, sourceEventId: pending.sourceEventId,
              kind: "live_delta", frameId: delta.frameId, viewport: delta.viewport,
              strokes: delta.strokes, sourceTimestamp: delta.sourceTimestamp)
    }

    private static func reservedWindow(_ window: SourceWindow) -> SourceWindow {
        var reserved = window
        if reserved.fleetId == nil { reserved.fleetId = fleetReservation }
        if reserved.windowAttribution == nil { reserved.windowAttribution = .assigned(windowReservation) }
        return reserved
    }

    private static func reservedPane(_ pending: Pending) -> Pending {
        var reserved = pending
        if reserved.paneRef != nil && reserved.paneAttribution == nil {
            reserved.paneAttribution = .assigned(paneReservation)
        }
        return reserved
    }

    private static func reservedPublisherBytes(_ window: SourceWindow) throws -> Int {
        var reserved = reservedWindow(window)
        reserved.pending = reserved.pending.map(reservedPane)
        return try JSONEncoder().encode(reserved).count + gapReserveBytes
    }

    private static func fitsRecord(_ pending: Pending, window: SourceWindow) throws -> Bool {
        let reserved = reservedPane(pending)
        let window = reservedWindow(window)
        if let delta = pending.delta {
            return try JSONEncoder().encode(liveRecord(delta, pending: reserved, window: window)).count <= maxRecordBytes
        }
        guard let frame = pending.frame, frame.image.count <= maxImageBytes else { return false }
        let record = frameRecord(frame, pending: reserved, window: window, transferId: fleetReservation)
        return try JSONEncoder().encode(record).count + frame.image.count <= maxRecordBytes
    }

    private static func canSeal(_ window: SourceWindow, fleetId: String) -> Bool {
        window.fleetId == fleetId && window.windowAttribution != nil &&
            window.trailingGap != nil && !window.pending.contains(where: { $0.gap != nil })
    }

    func hasSealableGap(fleetId: String) -> Bool {
        windows.contains { Self.canSeal($0, fleetId: fleetId) }
    }

    /// Seal the coalesced gap in the caller's durable edit before sending.
    mutating func sealGaps(fleetId: String) {
        for index in windows.indices where Self.canSeal(windows[index], fleetId: fleetId) {
            let gap = windows[index].trailingGap!
            let deferred = windows[index].pending.contains(where: { $0.deferred == true })
            windows[index].pending.append(Pending(sourceEventId: gap.sourceEventId, sequence: gap.through,
                                                  gap: gap, deferred: deferred ? true : nil))
            windows[index].trailingGap = nil
        }
    }

    func nextPending(fleetId: String) -> PendingOutboundAnnotation? {
        for window in windows where window.fleetId == fleetId {
            guard let origin = window.windowAttribution, let pending = window.pending.first else { continue }
            if let gap = pending.gap {
                return PendingOutboundAnnotation(record: .init(
                    sourceEpoch: window.sourceEpoch,
                    source: .init(windowRef: window.windowRef, windowAssignment: origin.assignment),
                    sourceSequence: gap.through, sourceEventId: gap.sourceEventId, kind: "source_gap",
                    lostFromSequence: gap.from, lostThroughSequence: gap.through, reason: gap.reason),
                    bytes: nil)
            }
            guard pending.paneAttribution != nil else { continue }
            if let delta = pending.delta {
                return PendingOutboundAnnotation(record: Self.liveRecord(delta, pending: pending, window: window), bytes: nil)
            }
            guard let frame = pending.frame else { continue }
            let record = Self.frameRecord(frame, pending: pending, window: window,
                                          transferId: UUID().uuidString.lowercased())
            return PendingOutboundAnnotation(record: record, bytes: frame.image)
        }
        return nil
    }

    mutating func rejectPendingPayload(fleetId: String, sourceEventId: String, error: OutboundAnnotationRecordRejected) {
        guard let index = windows.firstIndex(where: {
            $0.fleetId == fleetId && $0.pending.first?.sourceEventId == sourceEventId
        }), let pending = windows[index].pending.first, pending.gap == nil else { return }
        let gap = Gap(sourceEventId: sourceEventId, from: pending.sequence, through: pending.sequence,
                      reason: "source_record_rejected", errorCode: error.rawValue)
        windows[index].pending[0] = Pending(sourceEventId: sourceEventId, sequence: pending.sequence, gap: gap)
    }

    /// Commit this mutation only in response to the correlated durable service reply.
    mutating func recordAcceptance(fleetId: String, sourceEventId: String, cursor: OutboundAnnotationCursor) {
        guard let index = windows.firstIndex(where: {
            $0.fleetId == fleetId && $0.pending.first?.sourceEventId == sourceEventId
        }) else { return }
        let done = windows[index].pending.removeFirst()
        windows[index].receipts.append(Receipt(sourceEventId: sourceEventId, cursor: cursor, gap: done.gap))
        if windows[index].receipts.count > Self.receiptHistory { windows[index].receipts.removeFirst() }
        removeDrainedWindows()
    }

    func deliveryIsDeferred(for sourceEventId: String) -> Bool {
        windows.contains { window in
            window.pending.contains { $0.sourceEventId == sourceEventId && $0.deferred == true }
        }
    }

    func deliveryState(for sourceEventId: String) -> DeliveryState? {
        for window in windows {
            if let receipt = window.receipts.first(where: { $0.sourceEventId == sourceEventId }) {
                if let gap = receipt.gap {
                    return .unavailable(reason: gap.reason, errorCode: gap.errorCode, cursor: receipt.cursor)
                }
                return .delivered(receipt.cursor)
            }
            let pending = window.pending.first(where: { $0.sourceEventId == sourceEventId })
            if let gap = pending?.gap ?? window.trailingGap, gap.sourceEventId == sourceEventId {
                return .unavailable(reason: gap.reason, errorCode: gap.errorCode, cursor: nil)
            }
            if pending != nil { return .saved }
        }
        return nil
    }
}

#if canImport(UIKit)
import UIKit

extension CompletedAnnotationFrame {
    mutating func prepareImages() throws {
        guard let picture = UIImage(data: image), viewport.width > 0, viewport.height > 0 else {
            throw NSError(domain: "Drawing", code: 1, userInfo: [NSLocalizedDescriptionKey: "Drawing capture is unavailable; work retained for retry"])
        }
        let pixelWidth = Double(picture.cgImage?.width ?? Int(picture.size.width * picture.scale))
        let pixelHeight = Double(picture.cgImage?.height ?? Int(picture.size.height * picture.scale))
        var ratio = min(1, 16384 / pixelWidth, 16384 / pixelHeight, sqrt(33554432 / (pixelWidth * pixelHeight)))
        while true {
            let width = max(1, floor(pixelWidth * ratio))
            let height = max(1, (width * viewport.height / viewport.width).rounded())
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
            let clean = renderer.pngData { _ in picture.draw(in: CGRect(x: 0, y: 0, width: width, height: height)) }
            let marked = renderer.pngData { output in
                picture.draw(in: CGRect(x: 0, y: 0, width: width, height: height))
                let ctx = output.cgContext
                ctx.scaleBy(x: width / viewport.width, y: height / viewport.height)
                ctx.setStrokeColor(UIColor(red: 242/255, green: 101/255, blue: 76/255, alpha: 1).cgColor)
                ctx.setFillColor(UIColor(red: 242/255, green: 101/255, blue: 76/255, alpha: 1).cgColor)
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                for stroke in strokes {
                    guard let first = stroke.points.first else { continue }
                    let thickness = max(2, (first.pressure.flatMap { $0 == 0 ? nil : $0 } ?? 0.5) * 6)
                    ctx.setLineWidth(thickness)
                    if stroke.points.count == 1 {
                        ctx.fillEllipse(in: CGRect(x: first.x - thickness/2, y: first.y - thickness/2, width: thickness, height: thickness))
                    } else {
                        ctx.beginPath()
                        ctx.move(to: CGPoint(x: first.x, y: first.y))
                        for point in stroke.points.dropFirst() { ctx.addLine(to: CGPoint(x: point.x, y: point.y)) }
                        ctx.strokePath()
                    }
                }
            }
            let preview = marked.base64EncodedString()
            let vectors = try JSONEncoder().encode(strokes)
            if clean.count <= 10485760 && clean.count + preview.utf8.count + vectors.count + 8192 < 16777216 {
                image = clean
                markedPreview = preview
                viewport.scale = width / viewport.width
                return
            }
            guard width > 1 || height > 1 else {
                throw NSError(domain: "Drawing", code: 2, userInfo: [NSLocalizedDescriptionKey: "Drawing is too large to save; work retained for retry"])
            }
            ratio *= 0.75
        }
    }
}
#else
extension CompletedAnnotationFrame {
    mutating func prepareImages() throws {
        throw NSError(domain: "Drawing", code: 1, userInfo: [NSLocalizedDescriptionKey: "PNG rendering is unavailable; work retained for retry"])
    }
}
#endif

extension AnnotationOutboxState {
    /// Read-only snapshot: migrating never acknowledges, removes or reorders the legacy path.
    func notesMigrationFrames() -> [(CompletedAnnotationFrame, OutboundAnnotationSource, [String: String])] {
        windows.flatMap { window in
            window.pending.compactMap { pending in
                guard let frame = pending.frame, let paneRef = pending.paneRef else { return nil }
                return (frame, OutboundAnnotationSource(fleetId: window.fleetId, windowRef: window.windowRef,
                    paneRef: paneRef, windowAssignment: window.windowAttribution?.assignment,
                    paneAssignment: pending.paneAttribution?.assignment),
                    ["sourceEpoch": window.sourceEpoch, "sourceEventId": pending.sourceEventId, "sourceSequence": pending.sequence])
            }
        }
    }
}
