import Foundation
import Network

enum SurfAceFleetFrame: Sendable {
    case text(Data)
    case binary(Data)
}

protocol SurfAceFleetSocket: Sendable {
    func start() async throws
    func send(_ frame: SurfAceFleetFrame) async throws
    func receive() async throws -> SurfAceFleetFrame
    func close()
}

func surfAceFleetSocket(at location: URL) -> any SurfAceFleetSocket {
    if SurfAceRegistrationEndpoint.usesLocalNumericTransport(location) {
        return SurfAceLocalFleetSocket(location)
    }
    return SurfAceURLFleetSocket(location)
}

private final class SurfAceURLFleetSocket: SurfAceFleetSocket, Sendable {
    private let session: URLSession
    private let task: URLSessionWebSocketTask

    init(_ url: URL) {
        session = URLSession(configuration: .ephemeral)
        task = session.webSocketTask(with: url)
        task.maximumMessageSize = Int.max
    }

    func start() async throws { task.resume() }

    func send(_ frame: SurfAceFleetFrame) async throws {
        switch frame {
        case .text(let data): try await task.send(.string(String(decoding: data, as: UTF8.self)))
        case .binary(let data): try await task.send(.data(data))
        }
    }

    func receive() async throws -> SurfAceFleetFrame {
        switch try await task.receive() {
        case .string(let text): return .text(Data(text.utf8))
        case .data(let data): return .binary(data)
        @unknown default: throw SurfAceFleetError("invalid_message", "Unsupported WebSocket message")
        }
    }

    func close() {
        task.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()
    }
}

// ATS continues to govern regular hostnames and TLS URLs. Local cleartext
// numeric endpoints use the app's existing Network.framework route.
private final class SurfAceLocalFleetSocket: SurfAceFleetSocket, Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "Surf Ace fleet WebSocket")

    init(_ url: URL) {
        let parameters = NWParameters.tcp
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        options.maximumMessageSize = Int.max
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        connection = NWConnection(to: .url(url), using: parameters)
    }

    func start() async throws {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let completion = SurfAceFleetConnectionStart(continuation)
                connection.stateUpdateHandler = { [weak connection] state in
                    switch state {
                    case .ready:
                        completion.finish(.success(()))
                    case .failed(let error), .waiting(let error):
                        completion.finish(.failure(error))
                    case .cancelled:
                        completion.finish(.failure(CancellationError()))
                    default:
                        return
                    }
                    connection?.stateUpdateHandler = nil
                }
                connection.start(queue: queue)
            }
        } onCancel: {
            connection.cancel()
        }
    }

    func send(_ frame: SurfAceFleetFrame) async throws {
        let data: Data
        let opcode: NWProtocolWebSocket.Opcode
        switch frame {
        case .text(let bytes): (data, opcode) = (bytes, .text)
        case .binary(let bytes): (data, opcode) = (bytes, .binary)
        }
        let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: "Surf Ace fleet frame", metadata: [metadata])
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, contentContext: context, isComplete: true,
                            completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }

    func receive() async throws -> SurfAceFleetFrame {
        while !Task.isCancelled {
            let message = try await withCheckedThrowingContinuation { continuation in
                connection.receiveMessage { data, context, _, error in
                    if let error {
                        continuation.resume(throwing: error)
                    } else {
                        let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                            as? NWProtocolWebSocket.Metadata
                        continuation.resume(returning: (data ?? Data(), metadata?.opcode))
                    }
                }
            } as (Data, NWProtocolWebSocket.Opcode?)
            switch message.1 {
            case .text: return .text(message.0)
            case .binary: return .binary(message.0)
            case .ping, .pong: continue
            default: throw SurfAceFleetError("offline", "Fleet WebSocket closed")
            }
        }
        throw CancellationError()
    }

    func close() { connection.cancel() }
}

private final class SurfAceFleetConnectionStart: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?

    init(_ continuation: CheckedContinuation<Void, Error>) {
        self.continuation = continuation
    }

    func finish(_ result: Result<Void, Error>) {
        let saved = lock.withLock {
            defer { continuation = nil }
            return continuation
        }
        saved?.resume(with: result)
    }
}
