#if !os(tvOS)
import Foundation
import UIKit
import WebKit

enum SurfAceBrowserControl {
    static let contentWorldName = "surf-ace-browser-control"
    static let messageHandlerName = "surfAceBrowserControl"

    static let webViewContentKinds: Set<String> = [
        "url", "html", "markdown", "image", "video", "canvas", "terminal"
    ]

    static let interactiveRoles: Set<String> = [
        "button", "link", "checkbox", "radio", "switch", "textbox", "searchbox",
        "combobox", "listbox", "option", "menuitem", "menuitemcheckbox",
        "menuitemradio", "tab", "slider", "spinbutton", "treeitem"
    ]

    static let validKeyModifiers: Set<String> = ["Shift", "Control", "Alt", "Meta"]

    @MainActor
    static var contentWorld: WKContentWorld {
        WKContentWorld.world(name: contentWorldName)
    }

    @MainActor
    private static var cachedScriptSource: String?

    @MainActor
    static func scriptSource() -> String? {
        if let cachedScriptSource {
            return cachedScriptSource
        }
        let bundles: [Bundle] = [Bundle.main, Bundle(for: SurfAceBrowserWebViewRegistry.self)]
        for bundle in bundles {
            if let url = bundle.url(forResource: "browser-control", withExtension: "js"),
               let source = try? String(contentsOf: url, encoding: .utf8),
               !source.isEmpty {
                cachedScriptSource = source
                return source
            }
        }
        return nil
    }

    static func isBrowserAction(_ action: String) -> Bool {
        SurfAceFeatureFlags.browserControlActions.contains(action)
    }

    static func entryKind(for material: SurfAceLocklessPaneMaterial) -> (isWebView: Bool, kind: String) {
        guard let contentType = material.history.visible.contentType,
              material.history.visible.contentId != nil else {
            return (false, "empty")
        }
        let content = material.history.visible.content.fleetObject ?? [:]
        let payload = content["payload"]?.fleetObject ?? content
        var kind = payload["kind"]?.fleetString == "browserURL" ? "url" : contentType
        if kind == "localFile", let fileType = payload["type"]?.fleetString {
            kind = fileType
        }
        return (webViewContentKinds.contains(kind), kind)
    }

    static func isValidKeyExpression(_ expression: String) -> Bool {
        guard !expression.isEmpty else { return false }
        var rest = Substring(expression)
        while let plusIndex = rest.firstIndex(of: "+") {
            if plusIndex == rest.startIndex {
                return rest == "+"
            }
            let modifier = String(rest[..<plusIndex])
            guard validKeyModifiers.contains(modifier) else { return false }
            rest = rest[rest.index(after: plusIndex)...]
            if rest.isEmpty { return false }
            if rest == "+" { return true }
        }
        return !rest.isEmpty
    }

    static func originString(for urlString: String) -> String {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host else {
            return ""
        }
        if let port = url.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }
}

// MARK: - Per-WKWebView Frame Registry

@MainActor
final class SurfAceBrowserWebViewRegistry {
    struct RegisteredFrame {
        let token: String
        let frameInfo: WKFrameInfo
        var url: String
        var origin: String
        let isMain: Bool
    }

    struct StitchedChild {
        let childToken: String
        var contentRect: CGRect
    }

    @MainActor
    final class WebViewState {
        var mainFrameToken: String?
        var framesByToken: [String: RegisteredFrame] = [:]
        var stitchedChildren: [String: [Int: StitchedChild]] = [:]
        var parentByChildToken: [String: (parentToken: String, ownerLocalId: Int)] = [:]
        var pendingStitchContinuations: [String: CheckedContinuation<String?, Never>] = [:]
        var pendingStitchMeta: [String: (parentToken: String, ownerLocalId: Int, contentRect: CGRect)] = [:]
        var earlyStitchReplies: [String: String] = [:]
        var activeStitchOperations: Set<UUID> = []
        var expiredStitchNonces: Set<String> = []

        func cancelPendingStitches() {
            let continuations = pendingStitchContinuations
            pendingStitchContinuations.removeAll()
            pendingStitchMeta.removeAll()
            earlyStitchReplies.removeAll()
            activeStitchOperations.removeAll()
            expiredStitchNonces.removeAll()
            for continuation in continuations.values {
                continuation.resume(returning: nil)
            }
        }
    }

    private let states = NSMapTable<WKWebView, WebViewState>.weakToStrongObjects()

    func state(for webView: WKWebView) -> WebViewState {
        if let existing = states.object(forKey: webView) {
            return existing
        }
        let created = WebViewState()
        states.setObject(created, forKey: webView)
        return created
    }

    func existingState(for webView: WKWebView) -> WebViewState? {
        states.object(forKey: webView)
    }

    func mainFrameToken(for webView: WKWebView) -> String? {
        states.object(forKey: webView)?.mainFrameToken
    }

    func handleScriptMessage(
        _ message: WKScriptMessage,
        onFramesInvalidated: ((WKWebView, [String]) -> Void)?
    ) {
        guard let webView = message.webView,
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            return
        }
        let state = self.state(for: webView)
        switch type {
        case "frame":
            guard let token = body["token"] as? String, !token.isEmpty else { return }
            let url = (body["url"] as? String) ?? message.frameInfo.request.url?.absoluteString ?? ""
            let origin = (body["origin"] as? String) ?? SurfAceBrowserControl.originString(for: url)
            let isMain = (body["isMain"] as? Bool) ?? message.frameInfo.isMainFrame
            if isMain {
                var invalidated: [String] = []
                if let previousMain = state.mainFrameToken, previousMain != token {
                    invalidated = state.framesByToken.keys.filter { $0 != token }
                    for oldToken in invalidated {
                        state.framesByToken.removeValue(forKey: oldToken)
                    }
                    state.stitchedChildren.removeAll()
                    state.parentByChildToken.removeAll()
                    state.cancelPendingStitches()
                }
                state.mainFrameToken = token
                state.framesByToken[token] = RegisteredFrame(
                    token: token,
                    frameInfo: message.frameInfo,
                    url: url,
                    origin: origin,
                    isMain: true
                )
                if !invalidated.isEmpty {
                    onFramesInvalidated?(webView, invalidated)
                }
            } else {
                state.framesByToken[token] = RegisteredFrame(
                    token: token,
                    frameInfo: message.frameInfo,
                    url: url,
                    origin: origin,
                    isMain: false
                )
            }
        case "stitch":
            guard let token = body["token"] as? String, !token.isEmpty,
                  let nonce = body["nonce"] as? String, !nonce.isEmpty else {
                return
            }
            if state.framesByToken[token] == nil {
                let url = message.frameInfo.request.url?.absoluteString ?? ""
                state.framesByToken[token] = RegisteredFrame(
                    token: token,
                    frameInfo: message.frameInfo,
                    url: url,
                    origin: SurfAceBrowserControl.originString(for: url),
                    isMain: message.frameInfo.isMainFrame
                )
            }
            if let meta = state.pendingStitchMeta.removeValue(forKey: nonce) {
                recordStitch(
                    in: state,
                    parentToken: meta.parentToken,
                    ownerLocalId: meta.ownerLocalId,
                    childToken: token,
                    contentRect: meta.contentRect,
                    webView: webView,
                    onFramesInvalidated: onFramesInvalidated
                )
            }
            if let continuation = state.pendingStitchContinuations.removeValue(forKey: nonce) {
                continuation.resume(returning: token)
            } else if !state.activeStitchOperations.isEmpty && !state.expiredStitchNonces.contains(nonce) {
                state.earlyStitchReplies[nonce] = token
            }
        default:
            break
        }
    }

    func recordStitch(
        in state: WebViewState,
        parentToken: String,
        ownerLocalId: Int,
        childToken: String,
        contentRect: CGRect,
        webView: WKWebView,
        onFramesInvalidated: ((WKWebView, [String]) -> Void)?
    ) {
        var invalidated: [String] = []
        if let previous = state.stitchedChildren[parentToken]?[ownerLocalId],
           previous.childToken != childToken {
            invalidated = removeFrameSubtree(previous.childToken, from: state)
        }
        state.stitchedChildren[parentToken, default: [:]][ownerLocalId] = StitchedChild(
            childToken: childToken,
            contentRect: contentRect
        )
        state.parentByChildToken[childToken] = (parentToken, ownerLocalId)
        if !invalidated.isEmpty {
            onFramesInvalidated?(webView, invalidated)
        }
    }

    func invalidateFrame(
        _ token: String,
        in webView: WKWebView,
        onFramesInvalidated: ((WKWebView, [String]) -> Void)?
    ) {
        guard let state = existingState(for: webView) else { return }
        let removed = removeFrameSubtree(token, from: state)
        if state.mainFrameToken == token {
            state.mainFrameToken = nil
            state.cancelPendingStitches()
        }
        if !removed.isEmpty {
            onFramesInvalidated?(webView, removed)
        }
    }

    func invalidateAll(
        for webView: WKWebView,
        onFramesInvalidated: ((WKWebView, [String]) -> Void)?
    ) {
        guard let state = states.object(forKey: webView) else { return }
        let removed = Array(state.framesByToken.keys)
        state.cancelPendingStitches()
        state.framesByToken.removeAll()
        state.stitchedChildren.removeAll()
        state.parentByChildToken.removeAll()
        state.mainFrameToken = nil
        states.removeObject(forKey: webView)
        if !removed.isEmpty {
            onFramesInvalidated?(webView, removed)
        }
    }

    func beginStitchOperation(in webView: WKWebView) -> UUID {
        let state = self.state(for: webView)
        let id = UUID()
        state.activeStitchOperations.insert(id)
        return id
    }

    func endStitchOperation(_ operationId: UUID, in webView: WKWebView) {
        guard let state = existingState(for: webView) else { return }
        state.activeStitchOperations.remove(operationId)
        if state.activeStitchOperations.isEmpty {
            state.earlyStitchReplies.removeAll()
            state.expiredStitchNonces.removeAll()
        }
    }

    func updateStitchedContentRect(
        parentToken: String,
        ownerLocalId: Int,
        contentRect: CGRect,
        in webView: WKWebView
    ) {
        guard let state = existingState(for: webView),
              var child = state.stitchedChildren[parentToken]?[ownerLocalId] else {
            return
        }
        child.contentRect = contentRect
        state.stitchedChildren[parentToken]?[ownerLocalId] = child
    }

    func waitForStitchReply(
        nonce: String,
        parentToken: String,
        ownerLocalId: Int,
        contentRect: CGRect,
        in webView: WKWebView,
        timeoutNanoseconds: UInt64,
        onFramesInvalidated: ((WKWebView, [String]) -> Void)?
    ) async -> String? {
        let state = self.state(for: webView)
        if let earlyToken = state.earlyStitchReplies.removeValue(forKey: nonce) {
            recordStitch(
                in: state,
                parentToken: parentToken,
                ownerLocalId: ownerLocalId,
                childToken: earlyToken,
                contentRect: contentRect,
                webView: webView,
                onFramesInvalidated: onFramesInvalidated
            )
            return earlyToken
        }
        state.pendingStitchMeta[nonce] = (parentToken, ownerLocalId, contentRect)
        return await withCheckedContinuation { continuation in
            state.pendingStitchContinuations[nonce] = continuation
            Task { @MainActor [weak state] in
                try? await Task.sleep(nanoseconds: timeoutNanoseconds)
                guard let state else { return }
                state.pendingStitchMeta.removeValue(forKey: nonce)
                if let pending = state.pendingStitchContinuations.removeValue(forKey: nonce) {
                    if !state.activeStitchOperations.isEmpty {
                        state.expiredStitchNonces.insert(nonce)
                    }
                    pending.resume(returning: nil)
                }
            }
        }
    }

    func composedOffsetInMainCSS(for frameToken: String, in webView: WKWebView) -> CGPoint {
        guard let state = existingState(for: webView) else { return .zero }
        var offset = CGPoint.zero
        var current = frameToken
        var depth = 0
        while let parent = state.parentByChildToken[current], depth < 16 {
            if let child = state.stitchedChildren[parent.parentToken]?[parent.ownerLocalId] {
                offset.x += child.contentRect.origin.x
                offset.y += child.contentRect.origin.y
            }
            current = parent.parentToken
            depth += 1
        }
        return offset
    }

    func ancestorChain(for frameToken: String, in webView: WKWebView) -> [(parentToken: String, ownerLocalId: Int)] {
        guard let state = existingState(for: webView) else { return [] }
        var chain: [(parentToken: String, ownerLocalId: Int)] = []
        var current = frameToken
        var depth = 0
        while let parent = state.parentByChildToken[current], depth < 16 {
            chain.append(parent)
            current = parent.parentToken
            depth += 1
        }
        return chain.reversed()
    }

    private func removeFrameSubtree(_ token: String, from state: WebViewState) -> [String] {
        var removed: [String] = []
        var stack: [String] = [token]
        var seen: Set<String> = []
        while let current = stack.popLast() {
            guard seen.insert(current).inserted else { continue }
            state.framesByToken.removeValue(forKey: current)
            removed.append(current)
            if let parent = state.parentByChildToken.removeValue(forKey: current) {
                if state.stitchedChildren[parent.parentToken]?[parent.ownerLocalId]?.childToken == current {
                    state.stitchedChildren[parent.parentToken]?.removeValue(forKey: parent.ownerLocalId)
                }
            }
            if let children = state.stitchedChildren.removeValue(forKey: current) {
                for child in children.values {
                    stack.append(child.childToken)
                }
            }
        }
        return removed
    }
}

// MARK: - Ref Space

@MainActor
final class SurfAceBrowserRefSpace {
    struct NodeKey: Hashable {
        let frameToken: String
        let localId: Int
    }

    enum LookupResult {
        case resolved(frameToken: String, localId: Int)
        case documentReplaced
        case unknown
    }

    let entryId: String
    private var nextRefNumber = 1
    private var refToNode: [Int: NodeKey] = [:]
    private var nodeToRef: [NodeKey: Int] = [:]
    private var replacedRefNumbers = IndexSet()
    private var nextFrameNumber = 1
    private var frameLabels: [String: String] = [:]

    init(entryId: String) {
        self.entryId = entryId
    }

    func frameLabel(for frameToken: String) -> String {
        if let existing = frameLabels[frameToken] {
            return existing
        }
        let label = "f\(nextFrameNumber)"
        nextFrameNumber += 1
        frameLabels[frameToken] = label
        return label
    }

    func allocateUnavailableFrameLabel() -> String {
        let label = "f\(nextFrameNumber)"
        nextFrameNumber += 1
        return label
    }

    func ref(for frameToken: String, localId: Int) -> String {
        let key = NodeKey(frameToken: frameToken, localId: localId)
        if let existing = nodeToRef[key] {
            return "@e\(existing)"
        }
        let number = nextRefNumber
        nextRefNumber += 1
        refToNode[number] = key
        nodeToRef[key] = number
        return "@e\(number)"
    }

    func existingRef(for frameToken: String, localId: Int) -> String? {
        guard let number = nodeToRef[NodeKey(frameToken: frameToken, localId: localId)] else {
            return nil
        }
        return "@e\(number)"
    }

    func lookup(_ rawRef: String) -> LookupResult {
        guard let number = Self.parseRefNumber(rawRef) else {
            return .unknown
        }
        if let key = refToNode[number] {
            return .resolved(frameToken: key.frameToken, localId: key.localId)
        }
        if replacedRefNumbers.contains(number) {
            return .documentReplaced
        }
        return .unknown
    }

    func markFrameReplaced(_ frameToken: String) {
        let affected = refToNode.filter { $0.value.frameToken == frameToken }
        for (number, key) in affected {
            refToNode.removeValue(forKey: number)
            nodeToRef.removeValue(forKey: key)
            replacedRefNumbers.insert(number)
        }
    }

    private static func parseRefNumber(_ raw: String) -> Int? {
        guard raw.hasPrefix("@e") else { return nil }
        let digits = raw.dropFirst(2)
        guard !digits.isEmpty, digits.first != "0", digits.allSatisfy(\.isASCII), digits.allSatisfy(\.isNumber) else {
            return nil
        }
        return Int(digits)
    }
}

// MARK: - Per-Pane Async Serial Queue

@MainActor
final class SurfAceBrowserPaneQueue {
    private var tail: Task<Void, Never>?

    func enqueue(_ work: @escaping @MainActor @Sendable () async -> Void) {
        let previous = tail
        let task = Task { @MainActor in
            await previous?.value
            guard !Task.isCancelled else { return }
            await work()
        }
        tail = task
    }

    func cancel() {
        tail?.cancel()
        tail = nil
    }
}

// MARK: - Decodable JS Bridge Payloads

private struct JSPoint: Decodable, Sendable {
    let x: Double
    let y: Double
}

private struct JSRect: Decodable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }
}

private struct JSVisualViewport: Decodable, Sendable {
    let offsetLeft: Double
    let offsetTop: Double
    let scale: Double
    let width: Double
    let height: Double
}

private struct JSHitInfo: Decodable, Sendable {
    let localId: Int?
    let role: String?
    let name: String?
    let matched: Bool
}

private struct JSOption: Decodable, Sendable {
    let value: String
    let label: String
    let selected: Bool
}

private struct JSSnapshotNode: Decodable, Sendable {
    let localId: Int
    let role: String
    let name: String
    let rect: JSRect?
    let states: [String]
    let value: String?
    let description: String?
    let level: Int?
    let options: [JSOption]?
    let children: [JSSnapshotNode]?
    let isIframe: Bool?
    let contentRect: JSRect?
}

private struct JSSnapshotIframe: Decodable, Sendable {
    let ownerLocalId: Int
    let src: String
    let rect: JSRect
}

private struct JSSnapshotResponse: Decodable, Sendable {
    let ok: Bool
    let error: String?
    let token: String?
    let url: String?
    let origin: String?
    let title: String?
    let innerWidth: Double?
    let innerHeight: Double?
    let scroll: JSPoint?
    let visualViewport: JSVisualViewport?
    let nodes: [JSSnapshotNode]?
    let iframes: [JSSnapshotIframe]?
}

private struct JSStitchChild: Decodable, Sendable {
    let ownerLocalId: Int
    let nonce: String
    let src: String
    let rect: JSRect
    let posted: Bool
}

private struct JSStitchChildrenResponse: Decodable, Sendable {
    let ok: Bool
    let error: String?
    let token: String?
    let children: [JSStitchChild]?
}

private struct JSStitchSingleResponse: Decodable, Sendable {
    let ok: Bool
    let error: String?
    let token: String?
    let child: JSStitchChild?
}

private struct JSFrameInfoResponse: Decodable, Sendable {
    let ok: Bool
    let error: String?
    let token: String?
    let url: String?
    let origin: String?
    let title: String?
    let isMain: Bool?
    let scroll: JSPoint?
    let visualViewport: JSVisualViewport?
}

private struct JSActionResponse: Decodable, Sendable {
    let ok: Bool
    let error: String?
    let key: String?
    let missing: [String]?
    let delegateToIframe: Bool?
    let iframeLocalId: Int?
    let childX: Double?
    let childY: Double?
    let hit: JSHitInfo?
    let focused: JSHitInfo?
    let selected: [String]?
    let cssPoint: JSPoint?
    let visualViewport: JSVisualViewport?
    let scroll: JSPoint?
    let contentRect: JSRect?
}

// MARK: - Browser Expect / Targets

private struct BrowserExpectInput: Sendable {
    let browserEpoch: String
    let entryId: String
    let documentId: String

    init(from args: SurfAceFleetFields) throws {
        guard let object = args["expect"]?.fleetObject,
              let browserEpoch = object["browserEpoch"]?.fleetString, !browserEpoch.isEmpty,
              let entryId = object["entryId"]?.fleetString, !entryId.isEmpty,
              let documentId = object["documentId"]?.fleetString, !documentId.isEmpty else {
            throw SurfAceFleetError("invalid_message", "Browser act requires a valid expect object")
        }
        self.browserEpoch = browserEpoch
        self.entryId = entryId
        self.documentId = documentId
    }
}

private enum BrowserTargetInput: Sendable {
    case ref(String)
    case point(CGPoint)

    static func parseRequired(from value: SurfAceLocklessJSON?) throws -> BrowserTargetInput {
        guard let target = try parseOptional(from: value) else {
            throw SurfAceFleetError("invalid_message", "Browser action requires a target")
        }
        return target
    }

    static func parseOptional(from value: SurfAceLocklessJSON?) throws -> BrowserTargetInput? {
        guard let value, value != .null else { return nil }
        guard let object = value.fleetObject else {
            throw SurfAceFleetError("invalid_message", "Invalid browser target")
        }
        if let ref = object["ref"]?.fleetString {
            return .ref(ref)
        }
        if let pointObj = object["point"]?.fleetObject,
           let x = pointObj["x"]?.fleetNumber,
           let y = pointObj["y"]?.fleetNumber,
           x.isFinite, y.isFinite {
            return .point(CGPoint(x: x, y: y))
        }
        throw SurfAceFleetError("invalid_message", "Browser target must specify ref or point")
    }

    static func parseRefRequired(from value: SurfAceLocklessJSON?) throws -> String {
        guard let object = value?.fleetObject, let ref = object["ref"]?.fleetString else {
            throw SurfAceFleetError("invalid_message", "Browser action requires a ref target")
        }
        return ref
    }

    static func parseRefOptional(from value: SurfAceLocklessJSON?) throws -> String? {
        guard let value, value != .null else { return nil }
        guard let object = value.fleetObject, let ref = object["ref"]?.fleetString else {
            throw SurfAceFleetError("invalid_message", "Invalid ref target")
        }
        return ref
    }
}

// MARK: - Main Browser Controller (Coordinator owned by SurfAceRuntime)

@MainActor
final class SurfAceBrowserController {
    struct PaneAssignmentKey: Hashable, Sendable {
        let fleetId: String
        let installationId: String
        let windowId: String
        let windowGeneration: Int64
        let paneId: String
        let paneGeneration: Int64

        init(target: SurfAceFleetTarget) {
            fleetId = target.fleetId
            installationId = target.installationId
            windowId = target.windowId
            windowGeneration = target.windowGeneration
            paneId = target.paneId
            paneGeneration = target.paneGeneration
        }

        init(
            fleetId: String,
            installationId: String,
            windowId: String,
            windowGeneration: Int64,
            paneId: String,
            paneGeneration: Int64
        ) {
            self.fleetId = fleetId
            self.installationId = installationId
            self.windowId = windowId
            self.windowGeneration = windowGeneration
            self.paneId = paneId
            self.paneGeneration = paneGeneration
        }
    }

    struct LedgerEntry {
        let request: SurfAceOutboundRequest
        let paneKey: PaneAssignmentKey
        var result: SurfAceFleetFields
    }

    struct ResolvedPaneContext {
        let surface: SurfAceLocklessSurfaceMaterial
        let material: SurfAceLocklessPaneMaterial
        let pane: SurfAcePaneModel
        let hostView: SurfAceSurfaceHostView
        let webView: WKWebView
        let entryId: String
        let contentRevision: Int64
        let paneKey: PaneAssignmentKey
    }

    let browserEpoch: String = UUID().uuidString.lowercased()

    private var ledger: [SurfAceOutboundRequestKey: LedgerEntry] = [:]
    private var refSpaces: [PaneAssignmentKey: SurfAceBrowserRefSpace] = [:]
    private var paneQueues: [PaneAssignmentKey: SurfAceBrowserPaneQueue] = [:]

    // MARK: - Lifecycle & Pruning

    func handleFramesInvalidated(tokens: [String]) {
        guard !tokens.isEmpty else { return }
        for space in refSpaces.values {
            for token in tokens {
                space.markFrameReplaced(token)
            }
        }
    }

    func pruneInactivePanes(from state: SurfAceLocklessAuthorityState?) {
        guard !ledger.isEmpty || !refSpaces.isEmpty || !paneQueues.isEmpty else {
            return
        }
        guard let state, let outbound = state.outbound,
              let member = outbound.current, !member.ownershipPending else {
            return
        }
        var live = Set<PaneAssignmentKey>()
        var visibleEntries: [PaneAssignmentKey: String] = [:]
        for (surfaceId, window) in outbound.windows {
            guard let surface = state.liveSurfaces[surfaceId],
                  let windowAssignment = member.name(for: window.ref)?.assignment else { continue }
            for pane in surface.panes.values {
                guard let paneRef = window.panes[pane.paneLineageId],
                      let paneAssignment = member.name(for: paneRef)?.assignment else { continue }
                let key = PaneAssignmentKey(
                    fleetId: member.binding.fleetId,
                    installationId: member.binding.installationId,
                    windowId: windowAssignment.id,
                    windowGeneration: windowAssignment.generation,
                    paneId: paneAssignment.id,
                    paneGeneration: paneAssignment.generation
                )
                live.insert(key)
                visibleEntries[key] = pane.history.visible.historyEntryId
            }
        }
        ledger = ledger.filter { live.contains($0.value.paneKey) }
        refSpaces = refSpaces.filter { key, space in
            visibleEntries[key] == space.entryId
        }
        for (key, queue) in paneQueues where !live.contains(key) {
            queue.cancel()
            paneQueues.removeValue(forKey: key)
        }
    }

    // MARK: - Ledger & Status

    func existingLedgerResult(for request: SurfAceOutboundRequest) throws -> SurfAceFleetFields? {
        guard let entry = ledger[request.key] else { return nil }
        guard entry.request == request.canonical else {
            throw SurfAceFleetError("request_conflict", "This ID already names another operation")
        }
        return entry.result
    }

    func statusResult(for request: SurfAceOutboundRequest) throws -> SurfAceFleetFields? {
        guard let entry = ledger[request.key] else { return nil }
        guard entry.request.target == request.target else {
            throw SurfAceFleetError("request_conflict", "This ID names a different target")
        }
        return entry.result
    }

    func recordLedgerEntry(
        request: SurfAceOutboundRequest,
        paneKey: PaneAssignmentKey,
        result: SurfAceFleetFields
    ) {
        ledger[request.key] = LedgerEntry(
            request: request.canonical,
            paneKey: paneKey,
            result: result
        )
    }

    func updateLedgerResult(for key: SurfAceOutboundRequestKey, result: SurfAceFleetFields) {
        guard var existing = ledger[key] else { return }
        existing.result = result
        ledger[key] = existing
    }

    private func paneQueue(for paneKey: PaneAssignmentKey) -> SurfAceBrowserPaneQueue {
        if let existing = paneQueues[paneKey] {
            return existing
        }
        let created = SurfAceBrowserPaneQueue()
        paneQueues[paneKey] = created
        return created
    }

    private func refSpace(for paneKey: PaneAssignmentKey, entryId: String) -> SurfAceBrowserRefSpace {
        if let existing = refSpaces[paneKey], existing.entryId == entryId {
            return existing
        }
        let created = SurfAceBrowserRefSpace(entryId: entryId)
        refSpaces[paneKey] = created
        return created
    }

    // MARK: - View Construction

    func buildView(
        material: SurfAceLocklessPaneMaterial,
        pane: SurfAcePaneModel,
        hostView: SurfAceSurfaceHostView,
        documentId: String,
        urlOverride: String? = nil,
        titleOverride: String? = nil,
        scrollOverride: CGPoint? = nil,
        viewportOverride: SurfAceFleetFields? = nil
    ) -> SurfAceFleetFields {
        let entryId = material.history.visible.historyEntryId
        let contentRevision = SurfAceOutboundCommands.contentRevision(material)
        let url = urlOverride ?? hostView.currentBrowserURL
        let title = titleOverride ?? hostView.currentBrowserTitle
        let loading = hostView.currentBrowserIsLoading
        let drawingMode = material.annotationMode || pane.annotationMode
        let viewport = viewportOverride ?? buildViewport(pane: pane, hostView: hostView, scrollOverride: scrollOverride)
        return [
            "browserEpoch": .string(browserEpoch),
            "entryId": .string(entryId),
            "contentRevision": .integer(contentRevision),
            "documentId": .string(documentId),
            "url": .string(url),
            "title": .string(title),
            "loading": .bool(loading),
            "drawingMode": .bool(drawingMode),
            "viewport": .object(viewport)
        ]
    }

    func buildViewport(
        pane: SurfAcePaneModel,
        hostView: SurfAceSurfaceHostView,
        scrollOverride: CGPoint? = nil
    ) -> SurfAceFleetFields {
        let scale: Double
        if let geomScale = pane.geometrySnapshot?.scale, geomScale > 0 {
            scale = Double(geomScale)
        } else if hostView.traitCollection.displayScale > 0 {
            scale = Double(hostView.traitCollection.displayScale)
        } else {
            scale = 1.0
        }
        let size = pane.geometrySnapshot?.contentViewport.size ?? hostView.bounds.size
        let scroll: CGPoint = scrollOverride ?? hostView.currentBrowserScrollOffset ?? CGPoint(
            x: pane.lastViewport.scrollOffset.x,
            y: pane.lastViewport.scrollOffset.y
        )
        return [
            "x": .double(0),
            "y": .double(0),
            "width": .double(Double(size.width)),
            "height": .double(Double(size.height)),
            "scale": .double(scale),
            "scrollOffset": .object([
                "x": .double(Double(scroll.x)),
                "y": .double(Double(scroll.y))
            ])
        ]
    }

    func captureBrowserField(
        material: SurfAceLocklessPaneMaterial,
        pane: SurfAcePaneModel,
        hostView: SurfAceSurfaceHostView,
        viewport: SurfAceFleetFields
    ) async -> SurfAceFleetFields? {
        let kindInfo = SurfAceBrowserControl.entryKind(for: material)
        guard kindInfo.isWebView, hostView.isBrowserControlAvailable else { return nil }
        var docId = hostView.currentBrowserDocumentId
        if docId == nil, let webView = hostView.activeBrowserWebView {
            if let info: JSFrameInfoResponse = try? await callFrame(
                webView: webView,
                frameInfo: nil,
                command: "getFrameInfo",
                args: [:]
            ), info.ok, let token = info.token, !token.isEmpty {
                docId = token
            }
        }
        guard let documentId = docId, !documentId.isEmpty else { return nil }
        let view = buildView(
            material: material,
            pane: pane,
            hostView: hostView,
            documentId: documentId,
            viewportOverride: viewport
        )
        return ["view": .object(view)]
    }

    // MARK: - Pane Resolution

    func resolvePane(
        for target: SurfAceFleetTarget,
        runtime: SurfAceRuntime
    ) throws -> ResolvedPaneContext {
        guard let state = runtime.committedOutboundState, let outbound = state.outbound else {
            throw SurfAceFleetError("offline", "Display is restoring")
        }
        let (surface, material) = try outbound.locate(target, in: state.liveSurfaces)
        let kindInfo = SurfAceBrowserControl.entryKind(for: material)
        guard kindInfo.isWebView else {
            throw SurfAceFleetError(
                "unsupported_content",
                "The visible entry is not presented in the pane's web view",
                details: ["kind": .string(kindInfo.kind)]
            )
        }
        guard let pane = runtime.pane(surfaceId: surface.surfaceId, paneId: Int(material.paneId)),
              let hostView = pane.retainedHostView,
              hostView.isBrowserControlAvailable,
              let webView = hostView.activeBrowserWebView else {
            throw SurfAceFleetError(
                "browser_unavailable",
                "The pane's web view is currently unavailable"
            )
        }
        return ResolvedPaneContext(
            surface: surface,
            material: material,
            pane: pane,
            hostView: hostView,
            webView: webView,
            entryId: material.history.visible.historyEntryId,
            contentRevision: SurfAceOutboundCommands.contentRevision(material),
            paneKey: PaneAssignmentKey(target: target)
        )
    }

    private func currentViewForError(context: ResolvedPaneContext) -> SurfAceFleetFields {
        let docId = context.hostView.currentBrowserDocumentId ?? "pending:\(context.entryId)"
        return buildView(
            material: context.material,
            pane: context.pane,
            hostView: context.hostView,
            documentId: docId
        )
    }

    // MARK: - Entry Points from SurfAceRuntime

    func handleSnapshot(
        request: SurfAceOutboundRequest,
        runtime: SurfAceRuntime,
        reply: @escaping @MainActor @Sendable (SurfAceFleetFields) async -> Void
    ) {
        let interactive = request.arguments["interactive"] == .bool(true)
        let paneKey = PaneAssignmentKey(target: request.target)

        // Pre-validate target & content kind immediately so obvious failures don't wait.
        do {
            _ = try resolvePane(for: request.target, runtime: runtime)
        } catch {
            Task { @MainActor in
                await reply(Self.failureFields(error))
            }
            return
        }

        paneQueue(for: paneKey).enqueue { [weak self, weak runtime] in
            guard let self, let runtime else { return }
            let fields: SurfAceFleetFields
            do {
                fields = try await self.executeSnapshot(
                    target: request.target,
                    interactive: interactive,
                    runtime: runtime
                )
            } catch {
                fields = Self.failureFields(error)
            }
            await reply(fields)
        }
    }

    /// Runs synchronously inside `orderOutboundWindowEdit` to verify display-side state,
    /// record the `pending` ledger entry, and enqueue off-seam execution on the per-pane queue.
    /// NEVER awaits page script or renderer work while holding the window seam.
    func admitActOnWindowSeam(
        request: SurfAceOutboundRequest,
        runtime: SurfAceRuntime,
        reply: @escaping @MainActor @Sendable (SurfAceFleetFields) async -> Void
    ) {
        do {
            if let existing = try existingLedgerResult(for: request) {
                Task { @MainActor in await reply(existing) }
                return
            }

            guard let state = runtime.committedOutboundState, let outbound = state.outbound else {
                throw SurfAceFleetError("offline", "Display is restoring")
            }
            // Verify target is a live pane before recording immediate failures in the ledger.
            _ = try outbound.locate(request.target, in: state.liveSurfaces)
            let paneKey = PaneAssignmentKey(target: request.target)

            do {
                let context = try resolvePane(for: request.target, runtime: runtime)
                let currentView = currentViewForError(context: context)

                if context.material.annotationMode || context.pane.annotationMode {
                    throw SurfAceFleetError(
                        "drawing_mode",
                        "Browser acts are refused while the pane is in drawing mode",
                        details: ["view": .object(currentView)]
                    )
                }

                let expect = try BrowserExpectInput(from: request.arguments)

                let currentDocId = context.hostView.currentBrowserDocumentId
                if expect.browserEpoch != browserEpoch
                    || expect.entryId != context.entryId
                    || currentDocId == nil
                    || expect.documentId != currentDocId {
                    throw SurfAceFleetError(
                        "stale_view",
                        "The page view has changed since the last observation",
                        details: ["view": .object(currentView)]
                    )
                }

                // Pre-validate action-specific static arguments before accepting.
                try validateActArguments(request: request)

                // Synchronously record pending in the in-memory ledger before releasing the window seam.
                let pendingResult: SurfAceFleetFields = [
                    "state": .string("pending"),
                    "browser": .object(["view": .object(currentView)])
                ]
                recordLedgerEntry(request: request, paneKey: context.paneKey, result: pendingResult)

                // Enqueue actual browser execution on the per-pane serial queue (off the window seam!).
                paneQueue(for: context.paneKey).enqueue { [weak self, weak runtime] in
                    guard let self, let runtime else { return }
                    let finalResult: SurfAceFleetFields
                    do {
                        finalResult = try await self.executeAct(
                            request: request,
                            expect: expect,
                            runtime: runtime
                        )
                    } catch {
                        finalResult = Self.failureFields(error)
                    }
                    self.updateLedgerResult(for: request.key, result: finalResult)
                    await reply(finalResult)
                }
            } catch {
                let failed = Self.failureFields(error)
                recordLedgerEntry(request: request, paneKey: paneKey, result: failed)
                Task { @MainActor in await reply(failed) }
            }
        } catch {
            let failed = Self.failureFields(error)
            Task { @MainActor in await reply(failed) }
        }
    }

    private func validateActArguments(request: SurfAceOutboundRequest) throws {
        let args = request.arguments
        switch request.action {
        case "browser.click":
            _ = try BrowserTargetInput.parseRequired(from: args["target"])
        case "browser.type":
            _ = try BrowserTargetInput.parseRefOptional(from: args["target"])
            guard args["text"]?.fleetString != nil else {
                throw SurfAceFleetError("invalid_message", "browser.type requires text")
            }
        case "browser.fill":
            _ = try BrowserTargetInput.parseRefRequired(from: args["target"])
            guard args["text"]?.fleetString != nil else {
                throw SurfAceFleetError("invalid_message", "browser.fill requires text")
            }
        case "browser.press":
            _ = try BrowserTargetInput.parseRefOptional(from: args["target"])
            guard let key = args["key"]?.fleetString else {
                throw SurfAceFleetError("invalid_message", "browser.press requires a key string")
            }
            guard SurfAceBrowserControl.isValidKeyExpression(key) else {
                throw SurfAceFleetError(
                    "invalid_key",
                    "Key expression is empty or has an unrecognized modifier",
                    details: ["key": .string(key)]
                )
            }
        case "browser.scroll":
            guard let mode = args["mode"]?.fleetString, mode == "by" || mode == "into_view" else {
                throw SurfAceFleetError("invalid_message", "browser.scroll requires mode 'by' or 'into_view'")
            }
            if mode == "into_view" {
                _ = try BrowserTargetInput.parseRefRequired(from: args["target"])
            } else {
                _ = try BrowserTargetInput.parseOptional(from: args["target"])
                guard let delta = args["delta"]?.fleetObject,
                      let dx = delta["x"]?.fleetNumber, let dy = delta["y"]?.fleetNumber,
                      dx.isFinite, dy.isFinite else {
                    throw SurfAceFleetError("invalid_message", "browser.scroll 'by' requires a finite delta point")
                }
            }
        case "browser.select":
            _ = try BrowserTargetInput.parseRefRequired(from: args["target"])
            guard let values = args["values"]?.fleetArray,
                  values.allSatisfy({ $0.fleetString != nil }) else {
                throw SurfAceFleetError("invalid_message", "browser.select requires an array of string values")
            }
        case "browser.back", "browser.forward", "browser.reload":
            break
        default:
            throw SurfAceFleetError("unsupported_action", "This Apple target does not support " + request.action)
        }
    }

    // MARK: - Snapshot Execution (on Per-Pane Queue)

    private func executeSnapshot(
        target: SurfAceFleetTarget,
        interactive: Bool,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let context = try resolvePane(for: target, runtime: runtime)
        let webView = context.webView
        let hostView = context.hostView
        let registry = hostView.browserControlRegistry

        var mainToken = registry.mainFrameToken(for: webView)
        if mainToken == nil {
            if let info: JSFrameInfoResponse = try? await callFrame(
                webView: webView,
                frameInfo: nil,
                command: "getFrameInfo",
                args: [:]
            ), info.ok, let token = info.token, !token.isEmpty {
                mainToken = token
            }
        }
        guard let startMainToken = mainToken else {
            throw SurfAceFleetError(
                "browser_unavailable",
                "The pane's main frame script is not available"
            )
        }

        let space = refSpace(for: context.paneKey, entryId: context.entryId)
        let mainFrameInfo = registry.existingState(for: webView)?.framesByToken[startMainToken]?.frameInfo

        let mainSnap: JSSnapshotResponse = try await callFrame(
            webView: webView,
            frameInfo: mainFrameInfo,
            command: "snapshot",
            args: ["expectedToken": .string(startMainToken)]
        )
        guard mainSnap.ok else {
            let freshContext = (try? resolvePane(for: target, runtime: runtime)) ?? context
            throw SurfAceFleetError(
                "stale_view",
                "The page document changed during snapshot collection",
                details: ["view": .object(currentViewForError(context: freshContext))]
            )
        }

        let mainVV = mainSnap.visualViewport ?? JSVisualViewport(
            offsetLeft: 0, offsetTop: 0, scale: 1,
            width: Double(webView.bounds.width), height: Double(webView.bounds.height)
        )
        let pageZoom = max(Double(webView.pageZoom), 0.01)
        let paneBounds = hostView.bounds
        let mainFrameLabel = space.frameLabel(for: startMainToken)

        var framesOut: [SurfAceFleetFields] = []
        let mainRect: SurfAceFleetFields = [
            "x": .double(0),
            "y": .double(0),
            "width": .double(Double(paneBounds.width)),
            "height": .double(Double(paneBounds.height))
        ]
        framesOut.append([
            "frame": .string(mainFrameLabel),
            "parent": .null,
            "owner": .null,
            "url": .string(mainSnap.url ?? hostView.currentBrowserURL),
            "origin": .string(mainSnap.origin ?? SurfAceBrowserControl.originString(for: mainSnap.url ?? "")),
            "rect": .object(mainRect),
            "available": .bool(true)
        ])

        var visitedTokens: Set<String> = [startMainToken]

        let rootNodes = await collectFrameNodes(
            frameToken: startMainToken,
            frameLabel: mainFrameLabel,
            frameInfo: mainFrameInfo,
            rawNodes: mainSnap.nodes ?? [],
            hasIframes: !(mainSnap.iframes ?? []).isEmpty,
            offsetX: 0,
            offsetY: 0,
            clipRectInPane: paneBounds,
            mainVV: mainVV,
            pageZoom: pageZoom,
            hostView: hostView,
            webView: webView,
            space: space,
            framesOut: &framesOut,
            visitedTokens: &visitedTokens
        )

        // Verify entry and main documentId did not change during collection.
        let endContext = try resolvePane(for: target, runtime: runtime)
        let endDocId = endContext.hostView.currentBrowserDocumentId
        guard endContext.entryId == context.entryId,
              endDocId == startMainToken,
              endContext.webView === webView else {
            throw SurfAceFleetError(
                "stale_view",
                "The page view changed during snapshot collection",
                details: ["view": .object(currentViewForError(context: endContext))]
            )
        }

        let finalNodes: [SurfAceLocklessJSON]
        if interactive {
            var flat: [SurfAceLocklessJSON] = []
            Self.collectInteractiveNodes(from: rootNodes, into: &flat)
            finalNodes = flat
        } else {
            finalNodes = rootNodes.map(SurfAceLocklessJSON.object)
        }

        let scrollPoint = mainSnap.scroll.map { CGPoint(x: $0.x, y: $0.y) }
        let view = buildView(
            material: endContext.material,
            pane: endContext.pane,
            hostView: endContext.hostView,
            documentId: startMainToken,
            urlOverride: mainSnap.url,
            titleOverride: mainSnap.title,
            scrollOverride: scrollPoint
        )

        return [
            "state": .string("committed"),
            "browser": .object([
                "view": .object(view),
                "frames": .array(framesOut.map(SurfAceLocklessJSON.object)),
                "nodes": .array(finalNodes)
            ])
        ]
    }

    private func collectFrameNodes(
        frameToken: String,
        frameLabel: String,
        frameInfo: WKFrameInfo?,
        rawNodes: [JSSnapshotNode],
        hasIframes: Bool,
        offsetX: Double,
        offsetY: Double,
        clipRectInPane: CGRect,
        mainVV: JSVisualViewport,
        pageZoom: Double,
        hostView: SurfAceSurfaceHostView,
        webView: WKWebView,
        space: SurfAceBrowserRefSpace,
        framesOut: inout [SurfAceFleetFields],
        visitedTokens: inout Set<String>
    ) async -> [SurfAceFleetFields] {
        // Stitch child iframes first so we know which WKFrameInfo owns each iframe element.
        var stitchedByOwner: [Int: (childToken: String?, src: String, contentRect: CGRect, posted: Bool)] = [:]
        if hasIframes {
            let stitchOp = hostView.browserControlRegistry.beginStitchOperation(in: webView)
            defer { hostView.browserControlRegistry.endStitchOperation(stitchOp, in: webView) }
            if let stitchResp: JSStitchChildrenResponse = try? await callFrame(
                webView: webView,
                frameInfo: frameInfo,
                command: "stitchChildren",
                args: ["expectedToken": .string(frameToken)]
            ), stitchResp.ok, let children = stitchResp.children {
                for child in children {
                    let contentRect = child.rect.cgRect
                    let childToken: String?
                    if child.posted {
                        childToken = await hostView.browserControlRegistry.waitForStitchReply(
                            nonce: child.nonce,
                            parentToken: frameToken,
                            ownerLocalId: child.ownerLocalId,
                            contentRect: contentRect,
                            in: webView,
                            timeoutNanoseconds: 350_000_000,
                            onFramesInvalidated: { [weak self] _, tokens in
                                self?.handleFramesInvalidated(tokens: tokens)
                            }
                        )
                    } else {
                        childToken = nil
                    }
                    stitchedByOwner[child.ownerLocalId] = (childToken, child.src, contentRect, child.posted)
                }
            }
        }

        var result: [SurfAceFleetFields] = []
        for raw in rawNodes {
            let built = await buildBrowserNode(
                raw: raw,
                frameToken: frameToken,
                frameLabel: frameLabel,
                offsetX: offsetX,
                offsetY: offsetY,
                clipRectInPane: clipRectInPane,
                mainVV: mainVV,
                pageZoom: pageZoom,
                hostView: hostView,
                webView: webView,
                space: space,
                stitchedByOwner: stitchedByOwner,
                framesOut: &framesOut,
                visitedTokens: &visitedTokens
            )
            result.append(built)
        }
        return result
    }

    private func buildBrowserNode(
        raw: JSSnapshotNode,
        frameToken: String,
        frameLabel: String,
        offsetX: Double,
        offsetY: Double,
        clipRectInPane: CGRect,
        mainVV: JSVisualViewport,
        pageZoom: Double,
        hostView: SurfAceSurfaceHostView,
        webView: WKWebView,
        space: SurfAceBrowserRefSpace,
        stitchedByOwner: [Int: (childToken: String?, src: String, contentRect: CGRect, posted: Bool)],
        framesOut: inout [SurfAceFleetFields],
        visitedTokens: inout Set<String>
    ) async -> SurfAceFleetFields {
        let ref = space.ref(for: frameToken, localId: raw.localId)
        let paneRect = raw.rect.map {
            convertMainCSSRectToPane(
                CGRect(x: $0.x + offsetX, y: $0.y + offsetY, width: $0.width, height: $0.height),
                mainVV: mainVV,
                pageZoom: pageZoom,
                webView: webView,
                hostView: hostView
            )
        }
        let inViewport: Bool
        if let paneRect, paneRect.width > 0, paneRect.height > 0 {
            inViewport = paneRect.intersects(clipRectInPane)
        } else {
            inViewport = false
        }

        var node: SurfAceFleetFields = [
            "ref": .string(ref),
            "role": .string(raw.role.isEmpty ? "generic" : raw.role),
            "name": .string(raw.name),
            "frame": .string(frameLabel),
            "rect": paneRect.map(Self.rectJSON) ?? .null,
            "inViewport": .bool(inViewport),
            "states": .array(raw.states.map(SurfAceLocklessJSON.string))
        ]
        if let value = raw.value {
            node["value"] = .string(value)
        }
        if let description = raw.description, !description.isEmpty {
            node["description"] = .string(description)
        }
        if let level = raw.level, level >= 1 {
            node["level"] = .integer(Int64(level))
        }
        if let options = raw.options {
            node["options"] = .array(options.map { option in
                .object([
                    "value": .string(option.value),
                    "label": .string(option.label),
                    "selected": .bool(option.selected)
                ])
            })
        }

        var builtChildren: [SurfAceFleetFields] = []
        if let rawChildren = raw.children, !rawChildren.isEmpty {
            for child in rawChildren {
                let childNode = await buildBrowserNode(
                    raw: child,
                    frameToken: frameToken,
                    frameLabel: frameLabel,
                    offsetX: offsetX,
                    offsetY: offsetY,
                    clipRectInPane: clipRectInPane,
                    mainVV: mainVV,
                    pageZoom: pageZoom,
                    hostView: hostView,
                    webView: webView,
                    space: space,
                    stitchedByOwner: stitchedByOwner,
                    framesOut: &framesOut,
                    visitedTokens: &visitedTokens
                )
                builtChildren.append(childNode)
            }
        }

        if raw.isIframe == true {
            let contentRect = raw.contentRect?.cgRect ?? raw.rect?.cgRect ?? .zero
            let childOffsetX = offsetX + Double(contentRect.origin.x)
            let childOffsetY = offsetY + Double(contentRect.origin.y)
            let iframePaneRect = convertMainCSSRectToPane(
                CGRect(x: childOffsetX, y: childOffsetY, width: Double(contentRect.width), height: Double(contentRect.height)),
                mainVV: mainVV,
                pageZoom: pageZoom,
                webView: webView,
                hostView: hostView
            )
            let childClip = clipRectInPane.intersection(iframePaneRect)

            if let stitch = stitchedByOwner[raw.localId],
               let childToken = stitch.childToken,
               visitedTokens.insert(childToken).inserted,
               let registered = hostView.browserControlRegistry.existingState(for: webView)?.framesByToken[childToken] {
                let childLabel = space.frameLabel(for: childToken)
                if let childSnap: JSSnapshotResponse = try? await callFrame(
                    webView: webView,
                    frameInfo: registered.frameInfo,
                    command: "snapshot",
                    args: ["expectedToken": .string(childToken)]
                ), childSnap.ok {
                    framesOut.append([
                        "frame": .string(childLabel),
                        "parent": .string(frameLabel),
                        "owner": .string(ref),
                        "url": .string(childSnap.url ?? registered.url),
                        "origin": .string(childSnap.origin ?? registered.origin),
                        "rect": Self.rectJSON(iframePaneRect),
                        "available": .bool(true)
                    ])
                    let nested = await collectFrameNodes(
                        frameToken: childToken,
                        frameLabel: childLabel,
                        frameInfo: registered.frameInfo,
                        rawNodes: childSnap.nodes ?? [],
                        hasIframes: !(childSnap.iframes ?? []).isEmpty,
                        offsetX: childOffsetX,
                        offsetY: childOffsetY,
                        clipRectInPane: childClip.isNull ? .zero : childClip,
                        mainVV: mainVV,
                        pageZoom: pageZoom,
                        hostView: hostView,
                        webView: webView,
                        space: space,
                        framesOut: &framesOut,
                        visitedTokens: &visitedTokens
                    )
                    builtChildren.append(contentsOf: nested)
                } else {
                    space.markFrameReplaced(childToken)
                    framesOut.append([
                        "frame": .string(childLabel),
                        "parent": .string(frameLabel),
                        "owner": .string(ref),
                        "url": .string(registered.url),
                        "origin": .string(registered.origin),
                        "rect": Self.rectJSON(iframePaneRect),
                        "available": .bool(false),
                        "reason": .string("frame_unavailable")
                    ])
                }
            } else {
                let stitch = stitchedByOwner[raw.localId]
                let url = stitch?.src ?? ""
                let reason = (stitch?.posted == false) ? "iframe_not_scriptable" : "frame_unavailable"
                framesOut.append([
                    "frame": .string(space.allocateUnavailableFrameLabel()),
                    "parent": .string(frameLabel),
                    "owner": .string(ref),
                    "url": .string(url),
                    "origin": .string(SurfAceBrowserControl.originString(for: url)),
                    "rect": Self.rectJSON(iframePaneRect),
                    "available": .bool(false),
                    "reason": .string(reason)
                ])
            }
        }

        if !builtChildren.isEmpty {
            node["children"] = .array(builtChildren.map(SurfAceLocklessJSON.object))
        }
        return node
    }

    private static func collectInteractiveNodes(
        from nodes: [SurfAceFleetFields],
        into output: inout [SurfAceLocklessJSON]
    ) {
        for node in nodes {
            let role = node["role"]?.fleetString ?? ""
            let states = Set(node["states"]?.fleetArray?.compactMap(\.fleetString) ?? [])
            if SurfAceBrowserControl.interactiveRoles.contains(role)
                || states.contains("focusable")
                || states.contains("editable") {
                var flattened = node
                flattened.removeValue(forKey: "children")
                output.append(.object(flattened))
            }
            if let children = node["children"]?.fleetArray {
                let childObjects = children.compactMap(\.fleetObject)
                collectInteractiveNodes(from: childObjects, into: &output)
            }
        }
    }

    // MARK: - Act Execution (on Per-Pane Queue)

    private func executeAct(
        request: SurfAceOutboundRequest,
        expect: BrowserExpectInput,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let context = try resolvePane(for: request.target, runtime: runtime)
        let currentView = currentViewForError(context: context)

        if context.material.annotationMode || context.pane.annotationMode {
            context.pane.toast = "Finish annotation (Done) to navigate"
            throw SurfAceFleetError(
                "drawing_mode",
                "Browser acts are refused while the pane is in drawing mode",
                details: ["view": .object(currentView)]
            )
        }

        guard expect.browserEpoch == browserEpoch,
              expect.entryId == context.entryId,
              let mainToken = context.hostView.currentBrowserDocumentId,
              expect.documentId == mainToken else {
            throw SurfAceFleetError(
                "stale_view",
                "The page view has changed since the last observation",
                details: ["view": .object(currentView)]
            )
        }

        let space = refSpace(for: context.paneKey, entryId: context.entryId)

        var browserPayload: SurfAceFleetFields
        var scrollOverride: CGPoint?
        switch request.action {
        case "browser.click":
            let clickResult = try await executeClick(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
            browserPayload = clickResult.payload
            scrollOverride = clickResult.scrollOverride
        case "browser.type":
            browserPayload = try await executeType(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
        case "browser.fill":
            browserPayload = try await executeFill(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
        case "browser.press":
            browserPayload = try await executePress(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
        case "browser.scroll":
            let scrollResult = try await executeScroll(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
            browserPayload = scrollResult.payload
            scrollOverride = scrollResult.scrollOverride
        case "browser.select":
            browserPayload = try await executeSelect(
                args: request.arguments,
                context: context,
                mainToken: mainToken,
                space: space,
                runtime: runtime
            )
        case "browser.back":
            guard context.hostView.currentBrowserCanGoBack else {
                throw SurfAceFleetError(
                    "no_page_history",
                    "The page has no back history",
                    details: ["view": .object(currentView)]
                )
            }
            context.hostView.browserGoBack()
            browserPayload = [:]
        case "browser.forward":
            guard context.hostView.currentBrowserCanGoForward else {
                throw SurfAceFleetError(
                    "no_page_history",
                    "The page has no forward history",
                    details: ["view": .object(currentView)]
                )
            }
            context.hostView.browserGoForward()
            browserPayload = [:]
        case "browser.reload":
            context.hostView.reloadBrowserURL()
            browserPayload = [:]
        default:
            throw SurfAceFleetError("unsupported_action", "This Apple target does not support " + request.action)
        }

        let afterContext = (try? resolvePane(for: request.target, runtime: runtime)) ?? context
        let afterDocId = afterContext.hostView.currentBrowserDocumentId ?? mainToken
        let afterView = buildView(
            material: afterContext.material,
            pane: afterContext.pane,
            hostView: afterContext.hostView,
            documentId: afterDocId,
            scrollOverride: scrollOverride
        )
        browserPayload["view"] = .object(afterView)

        return [
            "state": .string("dispatched"),
            "browser": .object(browserPayload)
        ]
    }

    // MARK: - Individual Actions

    private func resolveRefTarget(
        _ ref: String,
        space: SurfAceBrowserRefSpace,
        context: ResolvedPaneContext,
        mainToken: String
    ) throws -> (frameToken: String, localId: Int, frameInfo: WKFrameInfo?, isMain: Bool) {
        let view = currentViewForError(context: context)
        switch space.lookup(ref) {
        case .unknown:
            throw SurfAceFleetError(
                "stale_ref",
                "The target element reference is unknown in this view",
                details: ["ref": .string(ref), "reason": .string("unknown"), "view": .object(view)]
            )
        case .documentReplaced:
            throw SurfAceFleetError(
                "stale_ref",
                "The target element's document was replaced",
                details: ["ref": .string(ref), "reason": .string("document_replaced"), "view": .object(view)]
            )
        case .resolved(let frameToken, let localId):
            let isMain = (frameToken == mainToken)
            guard let state = context.hostView.browserControlRegistry.existingState(for: context.webView),
                  let registered = state.framesByToken[frameToken] else {
                if isMain {
                    throw SurfAceFleetError(
                        "stale_view",
                        "The page document changed before dispatch",
                        details: ["view": .object(view)]
                    )
                }
                space.markFrameReplaced(frameToken)
                throw SurfAceFleetError(
                    "stale_ref",
                    "The target frame's document was replaced",
                    details: ["ref": .string(ref), "reason": .string("document_replaced"), "view": .object(view)]
                )
            }
            return (frameToken, localId, registered.frameInfo, isMain)
        }
    }

    private func mapJSError(
        _ response: JSActionResponse,
        ref: String?,
        frameToken: String,
        isMain: Bool,
        space: SurfAceBrowserRefSpace,
        context: ResolvedPaneContext,
        runtime: SurfAceRuntime
    ) -> SurfAceFleetError {
        let freshContext = (try? resolvePane(for: context.paneKeyTarget, runtime: runtime)) ?? context
        let view = currentViewForError(context: freshContext)
        switch response.error {
        case "document_replaced":
            if isMain {
                return SurfAceFleetError(
                    "stale_view",
                    "The page document changed before dispatch",
                    details: ["view": .object(view)]
                )
            }
            context.hostView.browserControlRegistry.invalidateFrame(
                frameToken,
                in: context.webView,
                onFramesInvalidated: { [weak self] _, tokens in
                    self?.handleFramesInvalidated(tokens: tokens)
                }
            )
            space.markFrameReplaced(frameToken)
            return SurfAceFleetError(
                "stale_ref",
                "The target frame's document was replaced",
                details: [
                    "ref": .string(ref ?? ""),
                    "reason": .string("document_replaced"),
                    "view": .object(view)
                ]
            )
        case "detached":
            return SurfAceFleetError(
                "stale_ref",
                "The target element is no longer connected to the document",
                details: [
                    "ref": .string(ref ?? ""),
                    "reason": .string("detached"),
                    "view": .object(view)
                ]
            )
        case "not_editable":
            var details: SurfAceFleetFields = [:]
            if let ref { details["ref"] = .string(ref) }
            return SurfAceFleetError(
                "not_editable",
                "The target element is not editable",
                details: details.isEmpty ? nil : details
            )
        case "not_select":
            return SurfAceFleetError(
                "not_select",
                "The target element is not a <select>",
                details: ref.map { ["ref": .string($0)] }
            )
        case "option_not_found":
            var details: SurfAceFleetFields = [
                "missing": .array((response.missing ?? []).map(SurfAceLocklessJSON.string))
            ]
            if let ref { details["ref"] = .string(ref) }
            return SurfAceFleetError(
                "option_not_found",
                "One or more requested options were not found",
                details: details
            )
        case "invalid_key":
            return SurfAceFleetError(
                "invalid_key",
                "Key expression is empty or has an unrecognized modifier",
                details: ["key": .string(response.key ?? "")]
            )
        case "script_unavailable":
            if !isMain {
                var details: SurfAceFleetFields = ["frame": .string(space.frameLabel(for: frameToken))]
                if let ref { details["ref"] = .string(ref) }
                return SurfAceFleetError("frame_unavailable", "The target frame is unavailable", details: details)
            }
            return SurfAceFleetError("browser_unavailable", "Browser control script is unavailable", details: ["view": .object(view)])
        default:
            return SurfAceFleetError(
                "browser_unavailable",
                "Browser action could not be dispatched",
                details: ["view": .object(view)]
            )
        }
    }

    @discardableResult
    private func scrollAncestorIframesIntoView(
        for frameToken: String,
        mainToken: String,
        context: ResolvedPaneContext
    ) async -> CGPoint? {
        let registry = context.hostView.browserControlRegistry
        let ancestors = registry.ancestorChain(
            for: frameToken,
            in: context.webView
        )
        var mainScroll: CGPoint?
        for ancestor in ancestors {
            guard let ancestorFrame = registry
                .existingState(for: context.webView)?.framesByToken[ancestor.parentToken]?.frameInfo else {
                continue
            }
            if let response: JSActionResponse = try? await callFrame(
                webView: context.webView,
                frameInfo: ancestorFrame,
                command: "scrollIntoView",
                args: [
                    "expectedToken": .string(ancestor.parentToken),
                    "localId": .integer(Int64(ancestor.ownerLocalId))
                ]
            ), response.ok {
                if let contentRect = response.contentRect {
                    registry.updateStitchedContentRect(
                        parentToken: ancestor.parentToken,
                        ownerLocalId: ancestor.ownerLocalId,
                        contentRect: contentRect.cgRect,
                        in: context.webView
                    )
                }
                if ancestor.parentToken == mainToken, let scroll = response.scroll {
                    mainScroll = CGPoint(x: scroll.x, y: scroll.y)
                }
            }
        }
        return mainScroll
    }

    private func executeClick(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> (payload: SurfAceFleetFields, scrollOverride: CGPoint?) {
        let target = try BrowserTargetInput.parseRequired(from: args["target"])
        switch target {
        case .ref(let ref):
            let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)

            // If target is inside an iframe, scroll ancestor iframe owners into view first
            // and refresh their cached contentRects before computing dispatched.point.
            var ancestorMainScroll: CGPoint?
            if !resolved.isMain {
                ancestorMainScroll = await scrollAncestorIframesIntoView(
                    for: resolved.frameToken,
                    mainToken: mainToken,
                    context: context
                )
            }

            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: resolved.frameInfo,
                frameToken: resolved.frameToken,
                isMain: resolved.isMain,
                ref: ref,
                space: space,
                context: context,
                command: "clickRef",
                args: [
                    "expectedToken": .string(resolved.frameToken),
                    "localId": .integer(Int64(resolved.localId))
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: ref, frameToken: resolved.frameToken, isMain: resolved.isMain, space: space, context: context, runtime: runtime)
            }

            var finalFrameToken = resolved.frameToken
            var finalResponse = response
            var hitMatchedOverride: Bool?

            if response.delegateToIframe == true,
               let iframeLocalId = response.iframeLocalId,
               let childX = response.childX,
               let childY = response.childY {
                // An iframe was covering the target element at its center!
                let delegated = try await forwardPointClickIntoIframes(
                    startFrameToken: resolved.frameToken,
                    startFrameInfo: resolved.frameInfo,
                    iframeLocalId: iframeLocalId,
                    childX: childX,
                    childY: childY,
                    context: context,
                    space: space,
                    runtime: runtime
                )
                finalFrameToken = delegated.frameToken
                finalResponse = delegated.response
                hitMatchedOverride = false
            }

            var result: SurfAceFleetFields = [:]
            if let hit = finalResponse.hit {
                result["hit"] = .object(buildHitJSON(
                    hit,
                    frameToken: finalFrameToken,
                    space: space,
                    matchedOverride: hitMatchedOverride
                ))
            }
            if let cssPoint = response.cssPoint {
                let offset = context.hostView.browserControlRegistry.composedOffsetInMainCSS(
                    for: resolved.frameToken,
                    in: context.webView
                )
                let mainVV: JSVisualViewport
                if resolved.isMain, let vv = response.visualViewport {
                    mainVV = vv
                } else {
                    mainVV = await currentMainVisualViewport(context: context)
                }
                let pageZoom = max(Double(context.webView.pageZoom), 0.01)
                let viewportPoint = convertMainCSSPointToPane(
                    CGPoint(x: cssPoint.x + Double(offset.x), y: cssPoint.y + Double(offset.y)),
                    mainVV: mainVV,
                    pageZoom: pageZoom,
                    webView: context.webView,
                    hostView: context.hostView
                )
                result["dispatched"] = .object([
                    "point": .object([
                        "x": .double(Double(viewportPoint.x)),
                        "y": .double(Double(viewportPoint.y))
                    ])
                ])
            }
            let scrollOverride: CGPoint?
            if resolved.isMain {
                scrollOverride = response.scroll.map { CGPoint(x: $0.x, y: $0.y) }
            } else {
                scrollOverride = ancestorMainScroll
            }
            return (result, scrollOverride)

        case .point(let panePoint):
            let bounds = context.hostView.bounds
            guard panePoint.x >= 0, panePoint.y >= 0,
                  panePoint.x <= bounds.width, panePoint.y <= bounds.height else {
                throw SurfAceFleetError(
                    "outside_viewport",
                    "The coordinate target lies outside the pane's viewport",
                    details: [
                        "point": .object(["x": .double(Double(panePoint.x)), "y": .double(Double(panePoint.y))]),
                        "view": .object(currentViewForError(context: context))
                    ]
                )
            }
            let wvPoint = context.hostView.convert(panePoint, to: context.webView)
            let pageZoom = max(Double(context.webView.pageZoom), 0.01)
            let mainFrameInfo = context.hostView.browserControlRegistry
                .existingState(for: context.webView)?.framesByToken[mainToken]?.frameInfo

            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: mainFrameInfo,
                frameToken: mainToken,
                isMain: true,
                ref: nil,
                space: space,
                context: context,
                command: "clickPoint",
                args: [
                    "expectedToken": .string(mainToken),
                    "mode": .string("webViewPoint"),
                    "x": .double(Double(wvPoint.x)),
                    "y": .double(Double(wvPoint.y)),
                    "pageZoom": .double(pageZoom)
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: nil, frameToken: mainToken, isMain: true, space: space, context: context, runtime: runtime)
            }

            var finalFrameToken = mainToken
            var finalResponse = response
            if response.delegateToIframe == true,
               let iframeLocalId = response.iframeLocalId,
               let childX = response.childX,
               let childY = response.childY {
                let delegated = try await forwardPointClickIntoIframes(
                    startFrameToken: mainToken,
                    startFrameInfo: mainFrameInfo,
                    iframeLocalId: iframeLocalId,
                    childX: childX,
                    childY: childY,
                    context: context,
                    space: space,
                    runtime: runtime
                )
                finalFrameToken = delegated.frameToken
                finalResponse = delegated.response
            }

            var result: SurfAceFleetFields = [
                "dispatched": .object([
                    "point": .object([
                        "x": .double(Double(panePoint.x)),
                        "y": .double(Double(panePoint.y))
                    ])
                ])
            ]
            if let hit = finalResponse.hit {
                result["hit"] = .object(buildHitJSON(
                    hit,
                    frameToken: finalFrameToken,
                    space: space,
                    matchedOverride: true
                ))
            } else {
                result["hit"] = .object(["ref": .null, "matched": .bool(true)])
            }
            return (result, nil)
        }
    }

    private func resolveOrStitchChildFrame(
        parentToken: String,
        parentFrameInfo: WKFrameInfo?,
        iframeLocalId: Int,
        context: ResolvedPaneContext,
        space: SurfAceBrowserRefSpace
    ) async throws -> (token: String, frameInfo: WKFrameInfo) {
        let registry = context.hostView.browserControlRegistry
        if let existing = registry.existingState(for: context.webView)?.stitchedChildren[parentToken]?[iframeLocalId],
           let registered = registry.existingState(for: context.webView)?.framesByToken[existing.childToken] {
            return (existing.childToken, registered.frameInfo)
        }
        let stitchOp = registry.beginStitchOperation(in: context.webView)
        defer { registry.endStitchOperation(stitchOp, in: context.webView) }
        if let stitchResp: JSStitchSingleResponse = try? await callFrame(
            webView: context.webView,
            frameInfo: parentFrameInfo,
            command: "stitchSingleIframe",
            args: [
                "expectedToken": .string(parentToken),
                "ownerLocalId": .integer(Int64(iframeLocalId))
            ]
        ), stitchResp.ok, let child = stitchResp.child, child.posted {
            if let childToken = await registry.waitForStitchReply(
                nonce: child.nonce,
                parentToken: parentToken,
                ownerLocalId: iframeLocalId,
                contentRect: child.rect.cgRect,
                in: context.webView,
                timeoutNanoseconds: 500_000_000,
                onFramesInvalidated: { [weak self] _, tokens in
                    self?.handleFramesInvalidated(tokens: tokens)
                }
            ),
               let registered = registry.existingState(for: context.webView)?.framesByToken[childToken] {
                return (childToken, registered.frameInfo)
            }
        }
        throw SurfAceFleetError(
            "frame_unavailable",
            "The child iframe cannot be reached",
            details: ["frame": .string(space.allocateUnavailableFrameLabel())]
        )
    }

    private func forwardPointClickIntoIframes(
        startFrameToken: String,
        startFrameInfo: WKFrameInfo?,
        iframeLocalId: Int,
        childX: Double,
        childY: Double,
        context: ResolvedPaneContext,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> (frameToken: String, response: JSActionResponse) {
        var currentParentToken = startFrameToken
        var currentParentFrameInfo = startFrameInfo
        var currentIframeLocalId = iframeLocalId
        var x = childX
        var y = childY

        for _ in 0..<16 {
            let child = try await resolveOrStitchChildFrame(
                parentToken: currentParentToken,
                parentFrameInfo: currentParentFrameInfo,
                iframeLocalId: currentIframeLocalId,
                context: context,
                space: space
            )
            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: child.frameInfo,
                frameToken: child.token,
                isMain: false,
                ref: nil,
                space: space,
                context: context,
                command: "clickPoint",
                args: [
                    "expectedToken": .string(child.token),
                    "mode": .string("frameCSS"),
                    "x": .double(x),
                    "y": .double(y)
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: nil, frameToken: child.token, isMain: false, space: space, context: context, runtime: runtime)
            }
            if response.delegateToIframe == true,
               let nextLocalId = response.iframeLocalId,
               let nextX = response.childX,
               let nextY = response.childY {
                currentParentToken = child.token
                currentParentFrameInfo = child.frameInfo
                currentIframeLocalId = nextLocalId
                x = nextX
                y = nextY
                continue
            }
            return (child.token, response)
        }
        throw SurfAceFleetError(
            "frame_unavailable",
            "Nested iframe depth exceeded",
            details: ["frame": .string(space.frameLabel(for: currentParentToken))]
        )
    }

    private func resolveFocusedFrame(
        mainToken: String,
        context: ResolvedPaneContext,
        space: SurfAceBrowserRefSpace
    ) async -> (frameToken: String, frameInfo: WKFrameInfo?, isMain: Bool) {
        let registry = context.hostView.browserControlRegistry
        var currentToken = mainToken
        var currentFrameInfo = registry.existingState(for: context.webView)?.framesByToken[mainToken]?.frameInfo
        var isMain = true

        for _ in 0..<16 {
            guard let probe: JSActionResponse = try? await callFrame(
                webView: context.webView,
                frameInfo: currentFrameInfo,
                command: "getFocusedIframe",
                args: ["expectedToken": .string(currentToken)]
            ), probe.ok, let iframeLocalId = probe.iframeLocalId else {
                break
            }
            if let child = try? await resolveOrStitchChildFrame(
                parentToken: currentToken,
                parentFrameInfo: currentFrameInfo,
                iframeLocalId: iframeLocalId,
                context: context,
                space: space
            ) {
                currentToken = child.token
                currentFrameInfo = child.frameInfo
                isMain = false
            } else {
                break
            }
        }
        return (currentToken, currentFrameInfo, isMain)
    }

    private func executeType(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let ref = try BrowserTargetInput.parseRefOptional(from: args["target"])
        let text = args["text"]?.fleetString ?? ""

        let frameToken: String
        let frameInfo: WKFrameInfo?
        let isMain: Bool
        var jsArgs: SurfAceFleetFields = ["text": .string(text)]

        if let ref {
            let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)
            frameToken = resolved.frameToken
            frameInfo = resolved.frameInfo
            isMain = resolved.isMain
            jsArgs["localId"] = .integer(Int64(resolved.localId))
        } else {
            let focused = await resolveFocusedFrame(mainToken: mainToken, context: context, space: space)
            frameToken = focused.frameToken
            frameInfo = focused.frameInfo
            isMain = focused.isMain
        }
        jsArgs["expectedToken"] = .string(frameToken)

        let response: JSActionResponse = try await callFrameWithRecovery(
            webView: context.webView,
            frameInfo: frameInfo,
            frameToken: frameToken,
            isMain: isMain,
            ref: ref,
            space: space,
            context: context,
            command: "type",
            args: jsArgs
        )
        guard response.ok else {
            throw mapJSError(response, ref: ref, frameToken: frameToken, isMain: isMain, space: space, context: context, runtime: runtime)
        }
        return [
            "focused": response.focused.map { .object(buildHitJSON($0, frameToken: frameToken, space: space)) } ?? .null
        ]
    }

    private func executeFill(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let ref = try BrowserTargetInput.parseRefRequired(from: args["target"])
        let text = args["text"]?.fleetString ?? ""
        let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)

        let response: JSActionResponse = try await callFrameWithRecovery(
            webView: context.webView,
            frameInfo: resolved.frameInfo,
            frameToken: resolved.frameToken,
            isMain: resolved.isMain,
            ref: ref,
            space: space,
            context: context,
            command: "fill",
            args: [
                "expectedToken": .string(resolved.frameToken),
                "localId": .integer(Int64(resolved.localId)),
                "text": .string(text)
            ]
        )
        guard response.ok else {
            throw mapJSError(response, ref: ref, frameToken: resolved.frameToken, isMain: resolved.isMain, space: space, context: context, runtime: runtime)
        }
        return [
            "focused": response.focused.map { .object(buildHitJSON($0, frameToken: resolved.frameToken, space: space)) } ?? .null
        ]
    }

    private func executePress(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let ref = try BrowserTargetInput.parseRefOptional(from: args["target"])
        guard let key = args["key"]?.fleetString, SurfAceBrowserControl.isValidKeyExpression(key) else {
            throw SurfAceFleetError(
                "invalid_key",
                "Key expression is empty or has an unrecognized modifier",
                details: ["key": .string(args["key"]?.fleetString ?? "")]
            )
        }

        let frameToken: String
        let frameInfo: WKFrameInfo?
        let isMain: Bool
        var jsArgs: SurfAceFleetFields = ["key": .string(key)]

        if let ref {
            let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)
            frameToken = resolved.frameToken
            frameInfo = resolved.frameInfo
            isMain = resolved.isMain
            jsArgs["localId"] = .integer(Int64(resolved.localId))
        } else {
            let focused = await resolveFocusedFrame(mainToken: mainToken, context: context, space: space)
            frameToken = focused.frameToken
            frameInfo = focused.frameInfo
            isMain = focused.isMain
        }
        jsArgs["expectedToken"] = .string(frameToken)

        let response: JSActionResponse = try await callFrameWithRecovery(
            webView: context.webView,
            frameInfo: frameInfo,
            frameToken: frameToken,
            isMain: isMain,
            ref: ref,
            space: space,
            context: context,
            command: "press",
            args: jsArgs
        )
        guard response.ok else {
            throw mapJSError(response, ref: ref, frameToken: frameToken, isMain: isMain, space: space, context: context, runtime: runtime)
        }
        return [
            "focused": response.focused.map { .object(buildHitJSON($0, frameToken: frameToken, space: space)) } ?? .null
        ]
    }

    private func executeScroll(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> (payload: SurfAceFleetFields, scrollOverride: CGPoint?) {
        let mode = args["mode"]?.fleetString ?? ""
        if mode == "into_view" {
            let ref = try BrowserTargetInput.parseRefRequired(from: args["target"])
            let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)
            var ancestorMainScroll: CGPoint?
            if !resolved.isMain {
                ancestorMainScroll = await scrollAncestorIframesIntoView(
                    for: resolved.frameToken,
                    mainToken: mainToken,
                    context: context
                )
            }
            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: resolved.frameInfo,
                frameToken: resolved.frameToken,
                isMain: resolved.isMain,
                ref: ref,
                space: space,
                context: context,
                command: "scrollIntoView",
                args: [
                    "expectedToken": .string(resolved.frameToken),
                    "localId": .integer(Int64(resolved.localId))
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: ref, frameToken: resolved.frameToken, isMain: resolved.isMain, space: space, context: context, runtime: runtime)
            }
            let scrollOverride: CGPoint?
            if resolved.isMain {
                scrollOverride = response.scroll.map { CGPoint(x: $0.x, y: $0.y) }
            } else {
                scrollOverride = ancestorMainScroll
            }
            return ([:], scrollOverride)
        }

        // mode == "by"
        guard let deltaObj = args["delta"]?.fleetObject,
              let dx = deltaObj["x"]?.fleetNumber,
              let dy = deltaObj["y"]?.fleetNumber,
              dx.isFinite, dy.isFinite else {
            throw SurfAceFleetError("invalid_message", "browser.scroll 'by' requires a finite delta point")
        }
        let target = try BrowserTargetInput.parseOptional(from: args["target"])
        let presentationScale = max(Double(context.hostView.currentBrowserPresentationScale), 0.01)
        let pageZoom = max(Double(context.webView.pageZoom), 0.01)

        switch target {
        case nil:
            var scrollOverride: CGPoint?
            let sceneState = context.hostView.window?.windowScene?.activationState
            if sceneState == .foregroundActive || sceneState == .foregroundInactive {
                // Native page scroll (§7.4): setContentOffset clamped to content bounds.
                context.hostView.scrollBrowserPage(byViewportDelta: CGPoint(x: dx, y: dy))
            } else {
                // WebKit does not apply native scroll offsets to a web view whose window scene is
                // in the background, so the page scrolls from script there.
                let mainFrameInfo = context.hostView.browserControlRegistry
                    .existingState(for: context.webView)?.framesByToken[mainToken]?.frameInfo
                let response: JSActionResponse = try await callFrameWithRecovery(
                    webView: context.webView,
                    frameInfo: mainFrameInfo,
                    frameToken: mainToken,
                    isMain: true,
                    ref: nil,
                    space: space,
                    context: context,
                    command: "scrollPage",
                    args: [
                        "expectedToken": .string(mainToken),
                        "deltaX": .double(dx),
                        "deltaY": .double(dy),
                        "presentationScale": .double(presentationScale),
                        "pageZoom": .double(pageZoom)
                    ]
                )
                guard response.ok else {
                    throw mapJSError(response, ref: nil, frameToken: mainToken, isMain: true, space: space, context: context, runtime: runtime)
                }
                scrollOverride = response.scroll.map { CGPoint(x: $0.x, y: $0.y) }
            }
            return ([
                "dispatched": .object([
                    "delta": .object(["x": .double(dx), "y": .double(dy)])
                ])
            ], scrollOverride)
        case .ref(let ref):
            let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)
            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: resolved.frameInfo,
                frameToken: resolved.frameToken,
                isMain: resolved.isMain,
                ref: ref,
                space: space,
                context: context,
                command: "scrollByElement",
                args: [
                    "expectedToken": .string(resolved.frameToken),
                    "localId": .integer(Int64(resolved.localId)),
                    "deltaX": .double(dx),
                    "deltaY": .double(dy),
                    "presentationScale": .double(presentationScale),
                    "pageZoom": .double(pageZoom)
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: ref, frameToken: resolved.frameToken, isMain: resolved.isMain, space: space, context: context, runtime: runtime)
            }
            let scrollOverride = resolved.isMain ? response.scroll.map { CGPoint(x: $0.x, y: $0.y) } : nil
            return ([
                "dispatched": .object([
                    "delta": .object(["x": .double(dx), "y": .double(dy)])
                ])
            ], scrollOverride)
        case .point(let panePoint):
            let bounds = context.hostView.bounds
            guard panePoint.x >= 0, panePoint.y >= 0,
                  panePoint.x <= bounds.width, panePoint.y <= bounds.height else {
                throw SurfAceFleetError(
                    "outside_viewport",
                    "The coordinate target lies outside the pane's viewport",
                    details: [
                        "point": .object(["x": .double(Double(panePoint.x)), "y": .double(Double(panePoint.y))]),
                        "view": .object(currentViewForError(context: context))
                    ]
                )
            }
            let wvPoint = context.hostView.convert(panePoint, to: context.webView)
            let mainFrameInfo = context.hostView.browserControlRegistry
                .existingState(for: context.webView)?.framesByToken[mainToken]?.frameInfo

            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: mainFrameInfo,
                frameToken: mainToken,
                isMain: true,
                ref: nil,
                space: space,
                context: context,
                command: "scrollByPoint",
                args: [
                    "expectedToken": .string(mainToken),
                    "mode": .string("webViewPoint"),
                    "x": .double(Double(wvPoint.x)),
                    "y": .double(Double(wvPoint.y)),
                    "deltaX": .double(dx),
                    "deltaY": .double(dy),
                    "presentationScale": .double(presentationScale),
                    "pageZoom": .double(pageZoom)
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: nil, frameToken: mainToken, isMain: true, space: space, context: context, runtime: runtime)
            }
            let scrollOverride: CGPoint?
            if response.delegateToIframe == true,
               let iframeLocalId = response.iframeLocalId,
               let childX = response.childX,
               let childY = response.childY {
                try await forwardPointScrollIntoIframes(
                    startFrameToken: mainToken,
                    startFrameInfo: mainFrameInfo,
                    iframeLocalId: iframeLocalId,
                    childX: childX,
                    childY: childY,
                    dx: dx,
                    dy: dy,
                    presentationScale: presentationScale,
                    pageZoom: pageZoom,
                    context: context,
                    space: space,
                    runtime: runtime
                )
                scrollOverride = nil
            } else {
                scrollOverride = response.scroll.map { CGPoint(x: $0.x, y: $0.y) }
            }
            return ([
                "dispatched": .object([
                    "point": .object(["x": .double(Double(panePoint.x)), "y": .double(Double(panePoint.y))]),
                    "delta": .object(["x": .double(dx), "y": .double(dy)])
                ])
            ], scrollOverride)
        }
    }

    private func forwardPointScrollIntoIframes(
        startFrameToken: String,
        startFrameInfo: WKFrameInfo?,
        iframeLocalId: Int,
        childX: Double,
        childY: Double,
        dx: Double,
        dy: Double,
        presentationScale: Double,
        pageZoom: Double,
        context: ResolvedPaneContext,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws {
        var currentParentToken = startFrameToken
        var currentParentFrameInfo = startFrameInfo
        var currentIframeLocalId = iframeLocalId
        var x = childX
        var y = childY

        for _ in 0..<16 {
            let child = try await resolveOrStitchChildFrame(
                parentToken: currentParentToken,
                parentFrameInfo: currentParentFrameInfo,
                iframeLocalId: currentIframeLocalId,
                context: context,
                space: space
            )
            let response: JSActionResponse = try await callFrameWithRecovery(
                webView: context.webView,
                frameInfo: child.frameInfo,
                frameToken: child.token,
                isMain: false,
                ref: nil,
                space: space,
                context: context,
                command: "scrollByPoint",
                args: [
                    "expectedToken": .string(child.token),
                    "mode": .string("frameCSS"),
                    "x": .double(x),
                    "y": .double(y),
                    "deltaX": .double(dx),
                    "deltaY": .double(dy),
                    "presentationScale": .double(presentationScale),
                    "pageZoom": .double(pageZoom)
                ]
            )
            guard response.ok else {
                throw mapJSError(response, ref: nil, frameToken: child.token, isMain: false, space: space, context: context, runtime: runtime)
            }
            if response.delegateToIframe == true,
               let nextLocalId = response.iframeLocalId,
               let nextX = response.childX,
               let nextY = response.childY {
                currentParentToken = child.token
                currentParentFrameInfo = child.frameInfo
                currentIframeLocalId = nextLocalId
                x = nextX
                y = nextY
                continue
            }
            return
        }
    }

    private func executeSelect(
        args: SurfAceFleetFields,
        context: ResolvedPaneContext,
        mainToken: String,
        space: SurfAceBrowserRefSpace,
        runtime: SurfAceRuntime
    ) async throws -> SurfAceFleetFields {
        let ref = try BrowserTargetInput.parseRefRequired(from: args["target"])
        let values = (args["values"]?.fleetArray ?? []).compactMap(\.fleetString)
        let resolved = try resolveRefTarget(ref, space: space, context: context, mainToken: mainToken)

        let response: JSActionResponse = try await callFrameWithRecovery(
            webView: context.webView,
            frameInfo: resolved.frameInfo,
            frameToken: resolved.frameToken,
            isMain: resolved.isMain,
            ref: ref,
            space: space,
            context: context,
            command: "select",
            args: [
                "expectedToken": .string(resolved.frameToken),
                "localId": .integer(Int64(resolved.localId)),
                "values": .array(values.map(SurfAceLocklessJSON.string))
            ]
        )
        guard response.ok else {
            throw mapJSError(response, ref: ref, frameToken: resolved.frameToken, isMain: resolved.isMain, space: space, context: context, runtime: runtime)
        }
        var result: SurfAceFleetFields = [
            "selected": .array((response.selected ?? []).map(SurfAceLocklessJSON.string))
        ]
        if let focused = response.focused {
            result["focused"] = .object(buildHitJSON(focused, frameToken: resolved.frameToken, space: space))
        }
        return result
    }

    // MARK: - Helpers

    private func buildHitJSON(
        _ hit: JSHitInfo,
        frameToken: String,
        space: SurfAceBrowserRefSpace,
        matchedOverride: Bool? = nil
    ) -> SurfAceFleetFields {
        let ref = hit.localId.flatMap { space.existingRef(for: frameToken, localId: $0) }
        var fields: SurfAceFleetFields = [
            "ref": ref.map(SurfAceLocklessJSON.string) ?? .null,
            "matched": .bool(matchedOverride ?? hit.matched)
        ]
        if let role = hit.role, !role.isEmpty {
            fields["role"] = .string(role)
        }
        if let name = hit.name, !name.isEmpty {
            fields["name"] = .string(name)
        }
        return fields
    }

    private func currentMainVisualViewport(context: ResolvedPaneContext) async -> JSVisualViewport {
        if let info: JSFrameInfoResponse = try? await callFrame(
            webView: context.webView,
            frameInfo: nil,
            command: "getFrameInfo",
            args: [:]
        ), let vv = info.visualViewport {
            return vv
        }
        let zoom = Double(context.webView.scrollView.zoomScale)
        return JSVisualViewport(
            offsetLeft: 0,
            offsetTop: 0,
            scale: zoom > 0 ? zoom : 1,
            width: Double(context.webView.bounds.width),
            height: Double(context.webView.bounds.height)
        )
    }

    private func convertMainCSSRectToPane(
        _ cssRect: CGRect,
        mainVV: JSVisualViewport,
        pageZoom: Double,
        webView: WKWebView,
        hostView: SurfAceSurfaceHostView
    ) -> CGRect {
        let scale = (mainVV.scale > 0 ? mainVV.scale : 1.0) * pageZoom
        let wvRect = CGRect(
            x: (Double(cssRect.origin.x) - mainVV.offsetLeft) * scale,
            y: (Double(cssRect.origin.y) - mainVV.offsetTop) * scale,
            width: Double(cssRect.width) * scale,
            height: Double(cssRect.height) * scale
        )
        return webView.convert(wvRect, to: hostView)
    }

    private func convertMainCSSPointToPane(
        _ cssPoint: CGPoint,
        mainVV: JSVisualViewport,
        pageZoom: Double,
        webView: WKWebView,
        hostView: SurfAceSurfaceHostView
    ) -> CGPoint {
        let scale = (mainVV.scale > 0 ? mainVV.scale : 1.0) * pageZoom
        let wvPoint = CGPoint(
            x: (Double(cssPoint.x) - mainVV.offsetLeft) * scale,
            y: (Double(cssPoint.y) - mainVV.offsetTop) * scale
        )
        return webView.convert(wvPoint, to: hostView)
    }

    private static func rectJSON(_ rect: CGRect) -> SurfAceLocklessJSON {
        .object([
            "x": .double(Double(rect.origin.x)),
            "y": .double(Double(rect.origin.y)),
            "width": .double(Double(rect.width)),
            "height": .double(Double(rect.height))
        ])
    }

    private func callFrame<T: Decodable>(
        webView: WKWebView,
        frameInfo: WKFrameInfo?,
        command: String,
        args: SurfAceFleetFields
    ) async throws -> T {
        let payload: SurfAceFleetFields = [
            "command": .string(command),
            "args": .object(args)
        ]
        let encoded = try JSONEncoder().encode(payload)
        let payloadJSON = String(decoding: encoded, as: UTF8.self)
        let result = try await webView.callAsyncJavaScript(
            "if (!globalThis.__surfAceBrowserControl) return JSON.stringify({ok:false,error:'script_unavailable'}); return globalThis.__surfAceBrowserControl.dispatch(payload);",
            arguments: ["payload": payloadJSON],
            in: frameInfo,
            contentWorld: SurfAceBrowserControl.contentWorld
        )
        guard let jsonString = result as? String,
              let data = jsonString.data(using: .utf8) else {
            throw SurfAceFleetError("browser_unavailable", "Browser script returned an unreadable response")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func callFrameWithRecovery<T: Decodable>(
        webView: WKWebView,
        frameInfo: WKFrameInfo?,
        frameToken: String,
        isMain: Bool,
        ref: String?,
        space: SurfAceBrowserRefSpace,
        context: ResolvedPaneContext,
        command: String,
        args: SurfAceFleetFields
    ) async throws -> T {
        do {
            return try await callFrame(
                webView: webView,
                frameInfo: frameInfo,
                command: command,
                args: args
            )
        } catch let error as SurfAceFleetError {
            throw error
        } catch {
            if isMain {
                let currentDocId = context.hostView.currentBrowserDocumentId
                if currentDocId != nil && currentDocId != frameToken {
                    throw SurfAceFleetError(
                        "stale_view",
                        "The page document changed before dispatch",
                        details: ["view": .object(currentViewForError(context: context))]
                    )
                }
                throw SurfAceFleetError(
                    "browser_unavailable",
                    "The pane's web content process could not be reached",
                    details: ["view": .object(currentViewForError(context: context))]
                )
            } else {
                var details: SurfAceFleetFields = ["frame": .string(space.frameLabel(for: frameToken))]
                if let ref { details["ref"] = .string(ref) }
                throw SurfAceFleetError(
                    "frame_unavailable",
                    "The target frame could not be reached",
                    details: details
                )
            }
        }
    }

    static func failureFields(_ error: any Error) -> SurfAceFleetFields {
        var fields = (error as? SurfAceFleetError)?.fields ?? [
            "code": .string("browser_unavailable"),
            "message": .string(error.localizedDescription)
        ]
        fields["state"] = .string("failed")
        return fields
    }
}

private extension SurfAceBrowserController.ResolvedPaneContext {
    var paneKeyTarget: SurfAceFleetTarget {
        SurfAceFleetTarget(
            fleetId: paneKey.fleetId,
            installationId: paneKey.installationId,
            windowId: paneKey.windowId,
            windowGeneration: paneKey.windowGeneration,
            paneId: paneKey.paneId,
            paneGeneration: paneKey.paneGeneration
        )
    }
}
#endif
