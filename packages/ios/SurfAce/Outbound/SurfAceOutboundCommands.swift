import CryptoKit
import Foundation

enum SurfAceOutboundCommands {
    static let readActions: Set<String> = ["inspect", "history", "read", "native.list"]

    static func read(_ request: SurfAceOutboundRequest, state: SurfAceLocklessAuthorityState) throws
        -> SurfAceFleetFields {
        let outbound = try authority(state)
        let (surface, pane) = try outbound.locate(request.target, in: state.liveSurfaces)
        var result = contentResult(pane)
        switch request.action {
        case "inspect", "history":
            let entries = outbound.history[pane.paneLineageId] ?? Self.historyEntries(pane)
            result["history"] = .array(entries.map(SurfAceLocklessJSON.object))
            if request.action == "inspect" {
                result["inventoryRevision"] = .integer(outbound.inventoryRevision)
                result["topologyRevision"] = .integer(topologyRevision(surface))
                result["layout"] = try layout(surface, outbound: outbound)
            }
        case "read":
            result["content"] = entry(pane.history.visible).map(SurfAceLocklessJSON.object) ?? .null
            result["selection"] = .null
            result["viewport"] = .null
            result["annotation"] = .object(["saved": .bool(false), "delivery": .string("none")])
        case "native.list":
            result["targets"] = .array([])
        default:
            throw SurfAceFleetError("unsupported_action", "This display does not support the requested read")
        }
        result["state"] = .string("committed")
        return result
    }

    static func edit(
        _ request: SurfAceOutboundRequest, file: SurfAceFleetFields?,
        state: inout SurfAceLocklessAuthorityState
    ) throws -> SurfAceFleetFields {
        var outbound = try authority(state)
        if let saved = outbound.receipts[request.key] {
            guard saved.request == request.canonical else {
                throw SurfAceFleetError("request_conflict", "Request ID already belongs to a different input")
            }
            return saved.result
        }
        let (surface, pane) = try outbound.locate(request.target, in: state.liveSurfaces)
        let args = request.arguments
        var result: SurfAceFleetFields
        switch request.action {
        case "show":
            let material = try content(args, file: file)
            let saved = try push(material, request: request, surface: surface, pane: pane, state: &state)
            result = contentResult(saved)
        case "open":
            guard args["expectedInventoryRevision"]?.fleetInteger == outbound.inventoryRevision else {
                throw try staleTopology(surface, outbound: outbound)
            }
            let operation = try SurfAceLocklessTopologyOperations.surfaceWindowOpen(
                state: &state, expectedSurfaceSetRevision: state.surfaceSetRevision
            )
            outbound.reconcileWindows(state.liveSurfaces)
            result = topologyResult(operation.surface, outbound: outbound)
        case "split":
            try expectTopology(args, surface: surface, outbound: outbound)
            guard let direction = args["direction"]?.fleetString, let count = args["count"]?.fleetInteger else {
                throw SurfAceFleetError("invalid_message", "A split needs its direction and pane count")
            }
            _ = try SurfAceLocklessTopologyOperations.paneSplit(
                state: &state, surfaceId: surface.surfaceId, paneId: pane.paneId,
                count: count, direction: direction, expectedTopologyRevision: surface.topologyRevision
            )
            outbound.reconcileWindows(state.liveSurfaces)
            guard let updated = state.liveSurfaces[surface.surfaceId] else { throw missingPane() }
            result = topologyResult(updated, outbound: outbound)
        case "resize":
            try expectTopology(args, surface: surface, outbound: outbound)
            result = try resize(args, surface: surface, pane: pane, outbound: &outbound, state: &state)
        case "rename":
            try expectTopology(args, surface: surface, outbound: outbound)
            let name = args["name"]?.fleetString
            guard name != nil || args["name"] == .null else {
                throw SurfAceFleetError("invalid_message", "Rename requires a title or null")
            }
            _ = try SurfAceLocklessTopologyOperations.paneRename(
                state: &state, surfaceId: surface.surfaceId, paneId: pane.paneId,
                name: name, expectedTopologyRevision: surface.topologyRevision
            )
            result = ["name": name.map(SurfAceLocklessJSON.string) ?? .null,
                      "topologyRevision": .integer(topologyRevision(surface) + 1)]
        case "close":
            try expectTopology(args, surface: surface, outbound: outbound)
            result = try close(args, surface: surface, pane: pane, outbound: &outbound, state: &state)
        case "annotations.remove":
            guard let frameId = args["frameId"]?.fleetString,
                  outbound.annotationReferences?[pane.history.visible.historyEntryId]?.frameId == frameId,
                  let strokes = args["strokeIds"]?.fleetArray,
                  let annotations = pane.history.visible.annotations.fleetObject,
                  let encoded = annotations["drawingData"]?.fleetString,
                  let drawing = Data(base64Encoded: encoded),
                  let stored = annotations["strokesById"] else {
                throw SurfAceFleetError("stale_content", "The frame is not the current pane overlay")
            }
            let transformed = try surfAceRemovingAnnotationStrokes(
                drawingData: drawing, strokesById: try stored.fleetDecode([String: SurfAceStroke].self),
                requestedStrokeIds: strokes.compactMap(\.fleetString)
            )
            var updated = pane
            var window = surface
            updated.history.visible.annotations = .object([
                "drawingData": .string(transformed.drawingData.base64EncodedString()),
                "strokesById": try SurfAceLocklessJSON.fleetEncode(transformed.strokesById)
            ])
            window.panes[String(pane.paneId)] = updated
            window.surfaceRevision += 1
            state.liveSurfaces[surface.surfaceId] = window
            result = ["frameId": .string(frameId),
                      "removedStrokeIds": .array(transformed.removedStrokeIds.map(SurfAceLocklessJSON.string))]
        case "clear", "history.move":
            guard args["expectedContentRevision"]?.fleetInteger == contentRevision(pane) else {
                throw SurfAceFleetError("stale_content", "The pane's current entry has changed",
                                        details: contentResult(pane))
            }
            if request.action == "clear" {
                _ = try SurfAceLocklessContentOperations.clear(
                    state: &state, surfaceId: surface.surfaceId, paneId: pane.paneId,
                    expectedRevision: pane.history.visible.revision
                )
            } else {
                let direction: SurfAceLocklessHistoryDirection
                switch args["direction"]?.fleetString {
                case "back": direction = .back
                case "forward": direction = .forward
                default: throw SurfAceFleetError("invalid_message", "Unknown history navigation direction")
                }
                _ = try SurfAceLocklessContentOperations.navigate(
                    state: &state, surfaceId: surface.surfaceId, paneId: pane.paneId, direction: direction
                )
            }
            guard let updated = state.liveSurfaces[surface.surfaceId]?.panes[String(pane.paneId)] else {
                throw missingPane()
            }
            result = contentResult(updated)
        default:
            throw SurfAceFleetError("unsupported_action", "This Apple target does not support \(request.action)")
        }
        result["state"] = .string("committed")
        outbound.receipts[request.key] = SurfAceOutboundReceipt(request: request.canonical, result: result)
        state.outbound = outbound
        return result
    }

    static func topologyRevision(_ surface: SurfAceLocklessSurfaceMaterial) -> Int64 {
        surface.topologyRevision + 1
    }

    static func contentRevision(_ pane: SurfAceLocklessPaneMaterial) -> Int64 {
        max(1, pane.history.nextRevision + pane.history.nextVisibleSequence - 1)
    }

    static func contentResult(_ pane: SurfAceLocklessPaneMaterial) -> SurfAceFleetFields {
        ["entryId": pane.history.visible.contentId == nil ? .null : .string(pane.history.visible.historyEntryId),
         "contentRevision": .integer(contentRevision(pane))]
    }

    static func recordBrowserVisit(_ url: URL, surfaceId: String, paneId: Int64, expectedContentId: String,
                                   state: inout SurfAceLocklessAuthorityState) throws -> String? {
        guard var surface = state.liveSurfaces[surfaceId], var pane = surface.panes[String(paneId)],
              pane.history.visible.contentId == expectedContentId, !pane.annotationMode,
              entry(pane.history.visible)?["url"] != .string(url.absoluteString) else { return nil }
        if let back = pane.history.back.last, entry(back)?["url"] == .string(url.absoluteString) {
            _ = try SurfAceLocklessContentOperations.navigate(state: &state, surfaceId: surfaceId,
                paneId: paneId, direction: .back)
            return state.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible.contentId
        }
        if let forward = pane.history.forward.last, entry(forward)?["url"] == .string(url.absoluteString) {
            _ = try SurfAceLocklessContentOperations.navigate(state: &state, surfaceId: surfaceId,
                paneId: paneId, direction: .forward)
            return state.liveSurfaces[surfaceId]?.panes[String(paneId)]?.history.visible.contentId
        }
        let previous = pane.history.visible
        let id = UUID().uuidString
        pane.history.back.append(previous)
        pane.history.forward.removeAll()
        pane.history.visible = SurfAceLocklessHistoryEntry(
            annotations: .object(["drawingData": .string(""), "strokesById": .object([:])]),
            content: .object(["url": .string(url.absoluteString),
                              "payload": .object(["kind": .string("browserURL"), "url": .string(url.absoluteString)])]),
            contentId: id, contentType: "html", historyEntryId: id,
            lastVisibleSequence: pane.history.nextVisibleSequence, provenance: previous.provenance,
            revision: pane.history.nextRevision
        )
        pane.history.nextRevision += 1
        pane.history.nextVisibleSequence += 1
        surface.panes[String(paneId)] = pane
        surface.surfaceRevision += 1
        state.liveSurfaces[surfaceId] = surface
        return id
    }

    static func historyEntries(_ pane: SurfAceLocklessPaneMaterial) -> [SurfAceFleetFields] {
        (pane.history.back + [pane.history.visible] + pane.history.forward.reversed()).compactMap(entry)
    }

    static func entry(_ value: SurfAceLocklessHistoryEntry) -> SurfAceFleetFields? {
        guard let type = value.contentType, value.contentId != nil else { return nil }
        let content = value.content.fleetObject ?? [:]
        let payload = content["payload"]?.fleetObject ?? content
        let kind = payload["kind"]?.fleetString == "browserURL" ? "url" : type
        var result: SurfAceFleetFields = ["entryId": .string(value.historyEntryId), "kind": .string(kind)]
        result["url"] = payload["url"]
        result["mediaType"] = payload["mediaType"]
        result["name"] = content["title"]
        return result
    }

    private static func authority(_ state: SurfAceLocklessAuthorityState) throws -> SurfAceOutboundState {
        guard let outbound = state.outbound else {
            throw SurfAceFleetError("offline", "The display's authority is still restoring")
        }
        return outbound
    }

    private static func missingPane() -> SurfAceFleetError {
        SurfAceFleetError("stale_target", "The pane no longer exists")
    }

    private static func content(_ args: SurfAceFleetFields, file: SurfAceFleetFields?) throws
        -> (String, SurfAceFleetFields) {
        guard let kind = args["kind"]?.fleetString else {
            throw SurfAceFleetError("invalid_message", "Show requires a content kind")
        }
        if kind == "url" {
            guard let raw = args["url"]?.fleetString, let url = URL(string: raw),
                  ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil else {
                throw SurfAceFleetError("invalid_message", "Show requires an HTTP or HTTPS URL")
            }
            #if os(tvOS)
            throw SurfAceFleetError("unsupported_content_kind", "This Apple target uses native viewers")
            #else
            return ("html", ["kind": .string("browserURL"), "url": .string(url.absoluteString)])
            #endif
        }
        if kind == "terminal" {
            throw SurfAceFleetError("unsupported_content_kind", "This Apple target does not host a terminal URL session")
        }
        guard let file else { throw SurfAceFleetError("invalid_transfer", "Show did not receive its complete file") }
        var payload = file
        payload["kind"] = payload["kind"] ?? .string(kind)
        return (kind, payload)
    }

    private static func push(_ material: (String, SurfAceFleetFields), request: SurfAceOutboundRequest,
                             surface: SurfAceLocklessSurfaceMaterial, pane: SurfAceLocklessPaneMaterial,
                             state: inout SurfAceLocklessAuthorityState) throws -> SurfAceLocklessPaneMaterial {
        var updated = pane
        var window = surface
        updated.history.back.append(updated.history.visible)
        updated.history.forward.removeAll()
        let id = UUID().uuidString
        updated.history.visible = SurfAceLocklessHistoryEntry(
            annotations: .object(["drawingData": .string(""), "strokesById": .object([:])]),
            content: .object(["payload": .object(material.1), "url": material.1["url"] ?? .null,
                              "title": material.1["title"] ?? .null]),
            contentId: id,
            contentType: material.0,
            historyEntryId: id,
            lastVisibleSequence: updated.history.nextVisibleSequence,
            provenance: SurfAceLocklessEntryProvenance(friendlyChatName: nil, controllerProductName: request.controllerId),
            revision: updated.history.nextRevision
        )
        updated.history.nextRevision += 1
        updated.history.nextVisibleSequence += 1
        window.panes[String(pane.paneId)] = updated
        window.surfaceRevision += 1
        state.liveSurfaces[surface.surfaceId] = window
        return updated
    }

    private static func expectTopology(_ args: SurfAceFleetFields, surface: SurfAceLocklessSurfaceMaterial,
                                       outbound: SurfAceOutboundState) throws {
        guard args["expectedTopologyRevision"]?.fleetInteger == topologyRevision(surface) else {
            throw try staleTopology(surface, outbound: outbound)
        }
    }

    private static func staleTopology(_ surface: SurfAceLocklessSurfaceMaterial,
                                      outbound: SurfAceOutboundState) throws -> SurfAceFleetError {
        SurfAceFleetError("stale_topology", "The pane layout or inventory has changed", details: [
            "topologyRevision": .integer(topologyRevision(surface)), "layout": try layout(surface, outbound: outbound),
        ])
    }

    private static func topologyResult(_ surface: SurfAceLocklessSurfaceMaterial,
                                       outbound: SurfAceOutboundState) -> SurfAceFleetFields {
        let refs = outbound.windows[surface.surfaceId]
        let name = refs.flatMap { outbound.current?.names[$0.ref] }
        let window: SurfAceFleetFields = ["ref": .string(refs?.ref ?? ""), "assignment":
            name.map { .object(["windowId": .string($0.assignment.id), "windowGeneration": .integer($0.assignment.generation)]) } ?? .null]
        return [
            "inventoryRevision": .integer(outbound.inventoryRevision),
            "topologyRevision": .integer(topologyRevision(surface)),
            "window": .object(window),
            "panes": .array(surface.panes.values.sorted { $0.paneId < $1.paneId }.map {
                paneRef($0, surface: surface, outbound: outbound)
            }),
        ]
    }

    private static func paneKey(_ pane: SurfAceLocklessPaneMaterial, surface: SurfAceLocklessSurfaceMaterial,
                                outbound: SurfAceOutboundState) -> SurfAceLocklessJSON {
        guard let ref = outbound.windows[surface.surfaceId]?.panes[pane.paneLineageId],
              let name = outbound.current?.names[ref] else { return .null }
        return .object(["paneId": .string(name.assignment.id), "paneGeneration": .integer(name.assignment.generation)])
    }

    private static func paneRef(_ pane: SurfAceLocklessPaneMaterial, surface: SurfAceLocklessSurfaceMaterial,
                                outbound: SurfAceOutboundState) -> SurfAceLocklessJSON {
        let ref = outbound.windows[surface.surfaceId]?.panes[pane.paneLineageId] ?? ""
        return .object(["ref": .string(ref), "assignment": paneKey(pane, surface: surface, outbound: outbound)])
    }

    private static func layout(_ surface: SurfAceLocklessSurfaceMaterial, outbound: SurfAceOutboundState) throws
        -> SurfAceLocklessJSON {
        let tree = try persistedPaneLayout(fromCanonical: surface.topology).runtimeNode
        func project(_ node: SurfAcePaneLayoutNode) -> SurfAceLocklessJSON {
            switch node {
            case .empty: return .null
            case .leaf(let id, _):
                guard let pane = surface.panes[String(id)] else { return .null }
                return .object(["pane": paneRef(pane, surface: surface, outbound: outbound)])
            case .split(let direction, let children, _):
                return .object([
                    "splitId": .string(splitID(node)), "direction": .string(direction.rawValue),
                    "weights": .array(children.map { .double($0.layoutWeight) }),
                    "children": .array(children.map(project)),
                ])
            }
        }
        return project(tree)
    }

    private static func splitID(_ node: SurfAcePaneLayoutNode) -> String {
        SHA256.hash(data: Data(node.layoutIdentity.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func resize(_ args: SurfAceFleetFields, surface: SurfAceLocklessSurfaceMaterial,
                               pane: SurfAceLocklessPaneMaterial, outbound: inout SurfAceOutboundState,
                               state: inout SurfAceLocklessAuthorityState) throws -> SurfAceFleetFields {
        let tree = try persistedPaneLayout(fromCanonical: surface.topology).runtimeNode
        func path(to node: SurfAcePaneLayoutNode, prefix: [Int]) -> [Int]? {
            guard case .split(_, let children, _) = node, node.paneIDs.contains(Int(pane.paneId)) else { return nil }
            for (i, child) in children.enumerated() {
                if let result = path(to: child, prefix: prefix + [i]) { return result }
            }
            return prefix
        }
        guard let path = path(to: tree, prefix: []), let split = tree.node(at: path),
              case .split(_, let children, _) = split, args["splitId"]?.fleetString == splitID(split),
              let weights = args["weights"]?.fleetArray?.compactMap(\.fleetNumber),
              weights.count == children.count, weights.allSatisfy({ $0.isFinite && $0 > 0 }) else {
            throw try staleTopology(surface, outbound: outbound)
        }
        let affected = split.paneIDs.compactMap { surface.panes[String($0)] }.map {
            paneKey($0, surface: surface, outbound: outbound)
        }
        guard args["children"] == .array(affected) else { throw try staleTopology(surface, outbound: outbound) }
        var updated = surface
        updated.topology = try canonicalTopologyJSON(from: SurfAcePersistedPaneLayoutNode(
            from: tree.updatingSplitWeights(path: path, weights: weights)
        ))
        updated.topologyRevision += 1
        updated.surfaceRevision += 1
        state.liveSurfaces[surface.surfaceId] = updated
        outbound.reconcileWindows(state.liveSurfaces)
        return ["topologyRevision": .integer(topologyRevision(updated)), "layout": try layout(updated, outbound: outbound)]
    }

    private static func close(_ args: SurfAceFleetFields, surface: SurfAceLocklessSurfaceMaterial,
                              pane: SurfAceLocklessPaneMaterial, outbound: inout SurfAceOutboundState,
                              state: inout SurfAceLocklessAuthorityState) throws -> SurfAceFleetFields {
        guard args["expectedInventoryRevision"]?.fleetInteger == outbound.inventoryRevision,
              let scope = args["scope"]?.fleetString, ["pane", "window"].contains(scope) else {
            throw try staleTopology(surface, outbound: outbound)
        }
        let ids = try persistedPaneLayout(fromCanonical: surface.topology).runtimeNode.paneIDs
        let affected = (scope == "window" ? ids.compactMap { surface.panes[String($0)] } : [pane]).map {
            paneKey($0, surface: surface, outbound: outbound)
        }
        guard args["affected"] == .array(affected) else { throw try staleTopology(surface, outbound: outbound) }
        if scope == "window" || surface.panes.count == 1 {
            _ = try SurfAceLocklessTopologyOperations.surfaceWindowFinalClose(
                state: &state, surfaceId: surface.surfaceId, expectedSurfaceSetRevision: state.surfaceSetRevision,
                expectedTopologyRevision: surface.topologyRevision
            )
        } else {
            _ = try SurfAceLocklessTopologyOperations.paneFinalClose(
                state: &state, surfaceId: surface.surfaceId, paneId: pane.paneId,
                expectedTopologyRevision: surface.topologyRevision
            )
        }
        outbound.reconcileWindows(state.liveSurfaces)
        return ["inventoryRevision": .integer(outbound.inventoryRevision),
                "topologyRevision": .integer(topologyRevision(surface) + 1), "closed": .array(affected)]
    }
}
