import Foundation

@MainActor
final class OutboundAnnotationDelivery {
    struct Session {
        var id: String
        var fleetId: String
        var appendAnnotation: (PendingOutboundAnnotation) async throws -> OutboundAnnotationCursor
    }

    typealias DurableEdit = @MainActor (@escaping @Sendable (inout AnnotationOutboxState) -> Void) async throws -> Void

    private var session: Session?
    private var running: Set<String> = []
    private var changed: Set<String> = []
    private let readCommitted: () -> AnnotationOutboxState
    private let withDurableEdit: DurableEdit
    private let reportFailure: (Error) -> Void

    init(readCommitted: @escaping () -> AnnotationOutboxState, withDurableEdit: @escaping DurableEdit,
         reportFailure: @escaping (Error) -> Void) {
        self.readCommitted = readCommitted
        self.withDurableEdit = withDurableEdit
        self.reportFailure = reportFailure
    }

    func setSession(_ session: Session?) {
        self.session = session
        wake()
    }

    /// Signal after a local commit or when a failed dependency recovers.
    func wake() {
        guard let session else { return }
        guard running.insert(session.id).inserted else {
            changed.insert(session.id)
            return
        }
        Task { await drain(session) }
    }

    private func drain(_ started: Session) async {
        defer {
            running.remove(started.id)
            if changed.remove(started.id) != nil && session?.id == started.id { wake() }
        }
        let fleetId = started.fleetId
        do {
            while session?.id == started.id {
                changed.remove(started.id)
                if readCommitted().hasSealableGap(fleetId: fleetId) {
                    try await withDurableEdit { $0.sealGaps(fleetId: fleetId) }
                    guard session?.id == started.id else { return }
                }
                guard let pending = readCommitted().nextPending(fleetId: fleetId) else { return }
                let receipt: OutboundAnnotationCursor
                do {
                    receipt = try await started.appendAnnotation(pending)
                } catch let error as OutboundAnnotationRecordRejected where pending.record.kind == "frame_commit" {
                    try await withDurableEdit {
                        $0.rejectPendingFrame(fleetId: fleetId, sourceEventId: pending.record.sourceEventId, error: error)
                    }
                    reportFailure(error)
                    continue
                }
                try await withDurableEdit {
                    $0.recordAcceptance(fleetId: fleetId, sourceEventId: pending.record.sourceEventId, cursor: receipt)
                }
            }
        } catch {
            if session?.id == started.id { reportFailure(error) }
        }
    }
}
