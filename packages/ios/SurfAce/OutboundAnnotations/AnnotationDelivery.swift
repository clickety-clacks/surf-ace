import Foundation

@MainActor
final class OutboundAnnotationDelivery {
    struct Session {
        var id: String
        var fleetId: String
        var appendAnnotation: (PendingOutboundAnnotation) async throws -> OutboundAnnotationCursor
    }

    typealias DurableEdit = (@escaping (inout AnnotationOutboxState) -> Void) async throws -> Void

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
        do {
            while session?.id == started.id {
                changed.remove(started.id)
                guard let pending = readCommitted().nextPending(fleetId: started.fleetId) else { return }
                let receipt = try await started.appendAnnotation(pending)
                try await withDurableEdit {
                    $0.recordAcceptance(fleetId: started.fleetId, sourceEventId: pending.record.sourceEventId, cursor: receipt)
                }
            }
        } catch {
            if session?.id == started.id { reportFailure(error) }
        }
    }
}
