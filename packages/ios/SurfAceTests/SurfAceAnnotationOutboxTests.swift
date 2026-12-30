import Foundation
import UIKit
import XCTest
@testable import SurfAce

@MainActor
final class SurfAceAnnotationOutboxTests: XCTestCase {
    private let fleet = "00000000-0000-0000-0000-000000000001"
    private let otherFleet = "00000000-0000-0000-0000-000000000002"
    private let viewport = OutboundAnnotationViewport(x: 0, y: 0, width: 32, height: 24, scale: 1,
                                                     scrollOffset: .init(x: 3, y: 7))
    private let stroke = OutboundAnnotationStroke(strokeId: "stroke-one",
        points: [.init(x: 10, y: 12, pressure: 0.5), .init(x: 14, y: 16, pressure: 0.7)],
        bbox: .init(x: 10, y: 12, width: 4, height: 4), startedAt: 1_000, endedAt: 1_010)

    private func source(fleetId: String? = nil, pane: String = "2", assigned: Bool = false) -> OutboundAnnotationSource {
        .init(fleetId: fleetId, windowRef: "1", paneRef: pane,
              windowAssignment: assigned ? .init(id: "w1", generation: 1) : nil,
              paneAssignment: assigned ? .init(id: "p" + pane, generation: Int(pane)!) : nil)
    }

    private func frame(entry: String = "painted-entry") -> CompletedAnnotationFrame {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 24)).pngData { context in
            UIColor.white.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 32, height: 24))
        }
        return .init(entryId: entry, presentationRevision: 3, frameId: UUID().uuidString,
                     contextKey: "signature", openedAt: 1_000, updatedAt: 1_010,
                     viewport: viewport, strokes: [stroke], image: image)
    }

    private func reload(_ state: AnnotationOutboxState) throws -> AnnotationOutboxState {
        try JSONDecoder().decode(AnnotationOutboxState.self, from: JSONEncoder().encode(state))
    }

    func testOfflineDeltaAndDoneSurviveReloadAndDrainInSourceOrderAfterClaim() throws {
        var state = AnnotationOutboxState()
        let completed = frame()
        let delta = try state.stageLiveDelta(.init(entryId: completed.entryId, frameId: completed.frameId,
            viewport: viewport, strokes: [stroke], sourceTimestamp: "2026-12-14T00:00:00Z"), source: source())
        let event = try state.stageDone(completed, source: source())
        state = try reload(state)
        XCTAssertEqual(state.deliveryState(for: event), .saved)
        state.bindFirstFleet(fleet)
        XCTAssertNil(state.nextPending(fleetId: fleet), "live unnamed sources still await assignment")
        state.reconcileAssignments([.init(fleetId: fleet, windowRef: "1",
            windowAssignment: .init(id: "w1", generation: 1), panes: ["2": .init(id: "p2", generation: 2)])])
        XCTAssertNil(state.nextPending(fleetId: otherFleet))
        let first = try XCTUnwrap(state.nextPending(fleetId: fleet))
        XCTAssertEqual(first.record.kind, "live_delta")
        XCTAssertEqual(first.record.sourceEventId, delta)
        XCTAssertEqual(first.record.sourceSequence, "1")
        XCTAssertEqual(first.record.frameId, completed.frameId)
        XCTAssertNil(first.bytes)
        state.recordAcceptance(fleetId: fleet, sourceEventId: delta, cursor: .init(epoch: "journal", sequence: "8"))
        XCTAssertEqual(state.deliveryState(for: event), .saved)
        let done = try XCTUnwrap(state.nextPending(fleetId: fleet))
        XCTAssertEqual(done.record.kind, "frame_commit")
        XCTAssertEqual(done.record.sourceEventId, event)
        XCTAssertEqual(done.record.sourceSequence, "2")
        XCTAssertEqual(done.record.sourceEpoch, first.record.sourceEpoch)
        XCTAssertEqual(done.record.source.windowAssignment?.id, "w1")
        XCTAssertEqual(done.record.source.paneAssignment?.id, "p2")
        XCTAssertEqual(done.record.frame?.frameId, completed.frameId)
        XCTAssertEqual(done.record.frame?.strokes.map(\.strokeId), [stroke.strokeId])
        XCTAssertEqual(done.bytes, completed.image)
        let cursor = OutboundAnnotationCursor(epoch: "journal", sequence: "9")
        state.recordAcceptance(fleetId: fleet, sourceEventId: event, cursor: cursor)
        state = try reload(state)
        XCTAssertEqual(state.deliveryState(for: event), .delivered(cursor))
        XCTAssertNil(state.nextPending(fleetId: fleet))
    }

    func testClosingAnUnclaimedSourceRetiresWithoutInventingIDsAndDrainsItsFrame() throws {
        var state = AnnotationOutboxState()
        let completed = frame()
        let event = try state.stageDone(completed, source: source(fleetId: fleet))
        state.finalizeWindow(windowRef: "1")
        state = try reload(state)
        XCTAssertNil(state.nextPending(fleetId: fleet))
        state.reconcileReleases(fleetId: otherFleet, releasedRefs: ["1", "2"])
        XCTAssertNil(state.nextPending(fleetId: fleet))
        state.reconcileReleases(fleetId: fleet, releasedRefs: ["1", "2"])
        let pending = try XCTUnwrap(state.nextPending(fleetId: fleet))
        XCTAssertEqual(pending.record.sourceEventId, event)
        XCTAssertEqual(pending.record.source.windowRef, "1")
        XCTAssertEqual(pending.record.source.paneRef, "2")
        XCTAssertNil(pending.record.source.windowAssignment)
        XCTAssertNil(pending.record.source.paneAssignment)
        XCTAssertEqual(pending.bytes, completed.image)
        state.recordAcceptance(fleetId: fleet, sourceEventId: event, cursor: .init(epoch: "journal", sequence: "4"))
        state = try reload(state)
        XCTAssertNil(state.nextPending(fleetId: fleet))
        XCTAssertNil(state.deliveryState(for: event))
    }

    func testDefiniteRejectionDurablyRetriesGapAheadOfSiblingFrame() async throws {
        var state = AnnotationOutboxState()
        let first = try state.stageDone(frame(), source: source(fleetId: fleet, assigned: true))
        let second = try state.stageDone(frame(entry: "other-pane"),
                                         source: source(fleetId: fleet, pane: "3", assigned: true))
        let durable = try annotationFile(state)
        let rejected = expectation(description: "delivery receives the definite frame rejection")
        let interrupted = expectation(description: "gap reply is lost")
        let delivery = OutboundAnnotationDelivery(readCommitted: { durable.committed },
            withDurableEdit: { edit in try durable.edit(edit) },
            reportFailure: { error in
                if let rejectedError = error as? OutboundAnnotationRecordRejected {
                    XCTAssertEqual(rejectedError, .contextImageInvalid)
                    rejected.fulfill()
                } else {
                    XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost)
                    interrupted.fulfill()
                }
            })
        var attempts: [PendingOutboundAnnotation] = []
        delivery.setSession(.init(id: "reject-frame", fleetId: fleet, appendAnnotation: { pending in
            attempts.append(pending)
            if pending.record.kind == "frame_commit" { throw OutboundAnnotationRecordRejected.contextImageInvalid }
            XCTAssertEqual(pending.record.kind, "source_gap")
            throw URLError(.networkConnectionLost)
        }))
        await fulfillment(of: [rejected, interrupted], timeout: 5, enforceOrder: true)
        delivery.setSession(nil)
        try durable.reload()
        let original = try XCTUnwrap(attempts.first)
        let attemptedGap = try XCTUnwrap(attempts.last)
        let savedGap = try XCTUnwrap(durable.committed.nextPending(fleetId: fleet))
        XCTAssertEqual(try immutableRecord(savedGap), try immutableRecord(attemptedGap))
        XCTAssertEqual(savedGap.record.sourceEpoch, original.record.sourceEpoch)
        XCTAssertEqual(savedGap.record.sourceEventId, first)
        XCTAssertEqual(savedGap.record.sourceSequence, original.record.sourceSequence)
        XCTAssertEqual(savedGap.record.lostFromSequence, "1")
        XCTAssertEqual(savedGap.record.lostThroughSequence, "1")
        XCTAssertEqual(savedGap.record.source.windowRef, original.record.source.windowRef)
        XCTAssertEqual(try SurfAceLocklessJSON.fleetEncode(savedGap.record.source.windowAssignment),
                       try SurfAceLocklessJSON.fleetEncode(original.record.source.windowAssignment))
        XCTAssertNil(savedGap.record.source.paneRef)
        XCTAssertNil(savedGap.record.source.paneAssignment)
        XCTAssertNil(savedGap.bytes)
        XCTAssertEqual(durable.committed.deliveryState(for: first),
                       .unavailable(reason: "source_record_rejected", errorCode: "annotation_context_image_invalid", cursor: nil))
        let gapCursor = OutboundAnnotationCursor(epoch: "journal", sequence: "8")
        let siblingCursor = OutboundAnnotationCursor(epoch: "journal", sequence: "9")
        let reopened = OutboundAnnotationDelivery(readCommitted: { durable.committed },
            withDurableEdit: { edit in try durable.edit(edit) },
            reportFailure: { XCTFail("gap replay failed: \($0)") })
        reopened.setSession(.init(id: "retry-gap", fleetId: fleet, appendAnnotation: { pending in
            attempts.append(pending)
            if pending.record.kind == "source_gap" {
                XCTAssertEqual(try self.immutableRecord(pending), try self.immutableRecord(savedGap))
                return gapCursor
            }
            XCTAssertEqual(pending.record.sourceEventId, second)
            XCTAssertEqual(pending.record.sourceSequence, "2")
            return siblingCursor
        }))
        _ = try await eventually("the sibling follows the gap receipt") {
            durable.committed.deliveryState(for: second) == .delivered(siblingCursor) ? true : nil
        }
        reopened.setSession(nil)
        XCTAssertEqual(attempts.map { $0.record.kind }, ["frame_commit", "source_gap", "source_gap", "frame_commit"])
        XCTAssertEqual(durable.committed.deliveryState(for: first),
                       .unavailable(reason: "source_record_rejected", errorCode: "annotation_context_image_invalid", cursor: gapCursor))
    }

    func testRetentionOverflowPreservesAcceptedPrefixAndCoalescesSourceGap() throws {
        var state = AnnotationOutboxState()
        let origin = source(fleetId: fleet, assigned: true)
        let completed = frame()
        var stored: [String] = []
        for _ in 0..<255 {
            let event = try state.stageDone(completed, source: origin)
            XCTAssertEqual(state.deliveryState(for: event), .saved)
            stored.append(event)
        }
        let firstLoss = try state.stageDone(completed, source: origin)
        let laterLoss = try state.stageDone(completed, source: origin)
        XCTAssertEqual(firstLoss, laterLoss)
        XCTAssertEqual(state.deliveryState(for: firstLoss),
                       .unavailable(reason: "source_retention_overflow", errorCode: nil, cursor: nil))
        state = try reload(state)
        state.sealGaps(fleetId: fleet)
        for (index, event) in stored.enumerated() {
            let next = try XCTUnwrap(state.nextPending(fleetId: fleet))
            XCTAssertEqual(next.record.sourceEventId, event)
            XCTAssertEqual(next.record.sourceSequence, String(index + 1))
            XCTAssertEqual(next.record.kind, "frame_commit")
            state.recordAcceptance(fleetId: fleet, sourceEventId: event,
                                   cursor: .init(epoch: "journal", sequence: String(index + 1)))
        }
        let gap = try XCTUnwrap(state.nextPending(fleetId: fleet))
        XCTAssertEqual(gap.record.sourceEventId, firstLoss)
        XCTAssertEqual(gap.record.lostFromSequence, "256")
        XCTAssertEqual(gap.record.lostThroughSequence, "257")
        XCTAssertEqual(gap.record.kind, "source_gap")
        XCTAssertNil(gap.bytes)
        state.recordAcceptance(fleetId: fleet, sourceEventId: firstLoss, cursor: .init(epoch: "journal", sequence: "257"))
        let next = try state.stageDone(completed, source: origin)
        XCTAssertEqual(state.nextPending(fleetId: fleet)?.record.sourceEventId, next)
        XCTAssertEqual(state.nextPending(fleetId: fleet)?.record.sourceSequence, "258")
    }

    // Offline Done must stay saved behind staging pressure, including after final close.
    func testVersionedDoneBetweenGapsSurvivesRestartAndFinalClose() throws {
        var state = AnnotationOutboxState()
        let origin = source(fleetId: fleet, assigned: true)
        let legacy = frame()
        var completed = frame(entry: "offline-completed")
        completed.formatVersion = 1
        completed.coordinateSpace = "viewport-points"
        completed.markedPreview = completed.image.base64EncodedString()
        var prefix: [String] = []
        for _ in 0..<255 { prefix.append(try state.stageDone(legacy, source: origin)) }
        let earlierGap = try state.stageDone(legacy, source: origin)
        let done = try state.stageDone(completed, source: origin)
        let laterGap = try state.stageDone(legacy, source: origin)
        let following = try state.stageDone(completed, source: origin)
        XCTAssertNotEqual(earlierGap, laterGap)
        XCTAssertEqual(state.deliveryState(for: done), .saved)
        state = try reload(state)
        state.finalizeWindow(windowRef: "1")
        state = try reload(state)
        for (index, event) in (prefix + [earlierGap, done, laterGap, following]).enumerated() {
            let pending = try XCTUnwrap(state.nextPending(fleetId: fleet))
            XCTAssertEqual(pending.record.sourceEventId, event)
            if event == earlierGap || event == laterGap {
                let sequence = event == earlierGap ? "256" : "258"
                XCTAssertEqual(pending.record.kind, "source_gap")
                XCTAssertEqual(pending.record.lostFromSequence, sequence)
                XCTAssertEqual(pending.record.lostThroughSequence, sequence)
            }
            if event == done {
                XCTAssertEqual(pending.record.kind, "frame_commit")
                XCTAssertEqual(pending.record.entryId, completed.entryId)
                XCTAssertEqual(pending.record.frame?.frameId, completed.frameId)
                XCTAssertEqual(pending.record.source.paneRef, "2")
                XCTAssertEqual(pending.bytes, completed.image)
                // Receipt loss keeps precisely the same source identity and payload after restart.
                state = try reload(state)
                let retry = try XCTUnwrap(state.nextPending(fleetId: fleet))
                XCTAssertEqual(try immutableRecord(retry), try immutableRecord(pending))
                XCTAssertEqual(retry.bytes, pending.bytes)
            }
            state.recordAcceptance(fleetId: fleet, sourceEventId: event,
                                   cursor: .init(epoch: "journal", sequence: String(index + 1)))
        }
        XCTAssertNil(state.nextPending(fleetId: fleet))
    }

    func testBytePressureKeepsEarlierSameEntryReceiptSeparateFromLoss() throws {
        var state = AnnotationOutboxState()
        let origin = source(fleetId: fleet, assigned: true)
        let completed = frame()
        let delivered = try state.stageDone(completed, source: origin)
        let earlierCursor = OutboundAnnotationCursor(epoch: "journal", sequence: "4")
        state.recordAcceptance(fleetId: fleet, sourceEventId: delivered, cursor: earlierCursor)

        // Exercise the serialized outbox budget with a few records under the per-frame image limit.
        var large = frame(entry: completed.entryId)
        large.image = Data(repeating: 0, count: 9 * 1_024 * 1_024)
        var accepted: [String] = []
        for _ in 0..<5 {
            let event = try state.stageDone(large, source: origin)
            XCTAssertEqual(state.deliveryState(for: event), .saved)
            accepted.append(event)
        }
        let loss = try state.stageDone(large, source: origin)
        XCTAssertNotEqual(loss, delivered)
        XCTAssertEqual(state.deliveryState(for: delivered), .delivered(earlierCursor))
        XCTAssertEqual(state.deliveryState(for: loss),
                       .unavailable(reason: "source_retention_overflow", errorCode: nil, cursor: nil))
        state = try reload(state)
        state.sealGaps(fleetId: fleet)
        for (index, event) in accepted.enumerated() {
            let item = try XCTUnwrap(state.nextPending(fleetId: fleet))
            XCTAssertEqual(item.record.kind, "frame_commit")
            XCTAssertEqual(item.record.sourceEventId, event)
            XCTAssertEqual(item.record.sourceSequence, String(index + 2))
            XCTAssertEqual(item.record.entryId, completed.entryId)
            state.recordAcceptance(fleetId: fleet, sourceEventId: event,
                                   cursor: .init(epoch: "journal", sequence: String(index + 5)))
        }
        let gap = try XCTUnwrap(state.nextPending(fleetId: fleet))
        XCTAssertEqual(gap.record.kind, "source_gap")
        XCTAssertEqual(gap.record.sourceEventId, loss)
        XCTAssertEqual(gap.record.lostFromSequence, "7")
        XCTAssertEqual(gap.record.lostThroughSequence, "7")
        let gapCursor = OutboundAnnotationCursor(epoch: "journal", sequence: "10")
        state.recordAcceptance(fleetId: fleet, sourceEventId: loss, cursor: gapCursor)
        state = try reload(state)
        XCTAssertEqual(state.deliveryState(for: delivered), .delivered(earlierCursor))
        XCTAssertEqual(state.deliveryState(for: loss),
                       .unavailable(reason: "source_retention_overflow", errorCode: nil, cursor: gapCursor))
        XCTAssertNil(state.nextPending(fleetId: fleet))
    }

    func testResumedFleetDeliveryReplaysCommittedFrameWithOriginalCursorBeforeSibling() async throws {
        var initial = AnnotationOutboxState()
        let completed = frame()
        let first = try initial.stageDone(completed, source: source(fleetId: fleet, assigned: true))
        let second = try initial.stageDone(frame(entry: "later"),
                                           source: source(fleetId: fleet, pane: "3", assigned: true))
        let durable = try annotationFile(initial)
        let interrupted = expectation(description: "fleet committed the frame and lost its reply")
        let delivery = OutboundAnnotationDelivery(readCommitted: { durable.committed },
            withDurableEdit: { edit in try durable.edit(edit) },
            reportFailure: { error in
                XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost)
                interrupted.fulfill()
            })
        let originalCursor = OutboundAnnotationCursor(epoch: "fleet-journal", sequence: "31")
        let siblingCursor = OutboundAnnotationCursor(epoch: "fleet-journal", sequence: "32")
        var attempts: [String] = []
        var committed: [(pending: PendingOutboundAnnotation, cursor: OutboundAnnotationCursor)] = []
        delivery.setSession(.init(id: "original", fleetId: fleet, appendAnnotation: { pending in
            attempts.append(pending.record.sourceEventId)
            committed.append((pending, originalCursor))
            throw URLError(.networkConnectionLost)
        }))
        await fulfillment(of: [interrupted], timeout: 5)
        XCTAssertEqual(committed.map { $0.pending.record.sourceEventId }, [first])
        delivery.setSession(nil)
        try durable.reload()
        XCTAssertEqual(durable.committed.deliveryState(for: first), .saved)
        let reopened = OutboundAnnotationDelivery(readCommitted: { durable.committed },
            withDurableEdit: { edit in try durable.edit(edit) },
            reportFailure: { XCTFail("recovered fleet append failed: \($0)") })
        reopened.setSession(.init(id: "replacement", fleetId: fleet, appendAnnotation: { pending in
            attempts.append(pending.record.sourceEventId)
            if let existing = committed.first(where: { $0.pending.record.sourceEventId == pending.record.sourceEventId }) {
                XCTAssertEqual(try self.immutableRecord(pending), try self.immutableRecord(existing.pending))
                XCTAssertEqual(pending.bytes, existing.pending.bytes)
                XCTAssertEqual(pending.record.frame?.frameId, completed.frameId)
                XCTAssertEqual(committed.count, 1)
                return existing.cursor
            }
            XCTAssertEqual(committed.map { $0.pending.record.sourceEventId }, [first])
            XCTAssertEqual(durable.committed.deliveryState(for: first), .delivered(originalCursor))
            committed.append((pending, siblingCursor))
            return siblingCursor
        }))
        _ = try await eventually("both durable frame receipts are delivered") {
            durable.committed.deliveryState(for: second) == .delivered(siblingCursor) ? true : nil
        }
        reopened.setSession(nil)
        XCTAssertEqual(attempts, [first, first, second])
        XCTAssertEqual(committed.map { $0.pending.record.sourceEventId }, [first, second])
        XCTAssertEqual(committed.map { $0.pending.record.sourceSequence }, ["1", "2"])
        try durable.reload()
        XCTAssertEqual(durable.committed.deliveryState(for: first), .delivered(originalCursor))
    }

    private func annotationFile(_ state: AnnotationOutboxState) throws -> TestAnnotationFile {
        let file = try TestAnnotationFile(initial: state)
        addTeardownBlock { try? FileManager.default.removeItem(at: file.file.deletingLastPathComponent()) }
        return file
    }

    private func immutableRecord(_ pending: PendingOutboundAnnotation) throws -> SurfAceLocklessJSON {
        var record = pending.record
        record.frame?.image.transferId = ""
        return try SurfAceLocklessJSON.fleetEncode(record)
    }

    func testDoneAdmissionWaitNoticeFailureAndStaleTimeoutPreserveLocalState() throws {
        let pane = SurfAcePaneModel(paneId: 12, paneLineageId: "pl_done_fixture")
        pane.annotationMode = true
        pane.currentEntry.drawingData = Data([1, 2, 3])
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        let originalEntry = try encoder.encode(pane.currentEntry)
        let generation = try XCTUnwrap(pane.beginAnnotationDone())
        XCTAssertTrue(pane.annotationDoneSpinning)
        XCTAssertNil(pane.beginAnnotationDone(), "double tap must not enter another async transition")
        pane.annotationDoneWaitExpired(generation: generation)
        XCTAssertFalse(pane.annotationDoneSpinning, "a stalled wait cannot spin forever")
        XCTAssertTrue(pane.annotationDonePending)
        XCTAssertNotNil(pane.annotationDoneError)
        XCTAssertNil(pane.beginAnnotationDone(), "timeout does not cancel persistence or reopen admission")
        pane.finishAnnotationDone(generation: generation, failed: true)
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertFalse(pane.annotationDoneSpinning)
        XCTAssertTrue(pane.annotationMode)
        XCTAssertEqual(try encoder.encode(pane.currentEntry), originalEntry)
        XCTAssertNotNil(pane.annotationDoneError)
        let next = try XCTUnwrap(pane.beginAnnotationDone())
        pane.annotationDoneWaitExpired(generation: generation)
        XCTAssertTrue(pane.annotationDoneSpinning, "a previous wait timer cannot affect a newer attempt")
        XCTAssertNil(pane.annotationDoneError)
        XCTAssertNotEqual(next, generation)
        pane.finishAnnotationDone(generation: next, failed: false, localSaveProven: true)
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertEqual(pane.annotationDeliveryStatus, "Saved on device")
        XCTAssertNil(pane.annotationDoneError)
    }

    @MainActor
    func testUnprovenLocalCompletionCannotClaimSavedOrRemoteDelivery() throws {
        let pane = SurfAcePaneModel(paneId: 12)
        let generation = try XCTUnwrap(pane.beginAnnotationDone())
        pane.finishAnnotationDone(generation: generation, failed: false)
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertFalse(pane.annotationDoneSpinning)
        XCTAssertEqual(pane.annotationDeliveryStatus, "Local save not verified")
    }

    @MainActor
    func testDoneCompletionCannotTransferSaveOrFailureToNewContextOrGeneration() throws {
        let pane = SurfAcePaneModel(paneId: 12, paneLineageId: "pl_done_fixture")
        pane.currentEntry.contentId = "content-A"
        pane.currentEntry.revision = 1
        let old = try XCTUnwrap(pane.beginAnnotationDone())
        pane.currentEntry.contentId = "content-B"
        pane.annotationDeliveryStatus = "Waiting to send"
        XCTAssertFalse(pane.finishAnnotationDone(generation: old, failed: false, localSaveProven: true))
        XCTAssertFalse(pane.annotationDonePending)
        XCTAssertEqual(pane.annotationDeliveryStatus, "Waiting to send")
        XCTAssertNil(pane.annotationDoneError)
        let newer = try XCTUnwrap(pane.beginAnnotationDone())
        XCTAssertFalse(pane.finishAnnotationDone(generation: old, failed: true))
        XCTAssertTrue(pane.annotationDonePending)
        XCTAssertTrue(pane.annotationDoneSpinning)
        XCTAssertNil(pane.annotationDoneError)
        XCTAssertTrue(pane.finishAnnotationDone(generation: newer, failed: false, localSaveProven: true))
        XCTAssertEqual(pane.annotationDeliveryStatus, "Saved on device")
        let sameNumbers = try XCTUnwrap(pane.beginAnnotationDone())
        pane.currentEntry.historyOwnerToken = "replacement-history-owner"
        pane.annotationDeliveryStatus = nil
        XCTAssertFalse(pane.finishAnnotationDone(generation: sameNumbers, failed: false, localSaveProven: true))
        XCTAssertNil(pane.annotationDeliveryStatus)
    }

}

@MainActor
private final class TestAnnotationFile {
    nonisolated let file: URL
    private(set) var committed: AnnotationOutboxState

    init(initial: AnnotationOutboxState) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        file = directory.appendingPathComponent("outbox.json")
        committed = initial
        try JSONEncoder().encode(initial).write(to: file, options: .atomic)
    }

    func edit(_ mutation: (inout AnnotationOutboxState) -> Void) throws {
        var next = committed
        mutation(&next)
        try JSONEncoder().encode(next).write(to: file, options: .atomic)
        committed = next
    }

    func reload() throws {
        committed = try JSONDecoder().decode(AnnotationOutboxState.self, from: Data(contentsOf: file))
    }
}
