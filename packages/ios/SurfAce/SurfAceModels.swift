import CoreGraphics
import Foundation
import Observation
#if !os(tvOS)
import PencilKit
#endif
import UIKit

enum SurfAceConnectionBarState {
    case connected
    case connecting
    case disconnected
}

enum SurfAceContentType: String, Codable {
    case html
    case image
    case pdf
    case terminal
    case markdown
    case video
    case canvas
}

private struct SurfAceJSONValue: Codable {
    let value: Any

    init(_ value: Any) {
        self.value = value
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            value = NSNull()
        } else if let bool = try? container.decode(Bool.self) {
            value = bool
        } else if let int = try? container.decode(Int.self) {
            value = int
        } else if let double = try? container.decode(Double.self) {
            value = double
        } else if let string = try? container.decode(String.self) {
            value = string
        } else if let array = try? container.decode([SurfAceJSONValue].self) {
            value = array.map(\.value)
        } else {
            let object = try container.decode([String: SurfAceJSONValue].self)
            value = object.mapValues(\.value)
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case is NSNull:
            try container.encodeNil()
        case let bool as Bool:
            try container.encode(bool)
        case let int as Int:
            try container.encode(int)
        case let double as Double:
            try container.encode(double)
        case let string as String:
            try container.encode(string)
        case let array as [Any]:
            try container.encode(array.map(SurfAceJSONValue.init))
        case let object as [String: Any]:
            try container.encode(object.mapValues(SurfAceJSONValue.init))
        default:
            throw EncodingError.invalidValue(
                value,
                EncodingError.Context(codingPath: encoder.codingPath, debugDescription: "Unsupported JSON value")
            )
        }
    }
}

enum SurfAceContentScaleAction {
    case decrease
    case increase
    case reset
}

func surfAceNextContentScale(_ current: CGFloat, action: SurfAceContentScaleAction) -> CGFloat {
    switch action {
    case .decrease:
        return max(0.5, (current * 10 - 1).rounded() / 10)
    case .increase:
        return min(2, (current * 10 + 1).rounded() / 10)
    case .reset:
        return 1
    }
}

func surfAcePaneContentCanScale(_ entry: SurfAcePaneEntry) -> Bool {
    switch entry.payload {
    case .html, .image, .pdf, .terminal, .markdown, .browserURL:
        return true
    case .localFile(let type, _, _):
        return type != .video && type != .canvas
    case .canvas, .video, nil:
        return false
    }
}

struct SurfAceDrawingFlushConfig {
    let idleWindowMs: Int
    let maxIntervalMs: Int

    static let `default` = SurfAceDrawingFlushConfig(idleWindowMs: 8_000, maxIntervalMs: 30_000)

}

enum SurfAceFrameParseError: Error {
    case missingField(String)
    case unsupportedType
    case invalidContentID
}

enum SurfAceHTMLPatchResult {
    case success(updatedHTML: String)
    case selectorNotFound
    case invalidAction
    case failed(String)
}

struct SurfAceFramePatchRequest {
    let contentId: String
    let selector: String
    let action: String
    let html: String?
}

enum SurfAceFramePayload: Equatable, Codable {
    case html(html: String, baseURL: String?)
    case image(data: String, mediaType: String, alt: String?)
    case pdf(data: String)
    case localFile(type: SurfAceContentType, name: String, mediaType: String)
    case terminal(lines: [String], scrollback: Int)
    case markdown(markdown: String)
    case video(url: String)
    case canvas(color: String?, grid: Bool)
    case browserURL(url: String, allowedSnapshotFallback: Bool?, fallbackSnapshotTargetId: String?)

    private enum CodingKeys: String, CodingKey {
        case allowedSnapshotFallback
        case alt
        case baseURL
        case color
        case data
        case fallbackSnapshotTargetId
        case grid
        case html
        case kind
        case lines
        case name
        case type
        case markdown
        case mediaType
        case scrollback
        case url
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "html":
            self = .html(
                html: try container.decode(String.self, forKey: .html),
                baseURL: try container.decodeIfPresent(String.self, forKey: .baseURL)
            )
        case "image":
            self = .image(
                data: try container.decode(String.self, forKey: .data),
                mediaType: try container.decode(String.self, forKey: .mediaType),
                alt: try container.decodeIfPresent(String.self, forKey: .alt)
            )
        case "pdf":
            self = .pdf(data: try container.decode(String.self, forKey: .data))
        case "localFile":
            self = .localFile(type: try container.decode(SurfAceContentType.self, forKey: .type),
                              name: try container.decode(String.self, forKey: .name),
                              mediaType: try container.decode(String.self, forKey: .mediaType))
        case "terminal":
            self = .terminal(
                lines: try container.decode([String].self, forKey: .lines),
                scrollback: try container.decode(Int.self, forKey: .scrollback)
            )
        case "markdown":
            self = .markdown(markdown: try container.decode(String.self, forKey: .markdown))
        case "video":
            self = .video(url: try container.decode(String.self, forKey: .url))
        case "canvas":
            self = .canvas(
                color: try container.decodeIfPresent(String.self, forKey: .color),
                grid: try container.decodeIfPresent(Bool.self, forKey: .grid) ?? false
            )
        case "browserURL":
            self = .browserURL(
                url: try container.decode(String.self, forKey: .url),
                allowedSnapshotFallback: try container.decodeIfPresent(Bool.self, forKey: .allowedSnapshotFallback),
                fallbackSnapshotTargetId: try container.decodeIfPresent(String.self, forKey: .fallbackSnapshotTargetId)
            )
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "Unknown SurfAceFramePayload kind")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .html(let html, let baseURL):
            try container.encode("html", forKey: .kind)
            try container.encode(html, forKey: .html)
            try container.encodeIfPresent(baseURL, forKey: .baseURL)
        case .image(let data, let mediaType, let alt):
            try container.encode("image", forKey: .kind)
            try container.encode(data, forKey: .data)
            try container.encode(mediaType, forKey: .mediaType)
            try container.encodeIfPresent(alt, forKey: .alt)
        case .pdf(let data):
            try container.encode("pdf", forKey: .kind)
            try container.encode(data, forKey: .data)
        case .localFile(let type, let name, let mediaType):
            try container.encode("localFile", forKey: .kind)
            try container.encode(type, forKey: .type)
            try container.encode(name, forKey: .name)
            try container.encode(mediaType, forKey: .mediaType)
        case .terminal(let lines, let scrollback):
            try container.encode("terminal", forKey: .kind)
            try container.encode(lines, forKey: .lines)
            try container.encode(scrollback, forKey: .scrollback)
        case .markdown(let markdown):
            try container.encode("markdown", forKey: .kind)
            try container.encode(markdown, forKey: .markdown)
        case .video(let url):
            try container.encode("video", forKey: .kind)
            try container.encode(url, forKey: .url)
        case .canvas(let color, let grid):
            try container.encode("canvas", forKey: .kind)
            try container.encodeIfPresent(color, forKey: .color)
            try container.encode(grid, forKey: .grid)
        case .browserURL(let url, let allowedSnapshotFallback, let fallbackSnapshotTargetId):
            try container.encode("browserURL", forKey: .kind)
            try container.encode(url, forKey: .url)
            try container.encodeIfPresent(allowedSnapshotFallback, forKey: .allowedSnapshotFallback)
            try container.encodeIfPresent(fallbackSnapshotTargetId, forKey: .fallbackSnapshotTargetId)
        }
    }
}

func surfAceLocalContentFile(_ name: String) -> URL {
    URL.applicationSupportDirectory.appending(path: "SurfAce/Outbound/Content", directoryHint: .isDirectory)
        .appendingPathComponent(name)
}

struct SurfAceFrame: Equatable {
    let contentId: String
    let revision: Int
    let contentType: SurfAceContentType
    let payload: SurfAceFramePayload
    let reloadSource: SurfAceContentReloadSource?
    let title: String?
    let senderDisplayName: String?
    let provenanceDisplayName: String?
    let provenanceSessionKey: String?
    let provenanceSource: String?
    let provenanceAgentId: String?
    let provenanceStreamLabel: String?
    let provenancePushedAt: String?
    let scrollable: Bool
    let interactive: Bool

    init(
        contentId: String,
        revision: Int,
        contentType: SurfAceContentType,
        payload: SurfAceFramePayload,
        reloadSource: SurfAceContentReloadSource?,
        title: String?,
        senderDisplayName: String? = nil,
        provenanceDisplayName: String? = nil,
        provenanceSessionKey: String? = nil,
        provenanceSource: String? = nil,
        provenanceAgentId: String? = nil,
        provenanceStreamLabel: String? = nil,
        provenancePushedAt: String? = nil,
        scrollable: Bool,
        interactive: Bool
    ) {
        self.contentId = contentId
        self.revision = revision
        self.contentType = contentType
        self.payload = payload
        self.reloadSource = reloadSource
        self.title = title
        self.senderDisplayName = senderDisplayName
        self.provenanceDisplayName = provenanceDisplayName
        self.provenanceSessionKey = provenanceSessionKey
        self.provenanceSource = provenanceSource
        self.provenanceAgentId = provenanceAgentId
        self.provenanceStreamLabel = provenanceStreamLabel
        self.provenancePushedAt = provenancePushedAt
        self.scrollable = scrollable
        self.interactive = interactive
    }

    static func from(contentId: String, revision: Int, jsonObject: [String: Any]) throws -> SurfAceFrame {
        guard contentId.range(of: #"^ct_[0-9a-f]{8}$"#, options: .regularExpression) != nil else {
            throw SurfAceFrameParseError.invalidContentID
        }
        guard let contentTypeRaw = jsonObject["contentType"] as? String,
              let contentType = SurfAceContentType(rawValue: contentTypeRaw) else {
            throw SurfAceFrameParseError.unsupportedType
        }

        let payload: SurfAceFramePayload
        switch contentType {
        case .html:
            guard let content = jsonObject["content"] as? [String: Any] else {
                throw SurfAceFrameParseError.missingField("content")
            }
            guard let html = content["html"] as? String else {
                throw SurfAceFrameParseError.missingField("content.html")
            }
            payload = .html(html: html, baseURL: content["baseUrl"] as? String)
        case .image:
            guard let content = jsonObject["content"] as? [String: Any] else {
                throw SurfAceFrameParseError.missingField("content")
            }
            guard let data = content["data"] as? String,
                  let mediaType = content["mediaType"] as? String else {
                throw SurfAceFrameParseError.missingField("content.data/mediaType")
            }
            payload = .image(data: data, mediaType: mediaType, alt: content["alt"] as? String)
        case .pdf:
            guard let content = jsonObject["content"] as? [String: Any] else {
                throw SurfAceFrameParseError.missingField("content")
            }
            guard let data = content["data"] as? String else {
                throw SurfAceFrameParseError.missingField("content.data")
            }
            payload = .pdf(data: data)
        case .terminal:
            guard let content = jsonObject["content"] as? [String: Any] else {
                throw SurfAceFrameParseError.missingField("content")
            }
            guard let lines = content["lines"] as? [String],
                  let scrollback = content["scrollback"] as? Int else {
                throw SurfAceFrameParseError.missingField("content.lines/scrollback")
            }
            payload = .terminal(lines: lines, scrollback: scrollback)
        case .markdown:
            guard let content = jsonObject["content"] as? [String: Any] else {
                throw SurfAceFrameParseError.missingField("content")
            }
            guard let markdown = content["markdown"] as? String else {
                throw SurfAceFrameParseError.missingField("content.markdown")
            }
            payload = .markdown(markdown: markdown)
        case .video:
            guard let url = jsonObject["content"] as? String else {
                throw SurfAceFrameParseError.missingField("content")
            }
            payload = .video(url: url)
        case .canvas:
            if let content = jsonObject["content"] as? [String: Any] {
                payload = .canvas(
                    color: content["color"] as? String,
                    grid: content["grid"] as? Bool ?? false
                )
            } else if let content = jsonObject["content"] as? String, content.isEmpty {
                payload = .canvas(color: nil, grid: false)
            } else {
                throw SurfAceFrameParseError.missingField("content")
            }
        }

        let display = jsonObject["display"] as? [String: Any]
        let provenance = display?["provenance"] as? [String: Any]
        return SurfAceFrame(
            contentId: contentId,
            revision: revision,
            contentType: contentType,
            payload: payload,
            reloadSource: SurfAceContentReloadSource.from(jsonObject["reloadSource"] as? [String: Any]),
            title: display?["title"] as? String,
            senderDisplayName: SurfAceFrame.nonEmptyString(display?["senderDisplayName"]),
            provenanceDisplayName: SurfAceFrame.provenanceDisplayName(from: display),
            provenanceSessionKey: SurfAceFrame.nonEmptyString(provenance?["sessionKey"]),
            provenanceSource: SurfAceFrame.nonEmptyString(provenance?["source"]),
            provenanceAgentId: SurfAceFrame.nonEmptyString(provenance?["agentId"]),
            provenanceStreamLabel: SurfAceFrame.nonEmptyString(provenance?["streamLabel"]),
            provenancePushedAt: SurfAceFrame.nonEmptyString(provenance?["pushedAt"]),
            scrollable: display?["scrollable"] as? Bool ?? true,
            interactive: display?["interactive"] as? Bool ?? true
        )
    }

    private static func provenanceDisplayName(from display: [String: Any]?) -> String? {
        guard let provenance = display?["provenance"] as? [String: Any] else { return nil }
        if let displayName = nonEmptyString(provenance["displayName"]) {
            return displayName
        }
        if let streamLabel = nonEmptyString(provenance["streamLabel"]) {
            return streamLabel
        }
        return nil
    }

    private static func nonEmptyString(_ value: Any?) -> String? {
        guard let string = value as? String, !string.isEmpty else { return nil }
        return string
    }
}

struct SurfAceContentReloadSource: Codable, Equatable {
    let kind: String
    let path: String

    static func from(_ payload: [String: Any]?) -> SurfAceContentReloadSource? {
        guard let payload,
              payload["kind"] as? String == "file",
              let path = payload["path"] as? String,
              !path.isEmpty else {
            return nil
        }
        return SurfAceContentReloadSource(kind: "file", path: path)
    }
}

struct SurfAcePoint: Codable, Equatable {
    let x: Double
    let y: Double
}

struct SurfAceRect: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct SurfAceSize: Codable, Equatable {
    let width: Double
    let height: Double
}

struct SurfAceViewport: Codable, Equatable {
    let scrollOffset: SurfAcePoint
    let visibleRect: SurfAceRect
    let contentSize: SurfAceSize
    let zoomLevel: Double
}

struct SurfAceSelection: Codable, Equatable {
    let kind: String
    let text: String?
    let boundingRect: SurfAceRect?
    let position: SurfAcePoint?
    let rect: SurfAceRect?

    static func text(_ text: String, boundingRect: SurfAceRect) -> SurfAceSelection {
        SurfAceSelection(kind: "text", text: text, boundingRect: boundingRect, position: nil, rect: nil)
    }

    static func point(_ position: SurfAcePoint) -> SurfAceSelection {
        SurfAceSelection(kind: "point", text: nil, boundingRect: nil, position: position, rect: nil)
    }

    static func region(_ rect: SurfAceRect, text: String?) -> SurfAceSelection {
        SurfAceSelection(kind: "region", text: text, boundingRect: nil, position: nil, rect: rect)
    }
}

struct SurfAceStrokePoint: Codable, Equatable {
    let x: Double
    let y: Double
    let pressure: Double?
    let timestamp: Int64
}

struct SurfAceStroke: Codable, Equatable {
    let strokeId: String
    let points: [SurfAceStrokePoint]
    let tool: String
}

enum SurfAceAnnotationTransformError: Error, Equatable {
    case drawingStrokeCountMismatch(drawingCount: Int, serializedCount: Int)
}

struct SurfAceAnnotationRemovalResult: Equatable {
    let drawingData: Data
    let strokesById: [String: SurfAceStroke]
    let removedStrokeIds: [String]
    let notFoundStrokeIds: [String]
}

func surfAceRemovingAnnotationStrokes(
    drawingData: Data,
    strokesById: [String: SurfAceStroke],
    requestedStrokeIds: [String]
) throws -> SurfAceAnnotationRemovalResult {
    #if !os(tvOS)
    let drawing = drawingData.isEmpty ? PKDrawing() : try PKDrawing(data: drawingData)
    let orderedStrokeIds = strokesById.keys.sorted()
    guard drawing.strokes.count == orderedStrokeIds.count else {
        throw SurfAceAnnotationTransformError.drawingStrokeCountMismatch(
            drawingCount: drawing.strokes.count,
            serializedCount: orderedStrokeIds.count
        )
    }

    #endif
    var remainingStrokesById = strokesById
    var removedStrokeIds: [String] = []
    var notFoundStrokeIds: [String] = []
    for strokeId in requestedStrokeIds {
        if remainingStrokesById.removeValue(forKey: strokeId) != nil {
            removedStrokeIds.append(strokeId)
        } else {
            notFoundStrokeIds.append(strokeId)
        }
    }

    let transformedDrawingData: Data
    if removedStrokeIds.isEmpty {
        transformedDrawingData = drawingData
    } else {
        #if os(tvOS)
        transformedDrawingData = try JSONEncoder().encode(remainingStrokesById.values.sorted { $0.strokeId < $1.strokeId })
        #else
        let removed = Set(removedStrokeIds)
        let remainingDrawingStrokes = zip(orderedStrokeIds, drawing.strokes).compactMap { strokeId, stroke in
            removed.contains(strokeId) ? nil : stroke
        }
        transformedDrawingData = PKDrawing(strokes: remainingDrawingStrokes).dataRepresentation()
        #endif
    }
    return SurfAceAnnotationRemovalResult(
        drawingData: transformedDrawingData,
        strokesById: remainingStrokesById,
        removedStrokeIds: removedStrokeIds,
        notFoundStrokeIds: notFoundStrokeIds
    )
}

struct SurfAceSurfaceSnapshot {
    let viewport: SurfAceViewport
    let selection: SurfAceSelection?
    let imageBase64: String?
}

struct SurfAcePaneEntry: Codable {
    var contentId: String?
    var revision: Int
    var historyOwnerToken: String?
    var contentType: SurfAceContentType?
    var payload: SurfAceFramePayload?
    var reloadSource: SurfAceContentReloadSource?
    var title: String?
    var senderDisplayName: String?
    var provenanceDisplayName: String?
    var provenanceSessionKey: String?
    var provenanceSource: String?
    var provenanceAgentId: String?
    var provenanceStreamLabel: String?
    var provenancePushedAt: String?
    var provenanceControllerProductName: String?
    var scrollable: Bool
    var interactive: Bool
    var url: String?
    var requiresLiveBrowserDocument: Bool?
    var drawingData: Data
    var strokesById: [String: SurfAceStroke]

    init(
        contentId: String?,
        revision: Int,
        historyOwnerToken: String?,
        contentType: SurfAceContentType?,
        payload: SurfAceFramePayload?,
        reloadSource: SurfAceContentReloadSource? = nil,
        title: String?,
        senderDisplayName: String? = nil,
        provenanceDisplayName: String? = nil,
        provenanceSessionKey: String? = nil,
        provenanceSource: String? = nil,
        provenanceAgentId: String? = nil,
        provenanceStreamLabel: String? = nil,
        provenancePushedAt: String? = nil,
        provenanceControllerProductName: String? = nil,
        scrollable: Bool,
        interactive: Bool,
        url: String?,
        drawingData: Data,
        strokesById: [String: SurfAceStroke]
    ) {
        self.contentId = contentId
        self.revision = revision
        self.historyOwnerToken = historyOwnerToken
        self.contentType = contentType
        self.payload = payload
        self.reloadSource = reloadSource
        self.title = title
        self.senderDisplayName = senderDisplayName
        self.provenanceDisplayName = provenanceDisplayName
        self.provenanceSessionKey = provenanceSessionKey
        self.provenanceSource = provenanceSource
        self.provenanceAgentId = provenanceAgentId
        self.provenanceStreamLabel = provenanceStreamLabel
        self.provenancePushedAt = provenancePushedAt
        self.provenanceControllerProductName = provenanceControllerProductName
        self.scrollable = scrollable
        self.interactive = interactive
        self.url = url
        self.drawingData = drawingData
        self.strokesById = strokesById
    }

    static func empty(revision: Int = 0, historyOwnerToken: String? = nil) -> SurfAcePaneEntry {
        SurfAcePaneEntry(
            contentId: nil,
            revision: revision,
            historyOwnerToken: historyOwnerToken,
            contentType: nil,
            payload: nil,
            reloadSource: nil,
            title: nil,
            senderDisplayName: nil,
            provenanceDisplayName: nil,
            provenanceSessionKey: nil,
            provenanceSource: nil,
            provenanceAgentId: nil,
            provenanceStreamLabel: nil,
            provenancePushedAt: nil,
            provenanceControllerProductName: nil,
            scrollable: true,
            interactive: true,
            url: nil,
            drawingData: Data(),
            strokesById: [:]
        )
    }

    static func from(frame: SurfAceFrame, historyOwnerToken: String? = nil) -> SurfAcePaneEntry {
        SurfAcePaneEntry(
            contentId: frame.contentId,
            revision: frame.revision,
            historyOwnerToken: historyOwnerToken,
            contentType: frame.contentType,
            payload: frame.payload,
            reloadSource: frame.reloadSource,
            title: frame.title,
            senderDisplayName: frame.senderDisplayName,
            provenanceDisplayName: frame.provenanceDisplayName,
            provenanceSessionKey: frame.provenanceSessionKey,
            provenanceSource: frame.provenanceSource,
            provenanceAgentId: frame.provenanceAgentId,
            provenanceStreamLabel: frame.provenanceStreamLabel,
            provenancePushedAt: frame.provenancePushedAt,
            provenanceControllerProductName: frame.senderDisplayName,
            scrollable: frame.scrollable,
            interactive: frame.interactive,
            url: nil,
            drawingData: Data(),
            strokesById: [:]
        )
    }

    static func browserURL(
        targetId: String,
        targetEpoch: Int,
        url: String,
        title: String? = nil,
        allowedSnapshotFallback: Bool? = nil,
        fallbackSnapshotTargetId: String? = nil
    ) -> SurfAcePaneEntry {
        SurfAcePaneEntry(
            contentId: nil,
            revision: targetEpoch,
            historyOwnerToken: nil,
            contentType: nil,
            payload: .browserURL(
                url: url,
                allowedSnapshotFallback: allowedSnapshotFallback,
                fallbackSnapshotTargetId: fallbackSnapshotTargetId
            ),
            reloadSource: nil,
            title: title,
            senderDisplayName: nil,
            provenanceDisplayName: nil,
            provenanceSessionKey: nil,
            provenanceSource: nil,
            provenanceAgentId: nil,
            provenanceStreamLabel: nil,
            provenancePushedAt: nil,
            provenanceControllerProductName: nil,
            scrollable: true,
            interactive: true,
            url: url,
            drawingData: Data(),
            strokesById: [:]
        )
    }
}

func surfAceEntryIsVisibleEmpty(_ entry: SurfAcePaneEntry) -> Bool {
    entry.contentId == nil && entry.contentType == nil && entry.payload == nil && entry.url == nil
}

struct SurfAcePaneTargetState: Codable, Equatable {
    var targetId: String
    var targetKind: String
    var paneLineageId: String
    var targetEpoch: Int
    var restorePolicy: String
    var currentState: String
    var targetHeader: [String: Any]?
    var targetPayload: [String: Any]?
    var lastApplyEvidence: [String: Any]?

    private enum CodingKeys: String, CodingKey {
        case currentState
        case lastApplyEvidence
        case paneLineageId
        case restorePolicy
        case targetHeader
        case targetEpoch
        case targetId
        case targetKind
        case targetPayload
    }

    init(
        targetId: String,
        targetKind: String,
        paneLineageId: String,
        targetEpoch: Int,
        restorePolicy: String,
        currentState: String,
        targetHeader: [String: Any]? = nil,
        targetPayload: [String: Any]? = nil,
        lastApplyEvidence: [String: Any]? = nil
    ) {
        self.targetId = targetId
        self.targetKind = targetKind
        self.paneLineageId = paneLineageId
        self.targetEpoch = targetEpoch
        self.restorePolicy = restorePolicy
        self.currentState = currentState
        self.targetHeader = targetHeader
        self.targetPayload = targetPayload
        self.lastApplyEvidence = lastApplyEvidence
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.targetId = try container.decode(String.self, forKey: .targetId)
        self.targetKind = try container.decode(String.self, forKey: .targetKind)
        self.paneLineageId = try container.decode(String.self, forKey: .paneLineageId)
        self.targetEpoch = try container.decode(Int.self, forKey: .targetEpoch)
        self.restorePolicy = try container.decode(String.self, forKey: .restorePolicy)
        self.currentState = try container.decode(String.self, forKey: .currentState)
        self.targetHeader = try container.decodeIfPresent(SurfAceJSONValue.self, forKey: .targetHeader)?.value as? [String: Any]
        self.targetPayload = try container.decodeIfPresent(SurfAceJSONValue.self, forKey: .targetPayload)?.value as? [String: Any]
        self.lastApplyEvidence = try container.decodeIfPresent(SurfAceJSONValue.self, forKey: .lastApplyEvidence)?.value as? [String: Any]
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(targetId, forKey: .targetId)
        try container.encode(targetKind, forKey: .targetKind)
        try container.encode(paneLineageId, forKey: .paneLineageId)
        try container.encode(targetEpoch, forKey: .targetEpoch)
        try container.encode(restorePolicy, forKey: .restorePolicy)
        try container.encode(currentState, forKey: .currentState)
        try container.encodeIfPresent(targetHeader.map(SurfAceJSONValue.init), forKey: .targetHeader)
        try container.encodeIfPresent(targetPayload.map(SurfAceJSONValue.init), forKey: .targetPayload)
        try container.encodeIfPresent(lastApplyEvidence.map(SurfAceJSONValue.init), forKey: .lastApplyEvidence)
    }

    static func == (lhs: SurfAcePaneTargetState, rhs: SurfAcePaneTargetState) -> Bool {
        lhs.targetId == rhs.targetId &&
        lhs.targetKind == rhs.targetKind &&
        lhs.paneLineageId == rhs.paneLineageId &&
        lhs.targetEpoch == rhs.targetEpoch &&
        lhs.restorePolicy == rhs.restorePolicy &&
        lhs.currentState == rhs.currentState
    }
}

enum SurfAceLayoutDirection: String, Codable {
    case horizontal
    case vertical
}

enum SurfAcePersistedPaneLayoutNode: Codable {
    case empty
    case leaf(Int, weight: Double? = nil)
    case split(direction: SurfAceLayoutDirection, children: [SurfAcePersistedPaneLayoutNode], weight: Double? = nil)

    private enum CodingKeys: String, CodingKey {
        case children
        case direction
        case kind
        case paneId
        case weight
    }

    private enum Kind: String, Codable {
        case empty
        case leaf
        case split
    }

    init(from runtimeNode: SurfAcePaneLayoutNode) {
        switch runtimeNode {
        case .empty:
            self = .empty
        case .leaf(let paneId, let weight):
            self = .leaf(paneId, weight: weight)
        case .split(let direction, let children, let weight):
            self = .split(
                direction: direction,
                children: children.map(SurfAcePersistedPaneLayoutNode.init(from:)),
                weight: weight
            )
        }
    }

    var runtimeNode: SurfAcePaneLayoutNode {
        switch self {
        case .empty:
            return .empty
        case .leaf(let paneId, let weight):
            return .leaf(paneId, weight: weight)
        case .split(let direction, let children, let weight):
            return .split(direction: direction, children: children.map(\.runtimeNode), weight: weight)
        }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .empty:
            self = .empty
        case .leaf:
            self = .leaf(
                try container.decode(Int.self, forKey: .paneId),
                weight: try container.decodeIfPresent(Double.self, forKey: .weight)
            )
        case .split:
            self = .split(
                direction: try container.decode(SurfAceLayoutDirection.self, forKey: .direction),
                children: try container.decode([SurfAcePersistedPaneLayoutNode].self, forKey: .children),
                weight: try container.decodeIfPresent(Double.self, forKey: .weight)
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .empty:
            try container.encode(Kind.empty, forKey: .kind)
        case .leaf(let paneId, let weight):
            try container.encode(Kind.leaf, forKey: .kind)
            try container.encode(paneId, forKey: .paneId)
            try container.encodeIfPresent(weight, forKey: .weight)
        case .split(let direction, let children, let weight):
            try container.encode(Kind.split, forKey: .kind)
            try container.encode(direction, forKey: .direction)
            try container.encode(children, forKey: .children)
            try container.encodeIfPresent(weight, forKey: .weight)
        }
    }
}

indirect enum SurfAcePaneLayoutNode {
    case empty
    case leaf(Int, weight: Double? = nil)
    case split(direction: SurfAceLayoutDirection, children: [SurfAcePaneLayoutNode], weight: Double? = nil)

    var layoutIdentity: String {
        switch self {
        case .empty:
            return "empty"
        case .leaf(let paneId, _):
            return "leaf:\(paneId)"
        case .split(let direction, let children, _):
            let childIdentity = children.map(\.layoutIdentity).joined(separator: "|")
            return "split:\(direction.rawValue):[\(childIdentity)]"
        }
    }

    var paneIDs: [Int] {
        switch self {
        case .empty:
            return []
        case .leaf(let paneId, _):
            return [paneId]
        case .split(_, let children, _):
            return children.flatMap(\.paneIDs)
        }
    }

    func node(at path: [Int]) -> SurfAcePaneLayoutNode? {
        guard let first = path.first else { return self }
        guard case .split(_, let children, _) = self,
              children.indices.contains(first) else { return nil }
        return children[first].node(at: Array(path.dropFirst()))
    }

    func replacingLeaf(paneId: Int, with replacement: SurfAcePaneLayoutNode) -> SurfAcePaneLayoutNode {
        switch self {
        case .empty:
            return self
        case .leaf(let currentPaneId, _):
            return currentPaneId == paneId ? replacement : self
        case .split(let direction, let children, let weight):
            return .split(
                direction: direction,
                children: children.map { $0.replacingLeaf(paneId: paneId, with: replacement) },
                weight: weight
            )
        }
    }

    func replacingPaneID(from sourcePaneID: Int, to destinationPaneID: Int) -> SurfAcePaneLayoutNode {
        switch self {
        case .empty:
            return self
        case .leaf(let paneId, let weight):
            return .leaf(paneId == sourcePaneID ? destinationPaneID : paneId, weight: weight)
        case .split(let direction, let children, let weight):
            return .split(
                direction: direction,
                children: children.map { $0.replacingPaneID(from: sourcePaneID, to: destinationPaneID) },
                weight: weight
            )
        }
    }

    func removingLeaf(paneId: Int) -> SurfAcePaneLayoutNode? {
        switch self {
        case .empty:
            return self
        case .leaf(let currentPaneId, _):
            return currentPaneId == paneId ? nil : self
        case .split(let direction, let children, let weight):
            let remaining = children.compactMap { $0.removingLeaf(paneId: paneId) }
            if remaining.isEmpty {
                return nil
            }
            if remaining.count == 1 {
                return remaining[0]
            }
            return .split(direction: direction, children: remaining, weight: weight)
        }
    }

    var layoutWeight: Double {
        switch self {
        case .empty:
            return 1
        case .leaf(_, let weight), .split(_, _, let weight):
            guard let weight, weight.isFinite, weight > 0 else { return 1 }
            return weight
        }
    }

    func updatingSplitWeights(path: [Int], weights: [Double]) -> SurfAcePaneLayoutNode {
        guard case .split(let direction, let children, let weight) = self else { return self }
        guard let first = path.first else {
            let updatedChildren = children.enumerated().map { index, child in
                child.withWeight(max(0.05, weights.indices.contains(index) ? weights[index] : child.layoutWeight))
            }
            return .split(direction: direction, children: updatedChildren, weight: weight)
        }
        let rest = Array(path.dropFirst())
        let updatedChildren = children.enumerated().map { index, child in
            index == first ? child.updatingSplitWeights(path: rest, weights: weights) : child
        }
        return .split(direction: direction, children: updatedChildren, weight: weight)
    }

    private func withWeight(_ nextWeight: Double) -> SurfAcePaneLayoutNode {
        switch self {
        case .empty:
            return self
        case .leaf(let paneId, _):
            return .leaf(paneId, weight: nextWeight)
        case .split(let direction, let children, _):
            return .split(direction: direction, children: children, weight: nextWeight)
        }
    }
}

struct SurfAcePersistedPaneTopology: Codable {
    var annotationMode: Bool?
    var backStack: [SurfAcePaneEntry]?
    var currentEntry: SurfAcePaneEntry?
    var currentTarget: SurfAcePaneTargetState?
    var forwardStack: [SurfAcePaneEntry]?
    var paneLabel: Int
    var paneLineageId: String
    var paneId: Int
    var name: String?

    @MainActor
    init(pane: SurfAcePaneModel) {
        self.annotationMode = pane.annotationMode
        self.backStack = pane.backStack
        self.currentEntry = pane.currentEntry
        self.currentTarget = pane.currentTarget
        self.forwardStack = pane.forwardStack
        self.paneId = pane.paneId
        self.paneLineageId = pane.paneLineageId
        self.paneLabel = pane.paneLabel
        self.name = pane.name
    }

    @MainActor
    func makePane() -> SurfAcePaneModel {
        let pane = SurfAcePaneModel(paneId: paneId, paneLineageId: paneLineageId, paneLabel: paneLabel, name: name)
        pane.annotationMode = annotationMode ?? false
        pane.backStack = backStack ?? []
        pane.currentEntry = currentEntry ?? .empty()
        pane.forwardStack = forwardStack ?? []
        pane.currentTarget = currentTarget
        return pane
    }
}

struct SurfAcePersistedSurfaceTopology: Codable {
    var windowLabel: String
    var name: String
    var paneLayout: SurfAcePersistedPaneLayoutNode
    var panes: [SurfAcePersistedPaneTopology]

    @MainActor
    init(surface: SurfAceSurfaceModel) {
        self.windowLabel = surface.windowLabel
        self.name = surface.name
        self.paneLayout = SurfAcePersistedPaneLayoutNode(from: surface.paneLayout)
        self.panes = surface.panes.map(SurfAcePersistedPaneTopology.init(pane:))
    }

    @MainActor
    func apply(to surface: SurfAceSurfaceModel) {
        let restoredPanes = Dictionary(
            uniqueKeysWithValues: panes.map { pane in
                let restoredPane = pane.makePane()
                return (restoredPane.paneId, restoredPane)
            }
        )
        guard !restoredPanes.isEmpty else { return }
        surface.windowLabel = windowLabel
        surface.name = name
        surface.panesById = restoredPanes
        surface.paneLayout = paneLayout.runtimeNode
        surface.providerTopologyInitialized = true
    }
}

@MainActor
protocol SurfAcePaneBridging: AnyObject {
    func render(entry: SurfAcePaneEntry?, restoreViewport: SurfAceViewport?)
    func adoptBrowserEntry(_ entry: SurfAcePaneEntry) -> Bool
    func retainBrowserResponses(for entryIDs: Set<String>)
    func observeBrowserPresentation(contentId: String)
    func reloadBrowserURL()
    func renderBrowserURL(entry: SurfAcePaneEntry) async -> SurfAceBrowserNavigationResult
    func setContentScale(_ scale: CGFloat)
    func setInteraction(annotationMode: Bool, fingerDrawEnabled: Bool)
    func restoreDrawing(from drawingData: Data, strokes: [SurfAceStroke]) -> Bool
    func restoreDrawingStrokes(_ strokes: [SurfAceStroke]) -> Bool
    func setAnnotationBackground(_ image: Data?)
    func captureDrawingData() -> Data
    func captureStrokes() -> [SurfAceStroke]
    func fetchSnapshot() async -> SurfAceSurfaceSnapshot?
    func fetchAnnotationBackgroundSnapshot() async -> SurfAceSurfaceSnapshot?
    func fetchSnapshotMetadata() async -> SurfAceSurfaceSnapshot?
    func applyHTMLPatch(_ patch: SurfAceFramePatchRequest) async -> SurfAceHTMLPatchResult
    func removeDrawingStrokeIDs(_ strokeIDs: [String])
    func clearDrawings()
    func browserGoBack()
    func browserGoForward()
    func setBrowserNavigationStateChangeHandler(_ handler: ((_ canGoBack: Bool, _ canGoForward: Bool) -> Void)?)
}

extension SurfAcePaneBridging {
    func setAnnotationBackground(_ image: Data?) {}
    func adoptBrowserEntry(_ entry: SurfAcePaneEntry) -> Bool { false }
    func retainBrowserResponses(for entryIDs: Set<String>) {}
    func observeBrowserPresentation(contentId: String) {}
    func captureStrokes() -> [SurfAceStroke] { [] }
    func fetchAnnotationBackgroundSnapshot() async -> SurfAceSurfaceSnapshot? { nil }
    func reloadBrowserURL() {}
    func setContentScale(_ scale: CGFloat) {}
    func browserGoBack() {}
    func browserGoForward() {}
    func setBrowserNavigationStateChangeHandler(_ handler: ((_ canGoBack: Bool, _ canGoForward: Bool) -> Void)?) {}
}

struct SurfAceBrowserNavigationResult {
    var errorMessage: String?
    var errorDomain: String? = nil
    var errorCode: Int? = nil
    var status: String
    var url: String
}

struct SurfAceRenderDiagnostics: Equatable {
    var bridgeAttached: Bool
    var contentId: String?
    var contentType: SurfAceContentType?
    var revision: Int
    var status: String
    var message: String?

    var payload: [String: Any] {
        var payload: [String: Any] = [
            "bridgeAttached": bridgeAttached,
            "revision": revision,
            "status": status,
        ]
        if let contentId {
            payload["contentId"] = contentId
        }
        if let contentType {
            payload["contentType"] = contentType.rawValue
        }
        if let message {
            payload["message"] = message
        }
        return payload
    }
}

let surfAcePaneSplitSpacing: CGFloat = 1

struct SurfAcePaneGeometrySnapshot: Equatable {
    static let coordinateSpace = "surface_logical"

    let paneId: Int
    let paneInstanceId: String
    let topologyEpoch: Int
    let surfaceEpoch: Int
    let geometryRevision: Int
    let coordinateSpace: String
    let surfaceBounds: CGRect
    let paneFrame: CGRect
    let contentViewport: CGRect
    let splitSpacing: CGFloat
    let scale: CGFloat

    func withGeometryRevision(_ geometryRevision: Int) -> SurfAcePaneGeometrySnapshot {
        SurfAcePaneGeometrySnapshot(
            paneId: paneId,
            paneInstanceId: paneInstanceId,
            topologyEpoch: topologyEpoch,
            surfaceEpoch: surfaceEpoch,
            geometryRevision: geometryRevision,
            coordinateSpace: coordinateSpace,
            surfaceBounds: surfaceBounds,
            paneFrame: paneFrame,
            contentViewport: contentViewport,
            splitSpacing: splitSpacing,
            scale: scale
        )
    }
}

@MainActor
@Observable
final class SurfAcePaneModel {
    var paneId: Int
    var paneLineageId: String
    var paneLabel: Int
    var name: String?
    var backStack: [SurfAcePaneEntry]
    var currentEntry: SurfAcePaneEntry
    #if os(tvOS)
    var htmlDiagnostic: SurfAceTVHTMLDiagnostic?
    #endif
    var contentScale: CGFloat = 1
    var forwardStack: [SurfAcePaneEntry]
    var annotationMode = false
    var fingerDrawEnabled = false
    var isDrawingFlushSending = false
    // Admission happens synchronously, before the mode task can suspend.
    struct AnnotationDoneContext: Equatable, Sendable {
        var generation: Int
        var paneInstanceId: String
        var paneLineageId: String
        var contentId: String?
        var revision: Int
        var historyOwnerToken: String?
    }
    var annotationDoneGeneration = 0
    var annotationDoneContext: AnnotationDoneContext?
    var annotationDonePending = false
    var annotationDoneSpinning = false
    var annotationDoneError: String?
    var annotationDeliveryStatus: String?
    var noteReplies: [String] = []
    var drawingRestoreWarningVisible = false
    var toast: String?
    var lastViewport = SurfAceViewport(
        scrollOffset: SurfAcePoint(x: 0, y: 0),
        visibleRect: SurfAceRect(x: 0, y: 0, width: 1, height: 1),
        contentSize: SurfAceSize(width: 1, height: 1),
        zoomLevel: 1
    )
    var lastVisibleText = ""
    var lastSelection: SurfAceSelection?
    var pendingSnapshotHintReason: String?
    var lastNavigationURL: String?
    var lastPage: (page: Int, totalPages: Int, pageText: String?)?
    var lastMeasuredSize = CGSize(width: 1, height: 1)
    var geometrySnapshot: SurfAcePaneGeometrySnapshot?
    var coveredForPresentation = false
    var pendingFlushStrokes: [SurfAceStroke] = []
    var deliveredClosedFrameCount = 0
    var firstPendingStrokeAt: Int64?
    var lastPendingStrokeAt: Int64?
    var lastSuccessfulFlushAt: Date?
    var pendingAnnotationCommit = false
    var currentTarget: SurfAcePaneTargetState?
    var lastRenderDiagnostics = SurfAceRenderDiagnostics(
        bridgeAttached: false,
        contentId: nil,
        contentType: nil,
        revision: 0,
        status: "idle",
        message: nil
    )
    @ObservationIgnored var pendingFlushTask: Task<Void, Never>?
    @ObservationIgnored weak var bridge: (any SurfAcePaneBridging)?
    // A topology edit may rebuild SwiftUI ancestors while this pane survives.
    // Keep its UIKit/WebKit host with the pane model so a reparent does not
    // discard the live document and its in-page state.
    #if os(tvOS)
    @ObservationIgnored var retainedHostView: SurfAceTVPaneView?
    #else
    @ObservationIgnored var retainedHostView: SurfAceSurfaceHostView?
    #endif
    let paneInstanceId: String

    init(paneId: Int, paneLineageId: String = "pl_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())", paneLabel: Int? = nil, name: String? = nil) {
        self.paneId = paneId
        self.paneLineageId = paneLineageId
        self.paneLabel = paneLabel ?? 0
        self.name = name
        self.paneInstanceId = UUID().uuidString
        self.backStack = []
        self.currentEntry = .empty()
        self.forwardStack = []
    }

    /// The caller must admit Done before scheduling any async dependencies.
    func beginAnnotationDone() -> Int? {
        guard !annotationDonePending else { return nil }
        annotationDoneGeneration += 1
        annotationDonePending = true
        annotationDoneSpinning = true
        annotationDoneError = nil
        annotationDoneContext = .init(generation: annotationDoneGeneration,
                                      paneInstanceId: paneInstanceId, paneLineageId: paneLineageId,
                                      contentId: currentEntry.contentId, revision: currentEntry.revision,
                                      historyOwnerToken: currentEntry.historyOwnerToken)
        return annotationDoneGeneration
    }

    func matchesAnnotationDone(_ context: AnnotationDoneContext) -> Bool {
        annotationDonePending && annotationDoneContext == context
            && annotationDoneGeneration == context.generation
            && paneInstanceId == context.paneInstanceId && paneLineageId == context.paneLineageId
            && currentEntry.contentId == context.contentId && currentEntry.revision == context.revision
            && currentEntry.historyOwnerToken == context.historyOwnerToken
    }

    func retireAnnotationDone(generation: Int) {
        guard annotationDoneGeneration == generation else { return }
        annotationDoneGeneration += 1
        annotationDoneContext = nil
        annotationDonePending = false
        annotationDoneSpinning = false
        annotationDoneError = nil
    }

    func annotationDoneWaitExpired(generation: Int) {
        guard annotationDonePending, annotationDoneGeneration == generation else { return }
        // A wait notice must not cancel persistence or admit a duplicate submit.
        annotationDoneSpinning = false
        annotationDoneError = "Saving is still pending. Your drawings are retained."
    }

    @discardableResult
    func finishAnnotationDone(generation: Int, failed: Bool, localSaveProven: Bool = false) -> Bool {
        guard annotationDoneGeneration == generation, let context = annotationDoneContext else { return false }
        guard matchesAnnotationDone(context) else {
            retireAnnotationDone(generation: generation)
            return false
        }
        annotationDoneContext = nil
        annotationDonePending = false
        annotationDoneSpinning = false
        annotationDoneError = failed ? "Save could not be confirmed. Your drawings are retained; try Done again." : nil
        if !failed {
            annotationDeliveryStatus = localSaveProven ? "Saved on device" : "Local save not verified"
        }
        return true
    }

    var labelText: String { paneLabel > 0 ? "\(paneLabel)" : "" }
    func displayId(windowLabel: String) -> String {
        labelText
    }
    func visibleAddress(windowLabel: String) -> String {
        displayId(windowLabel: windowLabel)
    }
    var activeContentId: String? { currentEntry.contentId }
    var activeContentType: SurfAceContentType? { currentEntry.contentType }
    var currentRevision: Int { currentEntry.revision }
    var canGoBack: Bool { !backStack.isEmpty }
    var canGoForward: Bool { !forwardStack.isEmpty }
    var canReload: Bool {
        guard !annotationMode else { return false }
        if case .browserURL = currentEntry.payload {
            return true
        }
        return false
    }
    var browserControlsAvailable: Bool { canReload }
    var canBrowserGoBack: Bool = false
    var canBrowserGoForward: Bool = false
    var activeStrokes: [SurfAceStroke] { currentEntry.strokesById.values.sorted { $0.strokeId < $1.strokeId } }

    func currentOwnerDisplayName() -> String? {
        if let title = currentEntry.title,
           !title.isEmpty {
            return title
        }
        return nil
    }

    func currentProvenanceDisplayName() -> String? {
        if let senderDisplayName = currentEntry.senderDisplayName,
           !senderDisplayName.isEmpty {
            return senderDisplayName
        }
        if let displayName = currentEntry.provenanceDisplayName,
           !displayName.isEmpty {
            return displayName
        }
        if let streamLabel = currentEntry.provenanceStreamLabel,
           !streamLabel.isEmpty {
            return streamLabel
        }
        if let sessionKey = currentEntry.provenanceSessionKey,
           !sessionKey.isEmpty {
            return sessionKey
        }
        return nil
    }

    func currentCompositeProvenance(locale: Locale = .current) -> SurfAceCompositeProvenance {
        let chat = currentProvenanceDisplayName()
        let provider = currentEntry.provenanceControllerProductName
        return SurfAceCompositeProvenance(
            friendlyChatName: chat,
            controllerProductName: provider,
            locale: locale
        )
    }

    func currentChromeDisplayName() -> String? {
        currentProvenanceDisplayName()
    }
}

enum SurfAceProvenanceWidthClass: Equatable {
    case composite
    case collapsed
    case hidden
}

struct SurfAceCompositeProvenance: Equatable {
    let friendlyChatName: String
    let controllerProductName: String

    init(friendlyChatName: String?, controllerProductName: String?, locale: Locale = .current) {
        self.friendlyChatName = Self.component(
            friendlyChatName,
            fallback: Self.localizedFallback(chat: true, locale: locale)
        )
        self.controllerProductName = Self.component(
            controllerProductName,
            fallback: Self.localizedFallback(chat: false, locale: locale)
        )
    }

    var visualLabel: String {
        "\u{2068}\(friendlyChatName)\u{2069} — \u{2068}\(controllerProductName)\u{2069}"
    }

    var plainLabel: String { "\(friendlyChatName) — \(controllerProductName)" }

    var accessibilityLabel: String {
        "Pushed by \(friendlyChatName), using \(controllerProductName)"
    }

    func widthClass(
        availableWidth: CGFloat,
        compositeMinimumWidth: CGFloat,
        collapsedMinimumWidth: CGFloat
    ) -> SurfAceProvenanceWidthClass {
        if availableWidth >= compositeMinimumWidth { return .composite }
        if availableWidth >= collapsedMinimumWidth { return .collapsed }
        return .hidden
    }

    private static func component(_ value: String?, fallback: String) -> String {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? fallback : trimmed
    }

    private static func localizedFallback(chat: Bool, locale: Locale) -> String {
        switch locale.language.languageCode?.identifier {
        case "es": return chat ? "Chat desconocido" : "Proveedor desconocido"
        default: return chat ? "Unknown chat" : "Unknown provider"
        }
    }
}

@MainActor
@Observable
final class SurfAceSurfaceModel {
    let sceneKey: String
    var surfaceId: String
    var windowLabel: String
    var name: String
    var providerName: String?
    var paneLayout: SurfAcePaneLayoutNode
    var panesById: [Int: SurfAcePaneModel]
    var activeKeyboardPaneId: Int?
    var providerTopologyInitialized = false
    var connectionBarState: SurfAceConnectionBarState = .disconnected
    var centralConnectionError: String?
    var registryClaimsPending = 0
    var registryLabelWritesPending = 0
    var registryLabelStatus: String? {
        if registryLabelWritesPending > 0 { return "Label claim waiting on local persistence" }
        if registryClaimsPending > 0 { return "Label claim pending" }
        return nil
    }
    var viewportSize = CGSize(width: 1, height: 1)
    var viewportScale: CGFloat = 1
    var surfaceEpoch = 0
    var topologyEpoch = 0
    var geometryRevision = 0
    var lastError: String?

    init(sceneKey: String, surfaceId: String, windowLabel: String, name: String) {
        self.sceneKey = sceneKey
        self.surfaceId = surfaceId
        self.windowLabel = windowLabel
        self.name = name
        let initialPane = SurfAcePaneModel(paneId: 1, paneLabel: 0)
        self.panesById = [initialPane.paneId: initialPane]
        self.paneLayout = .leaf(initialPane.paneId)
        self.activeKeyboardPaneId = initialPane.paneId
    }

    var panes: [SurfAcePaneModel] { paneLayout.paneIDs.compactMap { panesById[$0] } }
    var pendingEventCount: Int { panes.reduce(0) { $0 + ($1.pendingFlushStrokes.isEmpty ? 0 : 1) } }
}

struct SurfAceIdentityMapping: Codable {
    var surfacesBySceneKey: [String: StoredSurfaceIdentity] = [:]
}

struct StoredSurfaceIdentity: Codable {
    var surfaceId: String
}

extension CGRect {
    var surfAceRect: SurfAceRect {
        SurfAceRect(
            x: Double(origin.x),
            y: Double(origin.y),
            width: Double(size.width),
            height: Double(size.height)
        )
    }
}
