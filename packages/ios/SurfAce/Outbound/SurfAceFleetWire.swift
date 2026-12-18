import Foundation

typealias SurfAceFleetFields = [String: SurfAceLocklessJSON]

extension SurfAceLocklessJSON {
    var fleetObject: SurfAceFleetFields? {
        guard case .object(let value) = self else { return nil }
        return value
    }

    var fleetArray: [Self]? {
        guard case .array(let value) = self else { return nil }
        return value
    }

    var fleetString: String? {
        guard case .string(let value) = self else { return nil }
        return value
    }

    var fleetInteger: Int64? {
        guard case .integer(let value) = self else { return nil }
        return value
    }

    var fleetNumber: Double? {
        switch self {
        case .integer(let value): return Double(value)
        case .double(let value): return value
        default: return nil
        }
    }

    static func fleetEncode<T: Encodable>(_ value: T) throws -> Self {
        try JSONDecoder().decode(Self.self, from: JSONEncoder().encode(value))
    }

    func fleetDecode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }
}

struct SurfAceFleetError: LocalizedError, Sendable {
    let code: String
    let message: String
    var details: SurfAceFleetFields?
    var stage: String?

    var errorDescription: String? { message }

    init(_ code: String, _ message: String, details: SurfAceFleetFields? = nil, stage: String? = nil) {
        self.code = code
        self.message = message
        self.details = details
        self.stage = stage
    }

    var fields: SurfAceFleetFields {
        var fields: SurfAceFleetFields = ["code": .string(code), "message": .string(message)]
        if let details { fields["details"] = .object(details) }
        if let stage { fields["stage"] = .string(stage) }
        return fields
    }
}

struct SurfAceFleetMessage: Sendable {
    let type: String
    let fields: SurfAceFleetFields

    init(_ type: String, id: String? = nil, fields: SurfAceFleetFields = [:]) {
        var body = fields
        body["v"] = .integer(1)
        body["type"] = .string(type)
        if let id { body["id"] = .string(id) }
        self.type = type
        self.fields = body
    }

    init(data: Data) throws {
        let body = try JSONDecoder().decode(SurfAceFleetFields.self, from: data)
        guard body["v"] == .integer(1) else {
            throw SurfAceFleetError("unsupported_version", "The fleet protocol version is unsupported")
        }
        guard let type = body["type"]?.fleetString else {
            throw SurfAceFleetError("invalid_message", "The fleet message has no type")
        }
        self.type = type
        self.fields = body
    }

    var id: String? { fields["id"]?.fleetString }

    func require(_ expected: String) throws {
        if type == "error" {
            throw SurfAceFleetError(
                fields["code"]?.fleetString ?? "invalid_message",
                fields["message"]?.fleetString ?? "Fleet request failed",
                details: fields["details"]?.fleetObject
            )
        }
        guard type == expected else {
            throw SurfAceFleetError("invalid_message", "Expected \(expected), received \(type)")
        }
    }

    func encoded() throws -> Data {
        try JSONEncoder().encode(fields)
    }
}

struct SurfAceFleetBinding: Codable, Equatable, Sendable {
    let fleetId: String
    let installationId: String
}

struct SurfAceFleetAssignment: Codable, Equatable, Sendable {
    let id: String
    let generation: Int64
}

struct SurfAceFleetTarget: Codable, Equatable, Sendable {
    let fleetId: String
    let installationId: String
    let windowId: String
    let windowGeneration: Int64
    let paneId: String
    let paneGeneration: Int64

    var binding: SurfAceFleetBinding {
        SurfAceFleetBinding(fleetId: fleetId, installationId: installationId)
    }
}

struct SurfAceFleetRelease: Codable, Equatable, Sendable {
    let ref: String
    let assignment: SurfAceFleetAssignment?

    private enum CodingKeys: String, CodingKey {
        case ref, assignment
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(ref, forKey: .ref)
        try fields.encode(assignment, forKey: .assignment)
    }
}

struct SurfAceFleetWindowClaim: Codable, Equatable, Sendable {
    let ref: String
    let assignment: SurfAceFleetAssignment?
    let panes: [SurfAceFleetRelease]

    private enum CodingKeys: String, CodingKey {
        case ref, assignment, panes
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(ref, forKey: .ref)
        try fields.encode(assignment, forKey: .assignment)
        try fields.encode(panes, forKey: .panes)
    }
}

struct SurfAceFleetInventory: Codable, Equatable, Sendable {
    let revision: Int64
    let windows: [SurfAceFleetWindowClaim]
    let releases: [SurfAceFleetRelease]
}

struct SurfAceFleetAssignmentReply: Decodable, Sendable {
    struct Window: Decodable, Sendable {
        let ref: String
        let windowId: String
        let windowLabel: String
        let windowGeneration: Int64
        let panes: [Pane]
    }

    struct Pane: Decodable, Sendable {
        let ref: String
        let paneId: String
        let paneLabel: Int64
        let paneGeneration: Int64
    }

    struct Released: Decodable, Sendable {
        let ref: String
    }

    let revision: Int64
    let windows: [Window]
    let released: [Released]
}

struct SurfAceFleetBlob: Codable, Equatable, Sendable {
    let transferId: UUID
    let byteLength: String
    let mediaType: String
    let sha256: String
    let name: String?

    private enum CodingKeys: String, CodingKey {
        case transferId, byteLength, mediaType, sha256, name
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(transferId.uuidString.lowercased(), forKey: .transferId)
        try fields.encode(byteLength, forKey: .byteLength)
        try fields.encode(mediaType, forKey: .mediaType)
        try fields.encode(sha256, forKey: .sha256)
        try fields.encodeIfPresent(name, forKey: .name)
    }
}

enum SurfAceFeatureFlags {
    static let browserControlEnvKey = "SURF_ACE_FEATURE_BROWSER_CONTROL"
    static let browserControlDefaultsKey = "surfAceFeatureBrowserControl"
    static let browserControlActions: [String] = [
        "browser.snapshot",
        "browser.click",
        "browser.type",
        "browser.fill",
        "browser.press",
        "browser.scroll",
        "browser.select",
        "browser.back",
        "browser.forward",
        "browser.reload"
    ]

    static var browserControlEnabled: Bool {
        if let raw = ProcessInfo.processInfo.environment[browserControlEnvKey] {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmed.isEmpty {
                return trimmed == "1" || trimmed == "true"
            }
        }
        return UserDefaults.standard.bool(forKey: browserControlDefaultsKey)
    }
}
