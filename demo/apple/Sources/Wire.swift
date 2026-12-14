import Foundation

struct Arguments: Decodable {
    let kind: Entry.Kind?
    let url: URL?
    let data: Data?
}

struct Incoming: Decodable {
    let v: Int
    let type: String
    let id: String?
    let fleetId: String?
    let installationId: String?
    let revision: Int?
    let windows: [WindowName]?
    let code: String?
    let message: String?
    let target: Target?
    let controllerId: String?
    let requestId: String?
    let action: String?
    let args: Arguments?

    var key: CommandKey? {
        guard let controllerId, let requestId else { return nil }
        return CommandKey(controllerId: controllerId, requestId: requestId)
    }
}

func jsonObject<T: Encodable>(_ value: T) throws -> Any {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
}
