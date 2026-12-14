import CryptoKit
import Foundation

actor SurfAceFleetConnection {
    // A scheduling quantum for binary messages, independent of the file size.
    private static let quantum = 64 * 1_024

    private struct Incoming {
        let descriptor: SurfAceFleetBlob
        let length: UInt64
        let location: URL
        let file: FileHandle
        let completion: CheckedContinuation<URL, any Error>
        var received: UInt64 = 0
        var credit: UInt64 = 0
        var digest = SHA256()
    }

    private struct Outgoing {
        let file: FileHandle
        let length: UInt64
        var position: UInt64 = 0
        var credit: UInt64 = 0
    }

    nonisolated let events: AsyncThrowingStream<SurfAceFleetMessage, any Error>
    private let eventQueue: AsyncThrowingStream<SurfAceFleetMessage, any Error>.Continuation
    private let socket: any SurfAceFleetSocket
    private var reader: Task<Void, Never>?
    private var sender: Task<Void, Never>?
    private var requests: [String: CheckedContinuation<SurfAceFleetMessage, any Error>] = [:]
    private var incoming: [UUID: Incoming] = [:]
    private var outgoing: [UUID: Outgoing] = [:]
    private var sendOrder: [UUID] = []
    private var finished = false

    init(location: URL) {
        socket = surfAceFleetSocket(at: location)
        (events, eventQueue) = AsyncThrowingStream.makeStream()
    }

    func start() async throws {
        try await socket.start()
        reader = Task { await pump() }
    }

    func close() {
        close(error: SurfAceFleetError("offline", "Fleet connection closed"))
    }

    private func close(error: any Error) {
        guard !finished else { return }
        finished = true
        socket.close()
        reader?.cancel()
        sender?.cancel()
        for request in requests.values { request.resume(throwing: error) }
        requests.removeAll()
        for transfer in incoming.values {
            try? transfer.file.close()
            try? FileManager.default.removeItem(at: transfer.location)
            transfer.completion.resume(throwing: error)
        }
        incoming.removeAll()
        for transfer in outgoing.values { try? transfer.file.close() }
        outgoing.removeAll()
        sendOrder.removeAll()
        eventQueue.finish(throwing: error)
    }

    func send(_ message: SurfAceFleetMessage) async throws {
        try await socket.send(.text(message.encoded()))
    }

    func exchange(_ type: String, fields: SurfAceFleetFields,
                  beforeSend: (@Sendable (SurfAceFleetMessage) -> Void)? = nil) async throws -> SurfAceFleetMessage {
        guard !finished else { throw SurfAceFleetError("offline", "Fleet connection closed") }
        let id = UUID().uuidString
        return try await withCheckedThrowingContinuation { continuation in
            requests[id] = continuation
            Task {
                do {
                    let message = SurfAceFleetMessage(type, id: id, fields: fields)
                    beforeSend?(message)
                    try await send(message)
                } catch {
                    close(error: error)
                }
            }
        }
    }

    func receiveFile(_ blob: SurfAceFleetBlob, into directory: URL) async throws -> URL {
        guard !finished, incoming[blob.transferId] == nil,
              let length = UInt64(blob.byteLength), String(length) == blob.byteLength else {
            throw SurfAceFleetError("invalid_transfer", "Invalid incoming file descriptor")
        }
        let location = directory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data().write(to: location)
        let file = try FileHandle(forWritingTo: location)
        return try await withCheckedThrowingContinuation { continuation in
            incoming[blob.transferId] = Incoming(
                descriptor: blob, length: length, location: location, file: file, completion: continuation
            )
            Task {
                do {
                    try await grantCredit(blob.transferId)
                } catch {
                    failIncoming(blob.transferId, error: error)
                }
            }
        }
    }

    func offerFile(_ file: URL, mediaType: String, name: String? = nil) async throws -> SurfAceFleetBlob {
        let descriptor = try await Task.detached {
            try Self.describeFile(file, mediaType: mediaType, name: name)
        }.value
        guard !finished, let length = UInt64(descriptor.byteLength) else {
            throw SurfAceFleetError("offline", "Fleet connection closed")
        }
        let reader = try FileHandle(forReadingFrom: file)
        outgoing[descriptor.transferId] = Outgoing(file: reader, length: length)
        return descriptor
    }

    private static func describeFile(_ location: URL, mediaType: String, name: String?) throws -> SurfAceFleetBlob {
        let file = try FileHandle(forReadingFrom: location)
        defer { try? file.close() }
        var length: UInt64 = 0
        var digest = SHA256()
        while let chunk = try file.read(upToCount: quantum), !chunk.isEmpty {
            length += UInt64(chunk.count)
            digest.update(data: chunk)
        }
        return SurfAceFleetBlob(
            transferId: UUID(), byteLength: String(length), mediaType: mediaType,
            sha256: hex(digest.finalize()), name: name
        )
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    private func pump() async {
        do {
            while !Task.isCancelled {
                switch try await socket.receive() {
                case .text(let data):
                    let message = try SurfAceFleetMessage(data: data)
                    if message.type.hasPrefix("transfer.") {
                        try await transferMessage(message)
                    } else if let id = message.id, let request = requests.removeValue(forKey: id) {
                        request.resume(returning: message)
                    } else {
                        eventQueue.yield(message)
                    }
                case .binary(let data):
                    try await receivePart(data)
                }
            }
        } catch {
            close(error: error)
        }
    }

    private func grantCredit(_ id: UUID) async throws {
        guard var transfer = incoming[id] else { return }
        transfer.credit = min(UInt64(Self.quantum), transfer.length - transfer.received)
        incoming[id] = transfer
        try await send(SurfAceFleetMessage("transfer.ready", fields: [
            "transferId": .string(id.uuidString.lowercased()),
            "nextOffset": .string(String(transfer.received)),
            "bytes": .string(String(transfer.credit)),
        ]))
        if transfer.length == 0 { try await finishIncoming(id) }
    }

    private func receivePart(_ data: Data) async throws {
        guard data.count >= 24 else { throw SurfAceFleetError("invalid_transfer", "Short binary part") }
        let id = data.prefix(16).withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
        guard var transfer = incoming[id] else {
            throw SurfAceFleetError("invalid_transfer", "Binary part has no pending transfer")
        }
        do {
            let offset = data.dropFirst(16).prefix(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            let bytes = data.dropFirst(24)
            let count = UInt64(bytes.count)
            guard count > 0, offset == transfer.received, count <= transfer.credit else {
                throw SurfAceFleetError("invalid_transfer", "Binary part exceeds its offset or byte credit")
            }
            try transfer.file.write(contentsOf: bytes)
            transfer.digest.update(data: bytes)
            transfer.received += count
            transfer.credit -= count
            incoming[id] = transfer
            if transfer.received == transfer.length {
                try await finishIncoming(id)
            } else if transfer.credit == 0 {
                try await grantCredit(id)
            }
        } catch {
            failIncoming(id, error: error)
            try await send(SurfAceFleetMessage("transfer.abort", fields: [
                "transferId": .string(id.uuidString.lowercased()), "code": .string("invalid_transfer"),
                "message": .string(error.localizedDescription),
            ]))
        }
    }

    private func finishIncoming(_ id: UUID) async throws {
        guard let transfer = incoming[id] else { return }
        guard Self.hex(transfer.digest.finalize()) == transfer.descriptor.sha256 else {
            throw SurfAceFleetError("invalid_transfer", "File digest differs from its descriptor")
        }
        try transfer.file.synchronize()
        try transfer.file.close()
        try await send(SurfAceFleetMessage("transfer.complete", fields: [
            "transferId": .string(id.uuidString.lowercased()), "byteLength": .string(String(transfer.length)),
        ]))
        if let completed = incoming.removeValue(forKey: id) {
            completed.completion.resume(returning: completed.location)
        }
    }

    private func failIncoming(_ id: UUID, error: any Error) {
        guard let transfer = incoming.removeValue(forKey: id) else { return }
        try? transfer.file.close()
        try? FileManager.default.removeItem(at: transfer.location)
        transfer.completion.resume(throwing: error)
    }

    private func transferMessage(_ message: SurfAceFleetMessage) async throws {
        guard let token = message.fields["transferId"]?.fleetString, let id = UUID(uuidString: token) else {
            throw SurfAceFleetError("invalid_transfer", "The transfer message has no valid ID")
        }
        switch message.type {
        case "transfer.abort":
            failIncoming(id, error: SurfAceFleetError(
                message.fields["code"]?.fleetString ?? "transfer_interrupted",
                message.fields["message"]?.fleetString ?? "Transfer was interrupted"
            ))
            try? outgoing.removeValue(forKey: id)?.file.close()
        case "transfer.complete":
            guard let transfer = outgoing.removeValue(forKey: id), transfer.position == transfer.length,
                  message.fields["byteLength"]?.fleetString == String(transfer.length) else {
                throw SurfAceFleetError("invalid_transfer", "Unexpected transfer completion")
            }
            try transfer.file.close()
        case "transfer.ready":
            guard var transfer = outgoing[id], transfer.credit == 0,
                  message.fields["nextOffset"]?.fleetString == String(transfer.position),
                  let creditText = message.fields["bytes"]?.fleetString,
                  let credit = UInt64(creditText), String(credit) == creditText,
                  credit <= transfer.length - transfer.position else {
                throw SurfAceFleetError("invalid_transfer", "Unexpected transfer byte credit")
            }
            transfer.credit = credit
            outgoing[id] = transfer
            if credit > 0 { sendOrder.append(id) }
            if sender == nil { sender = Task { await drainParts() } }
        default:
            throw SurfAceFleetError("invalid_transfer", "Unknown transfer operation")
        }
    }

    private func drainParts() async {
        defer { sender = nil }
        do {
            while !sendOrder.isEmpty, !Task.isCancelled {
                let id = sendOrder.removeFirst()
                guard var transfer = outgoing[id], transfer.credit > 0 else { continue }
                let count = Int(min(UInt64(Self.quantum), transfer.credit))
                guard let bytes = try transfer.file.read(upToCount: count), bytes.count == count else {
                    throw SurfAceFleetError("transfer_interrupted", "File changed before transfer completed")
                }
                var rawId = id.uuid
                var offset = transfer.position.bigEndian
                var part = withUnsafeBytes(of: &rawId) { Data($0) }
                withUnsafeBytes(of: &offset) { part.append(contentsOf: $0) }
                part.append(bytes)
                transfer.position += UInt64(count)
                transfer.credit -= UInt64(count)
                outgoing[id] = transfer
                if transfer.credit > 0 { sendOrder.append(id) }
                try await socket.send(.binary(part))
                await Task.yield()
            }
        } catch {
            close(error: error)
        }
    }
}
