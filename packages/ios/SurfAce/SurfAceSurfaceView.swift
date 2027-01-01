import Observation
import PDFKit
import PencilKit
import Security
import SwiftUI
import UIKit
import WebKit

private let surfAceSurfaceCoordinateSpaceName = "SurfAce.surface.logical"

private enum SurfAcePaneChromeLayout {
    static let bottomInset: CGFloat = 28
    static let toolbarVisualScale: CGFloat = 2.0 / 3.0
    static let controlHitSize: CGFloat = 44
    static let controlVisualSize: CGFloat = 30
    static let dockInset: CGFloat = 22
}

private enum SurfAceWebContentScale {
    static let base: CGFloat = 0.85
}

func surfAceRootContentIgnoredSafeAreaEdges() -> Edge.Set {
    [.horizontal, .bottom]
}

private enum SurfAceSpatialPaneChromeLayout {
    static let cornerInset: CGFloat = 0
    static let cornerRadius: CGFloat = 45
    static let endpointTrimDegrees: Double = 14
    static let outwardOffset: CGFloat = 32
    static let minimumVisibleMarkerSpan: CGFloat = 16
    static let lineWidth: CGFloat = 3
    static let opacity: Double = 0.18
    static let fillOpacity: Double = 0.01
}

func surfAceSpatialEmptyPaneCornerInset() -> CGFloat {
    SurfAceSpatialPaneChromeLayout.cornerInset
}

private enum SurfAceSpatialWindowContentLayout {
    static let cornerRadius: CGFloat = 28
    static let edgeTolerance: CGFloat = 0.5
}

private enum SurfAceSplitHandleLayout {
    static let visibleSize: CGFloat = 44
    static let iconSize: CGFloat = 17
}

func surfAceEscapeHTML(_ string: String) -> String {
    string
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "'", with: "&#39;")
}

func surfAceMarkdownToHTML(_ markdown: String) -> String {
    let lines = markdown.replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
        .components(separatedBy: "\n")
    var blocks: [String] = []
    var index = 0

    while index < lines.count {
        let line = lines[index]
        if line.trimmingCharacters(in: .whitespaces).isEmpty {
            index += 1
            continue
        }

        if surfAceMarkdownIsFence(line) {
            var codeLines: [String] = []
            index += 1
            while index < lines.count, !surfAceMarkdownIsFence(lines[index]) {
                codeLines.append(lines[index])
                index += 1
            }
            if index < lines.count {
                index += 1
            }
            blocks.append("<pre><code>\(surfAceEscapeHTML(codeLines.joined(separator: "\n")))</code></pre>")
            continue
        }

        let heading = surfAceMarkdownHeading(line)
        if heading.level > 0 {
            blocks.append("<h\(heading.level)>\(surfAceMarkdownInlineHTML(heading.text))</h\(heading.level)>")
            index += 1
            continue
        }

        if index + 1 < lines.count, line.contains("|"), surfAceMarkdownIsTableDivider(lines[index + 1]) {
            let headers = surfAceMarkdownTableCells(line)
            index += 2
            var rows: [[String]] = []
            while index < lines.count,
                  lines[index].contains("|"),
                  !lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
                rows.append(surfAceMarkdownTableCells(lines[index]))
                index += 1
            }
            let headerHTML = headers.map { "<th>\(surfAceMarkdownInlineHTML($0))</th>" }.joined()
            let rowsHTML = rows.map { row in
                "<tr>\(row.map { "<td>\(surfAceMarkdownInlineHTML($0))</td>" }.joined())</tr>"
            }.joined()
            blocks.append("<table><thead><tr>\(headerHTML)</tr></thead><tbody>\(rowsHTML)</tbody></table>")
            continue
        }

        if surfAceMarkdownIsUnorderedListItem(line) || surfAceMarkdownIsOrderedListItem(line) {
            let ordered = surfAceMarkdownIsOrderedListItem(line)
            let tag = ordered ? "ol" : "ul"
            var items: [String] = []
            while index < lines.count,
                  ordered ? surfAceMarkdownIsOrderedListItem(lines[index]) : surfAceMarkdownIsUnorderedListItem(lines[index]) {
                items.append("<li>\(surfAceMarkdownInlineHTML(surfAceMarkdownListItemText(lines[index])))</li>")
                index += 1
            }
            blocks.append("<\(tag)>\(items.joined())</\(tag)>")
            continue
        }

        if line.trimmingCharacters(in: .whitespaces).hasPrefix(">") {
            var quoted: [String] = []
            while index < lines.count, lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                quoted.append(surfAceMarkdownStripBlockquote(lines[index]))
                index += 1
            }
            blocks.append("<blockquote>\(surfAceMarkdownToHTML(quoted.joined(separator: "\n")))</blockquote>")
            continue
        }

        var paragraph: [String] = []
        while index < lines.count, !surfAceMarkdownStartsBlock(lines: lines, index: index) {
            paragraph.append(lines[index].trimmingCharacters(in: .whitespaces))
            index += 1
        }
        blocks.append("<p>\(surfAceMarkdownInlineHTML(paragraph.joined(separator: " ")))</p>")
    }

    return blocks.joined()
}

private func surfAceMarkdownInlineHTML(_ markdown: String) -> String {
    var html = ""
    var index = markdown.startIndex

    while index < markdown.endIndex {
        let rest = markdown[index...]
        if rest.hasPrefix("`"),
           let end = markdown[index...].dropFirst().firstIndex(of: "`") {
            html += "<code>\(surfAceEscapeHTML(String(markdown[markdown.index(after: index)..<end])))</code>"
            index = markdown.index(after: end)
            continue
        }

        if rest.hasPrefix("**"),
           let end = markdown[markdown.index(index, offsetBy: 2)...].range(of: "**")?.lowerBound {
            html += "<strong>\(surfAceMarkdownInlineHTML(String(markdown[markdown.index(index, offsetBy: 2)..<end])))</strong>"
            index = markdown.index(end, offsetBy: 2)
            continue
        }

        if rest.hasPrefix("*"),
           let end = markdown[index...].dropFirst().firstIndex(of: "*") {
            html += "<em>\(surfAceMarkdownInlineHTML(String(markdown[markdown.index(after: index)..<end])))</em>"
            index = markdown.index(after: end)
            continue
        }

        if rest.hasPrefix("["),
           let labelEnd = markdown[index...].firstIndex(of: "]"),
           markdown.index(after: labelEnd) < markdown.endIndex,
           markdown[markdown.index(after: labelEnd)] == "(",
           let hrefEnd = markdown[markdown.index(labelEnd, offsetBy: 2)...].firstIndex(of: ")") {
            let label = surfAceMarkdownInlineHTML(String(markdown[markdown.index(after: index)..<labelEnd]))
            let hrefStart = markdown.index(labelEnd, offsetBy: 2)
            let href = surfAceEscapeHTML(String(markdown[hrefStart..<hrefEnd]).trimmingCharacters(in: .whitespaces))
            html += "<a data-href=\"\(href)\" title=\"\(href)\">\(label)</a>"
            index = markdown.index(after: hrefEnd)
            continue
        }

        html += surfAceEscapeHTML(String(markdown[index]))
        index = markdown.index(after: index)
    }

    return html
}

private func surfAceMarkdownIsFence(_ line: String) -> Bool {
    line.trimmingCharacters(in: .whitespaces).hasPrefix("```")
}

private func surfAceMarkdownHeading(_ line: String) -> (level: Int, text: String) {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    var level = 0
    for character in trimmed {
        if character == "#", level < 6 {
            level += 1
        } else {
            break
        }
    }
    guard level > 0,
          trimmed.count > level,
          trimmed[trimmed.index(trimmed.startIndex, offsetBy: level)] == " " else {
        return (0, line)
    }
    return (level, String(trimmed.dropFirst(level + 1)))
}

private func surfAceMarkdownIsUnorderedListItem(_ line: String) -> Bool {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    return ["- ", "* ", "+ "].contains { trimmed.hasPrefix($0) }
}

private func surfAceMarkdownIsOrderedListItem(_ line: String) -> Bool {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard let dot = trimmed.firstIndex(of: ".") else { return false }
    return trimmed[..<dot].allSatisfy(\.isNumber) && trimmed[trimmed.index(after: dot)...].hasPrefix(" ")
}

private func surfAceMarkdownListItemText(_ line: String) -> String {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    if surfAceMarkdownIsUnorderedListItem(trimmed) {
        return String(trimmed.dropFirst(2))
    }
    guard let dot = trimmed.firstIndex(of: ".") else { return trimmed }
    return String(trimmed[trimmed.index(dot, offsetBy: 2)...])
}

private func surfAceMarkdownStripBlockquote(_ line: String) -> String {
    var trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.hasPrefix(">") {
        trimmed.removeFirst()
    }
    if trimmed.hasPrefix(" ") {
        trimmed.removeFirst()
    }
    return trimmed
}

private func surfAceMarkdownIsTableDivider(_ line: String) -> Bool {
    let cells = surfAceMarkdownTableCells(line)
    return cells.count > 1 && cells.allSatisfy { cell in
        let trimmed = cell.trimmingCharacters(in: .whitespaces)
        let stripped = trimmed.replacingOccurrences(of: ":", with: "")
        return stripped.count >= 3 && stripped.allSatisfy { $0 == "-" }
    }
}

private func surfAceMarkdownTableCells(_ line: String) -> [String] {
    var trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.hasPrefix("|") {
        trimmed.removeFirst()
    }
    if trimmed.hasSuffix("|") {
        trimmed.removeLast()
    }
    return trimmed.split(separator: "|", omittingEmptySubsequences: false)
        .map { $0.trimmingCharacters(in: .whitespaces) }
}

private func surfAceMarkdownStartsBlock(lines: [String], index: Int) -> Bool {
    let line = lines[index]
    return line.trimmingCharacters(in: .whitespaces).isEmpty ||
        surfAceMarkdownIsFence(line) ||
        surfAceMarkdownHeading(line).level > 0 ||
        surfAceMarkdownIsUnorderedListItem(line) ||
        surfAceMarkdownIsOrderedListItem(line) ||
        line.trimmingCharacters(in: .whitespaces).hasPrefix(">") ||
        (index + 1 < lines.count && line.contains("|") && surfAceMarkdownIsTableDivider(lines[index + 1]))
}

private enum SurfAceChromeFont {
    static let regularName = "Rajdhani-Regular"
    static let boldName = "Rajdhani-Bold"
}

private enum SurfAceRajdhaniMetrics {
    static let paneNumberTrackingRatio: CGFloat = -0.04
    static let windowTextRatio: CGFloat = 0.28
    static let windowBoxHeightRatio: CGFloat = 0.4
    static let windowBoxPaddingRatio: CGFloat = 0.025
    static let windowTrackingRatio: CGFloat = -0.02
    static let identitySpacingRatio: CGFloat = 0.04
}

private enum SurfAceSpatialIdentityLayout {
    static let depthOffset: CGFloat = 56
    static let edgeInset = SurfAcePaneChromeLayout.bottomInset
    static let bundleIdentifier = "co.clicketyclacks.SurfAce.spatial"
}

private enum SurfAceSpatialChromeDepthLayout {
    static let depthOffset: CGFloat = 0
}

func surfAceSpatialIdentityDepthOffsetValue() -> CGFloat {
    SurfAceSpatialIdentityLayout.depthOffset
}

func surfAceSpatialChromeDepthOffsetValue() -> CGFloat {
    SurfAceSpatialChromeDepthLayout.depthOffset
}

func surfAcePaneIdentityChromeInset(bundleIdentifier: String? = Bundle.main.bundleIdentifier) -> CGFloat {
    if bundleIdentifier == SurfAceSpatialIdentityLayout.bundleIdentifier {
        return SurfAceSpatialIdentityLayout.edgeInset
    }
    return SurfAcePaneChromeLayout.bottomInset
}

private enum SurfAceIdentityBaseline: AlignmentID {
    static func defaultValue(in context: ViewDimensions) -> CGFloat {
        context[.bottom]
    }
}

private extension VerticalAlignment {
    static let surfAceIdentityBaseline = VerticalAlignment(SurfAceIdentityBaseline.self)
}

struct SurfAceRootView: View {
    @Bindable var runtime: SurfAceRuntime
    @Environment(\.displayScale) private var displayScale
    @State private var sceneKey: String?

    var body: some View {
        ZStack {
            if let surface {
                SurfAceWindowView(runtime: runtime, surface: surface)
                    .onAppear {
                        runtime.updateViewport(surfaceId: surface.surfaceId, size: surface.viewportSize, scale: displayScale)
                    }
            } else {
                Color.black
                    .overlay {
                        ProgressView()
                            .tint(.white)
                    }
            }
        }
        .ignoresSafeArea(.container, edges: surfAceRootContentIgnoredSafeAreaEdges())
        .background {
            if runtime.isSceneAuthorityReady {
                SurfAceSceneProbeRepresentable(
                    onConnect: { key, scene in
                        Task { @MainActor in
                            sceneKey = key
                            _ = await runtime.registerSurfaceForScene(sceneKey: key, scene: scene)
                        }
                    }
                )
            }
        }
    }

    private var surface: SurfAceSurfaceModel? {
        guard let sceneKey else { return nil }
        return runtime.surfaces.first { $0.sceneKey == sceneKey }
    }
}

@MainActor
@Observable
final class SurfAcePanePopoutPresentation {
    var paneId: Int?

    func reconcile(paneIds: [Int], topologyChanged: Bool) {
        if topologyChanged || (paneId.map { !paneIds.contains($0) } ?? false) {
            paneId = nil
        }
    }
}

struct SurfAceWindowView: View {
    let runtime: SurfAceRuntime
    @Bindable var surface: SurfAceSurfaceModel
    @Environment(\.displayScale) private var displayScale
    @State private var presentation: SurfAcePanePopoutPresentation

    init(runtime: SurfAceRuntime, surface: SurfAceSurfaceModel,
         presentation: SurfAcePanePopoutPresentation = SurfAcePanePopoutPresentation()) {
        self.runtime = runtime
        self.surface = surface
        _presentation = State(initialValue: presentation)
    }

    var body: some View {
        GeometryReader { proxy in
            let surfaceBounds = CGRect(origin: .zero, size: proxy.size)
            ZStack {
                SurfAcePaneTreeView(runtime: runtime, surface: surface, node: surface.paneLayout,
                                    surfaceBounds: surfaceBounds, tileBounds: surfaceBounds,
                                    poppedPaneId: presentation.paneId,
                                    onTogglePopout: { paneId in
                                        runtime.activateKeyboardPane(surfaceId: surface.surfaceId, paneId: paneId)
                                        presentation.paneId = presentation.paneId == paneId ? nil : paneId
                                    })
                    .background(surfAceSurfaceBackdropColor())
                    .coordinateSpace(name: surfAceSurfaceCoordinateSpaceName)
                    .onAppear {
                        runtime.updateViewport(surfaceId: surface.surfaceId, size: proxy.size, scale: displayScale)
                    }
                    .onChange(of: proxy.size) { _, newSize in
                        runtime.updateViewport(surfaceId: surface.surfaceId, size: newSize, scale: displayScale)
                    }

                if surface.centralConnectionError != nil || surface.registryLabelStatus != nil {
                    VStack(spacing: 6) {
                        if let message = surface.centralConnectionError {
                            SurfAceCentralConnectionBanner(message: message, state: surface.connectionBarState)
                        }
                        if let message = surface.registryLabelStatus {
                            SurfAceCentralConnectionBanner(message: message, state: .connecting)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .allowsHitTesting(false)
                }

                if runtime.resizeSaveFailures.contains(surface.surfaceId) {
                    Text("Pane resize not saved")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
                        .accessibilityIdentifier("surf-ace-resize-unsaved-status")
                        .frame(maxWidth: 180, alignment: .leading)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(.leading, 16)
                        .padding(.top, 80)
                        .allowsHitTesting(false)
                }
            }
        }
        .focusedSceneValue(\.surfAceCommandTargetSurfaceId, surface.surfaceId)
        .onChange(of: surface.topologyEpoch) { _, _ in
            presentation.reconcile(paneIds: surface.paneLayout.paneIDs, topologyChanged: true)
        }
        .onChange(of: surface.paneLayout.paneIDs) { _, paneIds in
            presentation.reconcile(paneIds: paneIds, topologyChanged: false)
        }
    }
}

// Presentation geometry never writes a split or stores old restore bounds.
func surfAcePanePopoutBounds(in bounds: CGRect) -> CGRect {
    let inset = min(20, max(8, min(bounds.width, bounds.height) * 0.04))
    return bounds.insetBy(dx: min(inset, bounds.width / 4), dy: min(inset, bounds.height / 4))
}

func surfAceSplitTotalWeight(_ weights: [Double]) -> Double {
    let total = weights.reduce(0, +)
    return total.isFinite && total > 0 ? total : 1
}

func surfAceSplitChildBounds(parent: CGRect, direction: SurfAceLayoutDirection,
                             weights: [Double], index: Int) -> CGRect {
    let total = surfAceSplitTotalWeight(weights)
    let prefix = weights.prefix(index).reduce(0, +) / total
    let fraction = weights[index] / total
    if direction == .vertical {
        return CGRect(x: parent.minX + parent.width * prefix, y: parent.minY,
                      width: parent.width * fraction, height: parent.height)
    }
    return CGRect(x: parent.minX, y: parent.minY + parent.height * prefix,
                  width: parent.width, height: parent.height * fraction)
}

private struct SurfAceNotesPanel: View {
    @Bindable var runtime: SurfAceRuntime
    let surfaceId: String
    let paneId: Int
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var draftId: String?
    @State private var savedRevisionId: String?
    @State private var savedViewId: String?
    @State private var failure: String?
    @State private var busy = false
    @State private var erasing = false

    var body: some View {
        NavigationStack {
            Group {
                if let id = draftId, let draft = runtime.composerDraft(id) {
                    editor(draft)
                } else if let id = savedRevisionId, let note = runtime.recentNotes.first(where: { $0.revisionId == id }) {
                    saved(note)
                } else { library }
            }
            .navigationTitle(draftId != nil ? "Note" : "Recent notes")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if let message = failure ?? draftId.flatMap({ runtime.composerFailures[$0] }) ?? runtime.composerFailures["library"] {
                    VStack {
                        Text(message).font(.caption).accessibilityIdentifier("notes-error")
                        Button("Retry sync") { run { await runtime.refreshNotesLibrary() } }
                    }.padding().frame(maxWidth: .infinity).background(.regularMaterial)
                }
            }
        }
        .task {
            if let note = runtime.savedNoteOnPane(surfaceId: surfaceId, paneId: paneId) {
                savedRevisionId = note.revisionId; savedViewId = note.viewId
            }
            await runtime.refreshNotesLibrary()
            if savedRevisionId == nil, let note = runtime.savedNoteOnPane(surfaceId: surfaceId, paneId: paneId) {
                savedRevisionId = note.revisionId; savedViewId = note.viewId
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active, let id = draftId { run { try await runtime.parkComposer(id) } }
        }
        .onDisappear {
            if let id = draftId { Task { try? await runtime.parkComposer(id) } }
        }
    }

    private var library: some View {
        List {
            Section {
                Button("New note on this view") { newNote(blank: false) }.accessibilityIdentifier("notes-new")
                Button("Blank sheet") { newNote(blank: true) }.accessibilityIdentifier("notes-blank")
                Button("Refresh notes") { run { await runtime.refreshNotesLibrary() } }
            }
            Section("Private drafts on this device") {
                ForEach(runtime.parkedNotes) { draft in
                    Button {
                        draftId = draft.id; savedRevisionId = nil
                    } label: {
                        VStack(alignment: .leading) { Text(draft.title); Text("Resume private draft").font(.caption) }
                    }.accessibilityIdentifier("notes-resume-" + draft.id)
                }
            }
            Section("Saved views and replies") {
                ForEach(runtime.recentNotes, id: \.revisionId) { note in
                    Button { savedRevisionId = note.revisionId; savedViewId = note.viewId } label: {
                        VStack(alignment: .leading) {
                            Text(note.revision["text"]?.fleetString?.isEmpty == false ? String((note.revision["text"]?.fleetString ?? "").prefix(80)) : "Saved view")
                            Text(note.status).font(.caption)
                        }
                    }.accessibilityIdentifier("notes-saved-" + note.revisionId)
                }
            }
        }
        .disabled(busy)
    }

    private func editor(_ draft: SurfAceComposerDraft) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("Private draft · changes stay on this device until Done or Send").font(.caption)
                if runtime.composerHasNewPaneView(draft, surfaceId: surfaceId, paneId: paneId) {
                    Text("The pane has a new view. This note still holds its original capture.")
                    Button("Park and open current view") {
                        run {
                            try await runtime.parkComposer(draft.id)
                            draftId = try await runtime.beginNoteComposer(surfaceId: surfaceId, paneId: paneId, blank: false)
                        }
                    }
                }
                TextEditor(text: Binding(get: { runtime.composerDraft(draft.id)?.contents.text ?? "" },
                    set: { runtime.changeComposer(draft.id, text: $0) }))
                    .frame(minHeight: 100).border(.secondary.opacity(0.3))
                    .accessibilityLabel("Note text").accessibilityIdentifier("notes-text")
                HStack {
                    Button("Undo") { runtime.changeComposer(draft.id, undo: true) }.disabled(draft.undo.isEmpty)
                    Button(erasing ? "Draw" : "Erase stroke") { erasing.toggle() }
                    Button("Erase ink") { runtime.changeComposer(draft.id, erase: true) }
                }
                SurfAceComposerCanvas(draft: draft, erasing: erasing) { strokes, checkpoint in
                    runtime.changeComposer(draft.id, strokes: strokes, checkpoint: checkpoint)
                }
                .accessibilityIdentifier("notes-canvas")
                HStack {
                    Button("Cancel") { run { try await runtime.cancelComposer(draft.id); draftId = nil } }
                    Button("Park") { run { try await runtime.parkComposer(draft.id); draftId = nil } }
                    Spacer()
                    Button("Done") { save(draft, send: false) }.accessibilityIdentifier("notes-done")
                    Button("Send") { save(draft, send: true) }.accessibilityIdentifier("notes-send")
                }
            }.padding()
        }.disabled(busy)
    }

    private func saved(_ note: SurfAceLocalNote) -> some View {
        let views = note.revision["views"]?.fleetArray?.compactMap(\.fleetObject) ?? []
        let selected = views.first(where: { $0["viewId"]?.fleetString == savedViewId }) ?? views.first
        let selectedId = selected?["viewId"]?.fleetString
        let requests = note.history?["requests"]?.fleetArray?.compactMap(\.fleetObject).filter {
            $0["revisionId"]?.fleetString == note.revisionId && $0["viewId"]?.fleetString == selectedId
        } ?? []
        let ids = Set(requests.compactMap { $0["requestId"]?.fleetString })
        let replies = note.history?["replies"]?.fleetArray?.compactMap(\.fleetObject).filter {
            guard let requestId = $0["requestId"]?.fleetString else { return false }
            return ids.contains(requestId)
        }.compactMap { $0["text"]?.fleetString } ?? []
        return ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Button("Recent notes") { savedRevisionId = nil }
                Text(runtime.savedNoteStatus(note, viewId: selectedId)).accessibilityIdentifier("notes-status")
                if views.count > 1 {
                    Picker("Saved view", selection: Binding(get: { selectedId ?? "" }, set: { savedViewId = $0 })) {
                        ForEach(Array(views.enumerated()), id: \.offset) { index, view in
                            Text("View \(index + 1)").tag(view["viewId"]?.fleetString ?? "")
                        }
                    }.accessibilityIdentifier("notes-view-picker")
                }
                if let text = note.revision["text"]?.fleetString, !text.isEmpty { Text(text).textSelection(.enabled) }
                if let image = savedImage(note, view: selected) {
                    Image(uiImage: image).resizable().scaledToFit().accessibilityLabel("Original saved view")
                } else {
                    Text("Saved image unavailable on this device. The original is retained; reconnect and Retry sync.")
                }
                if let view = selected,
                   let context = view["context"]?.fleetObject,
                   let url = context["url"]?.fleetString { Text(url).font(.caption).textSelection(.enabled) }
                HStack {
                    Button("Edit saved view") {
                        run { draftId = try await runtime.editSavedNote(note, viewId: selectedId); savedRevisionId = nil }
                    }
                    Button("Send") { run { try await runtime.sendSavedNote(note, viewId: selectedId) } }
                    Button("Retry sync") { run { await runtime.refreshNotesLibrary() } }
                }
                Text("Replies to this saved view").font(.headline)
                ForEach(Array(replies.enumerated()), id: \.offset) { _, text in Text(text).textSelection(.enabled) }
            }.padding()
        }.disabled(busy)
    }

    private func savedImage(_ note: SurfAceLocalNote, view: SurfAceFleetFields?) -> UIImage? {
        let descriptor = view?["markedPreview"]?.fleetObject ?? view?["cleanImage"]?.fleetObject ??
            note.revision["legacy"]?.fleetObject?["cleanImage"]?.fleetObject
        guard let hash = descriptor?["sha256"]?.fleetString, let bytes = note.assets[hash] else { return nil }
        return UIImage(data: bytes)
    }

    private func newNote(blank: Bool) {
        run {
            draftId = try await runtime.beginNoteComposer(surfaceId: surfaceId, paneId: paneId, blank: blank)
            savedRevisionId = nil
        }
    }

    private func save(_ draft: SurfAceComposerDraft, send: Bool) {
        run {
            savedRevisionId = try await runtime.saveComposer(draft.id, send: send)
            savedViewId = draft.viewId; draftId = nil
        }
    }

    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        busy = true; failure = nil
        Task { @MainActor in
            defer { busy = false }
            do { try await action() } catch { failure = error.localizedDescription }
        }
    }
}

private struct SurfAceComposerCanvas: View {
    let draft: SurfAceComposerDraft
    let erasing: Bool
    let changed: ([SurfAceAnnotationFrameStroke], Bool) -> Void
    @State private var strokeId: String?
    @State private var samples: [SurfAceAnnotationFrameStroke.Point] = []
    @State private var startedAt: Int64 = 0
    @State private var erased = false

    private var width: Double { draft.capture.viewport["width"]?.fleetNumber ?? 1 }
    private var height: Double { draft.capture.viewport["height"]?.fleetNumber ?? 1 }

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                if let image = UIImage(data: draft.capture.image) { Image(uiImage: image).resizable() }
                Canvas { context, size in
                    var context = context
                    context.scaleBy(x: size.width / width, y: size.height / height)
                    for stroke in draft.contents.strokes {
                        guard let first = stroke.points.first else { continue }
                        let thickness = max(2, (first.pressure.flatMap { $0 == 0 ? nil : $0 } ?? 0.5) * 6)
                        var path = Path(); path.move(to: CGPoint(x: first.x, y: first.y))
                        if stroke.points.count == 1 {
                            path.addEllipse(in: CGRect(x: first.x - thickness/2, y: first.y - thickness/2, width: thickness, height: thickness))
                            context.fill(path, with: .color(Color(red: 242/255, green: 101/255, blue: 76/255)))
                        } else {
                            for point in stroke.points.dropFirst() { path.addLine(to: CGPoint(x: point.x, y: point.y)) }
                            context.stroke(path, with: .color(Color(red: 242/255, green: 101/255, blue: 76/255)),
                                style: StrokeStyle(lineWidth: thickness, lineCap: .round, lineJoin: .round))
                        }
                    }
                }
            }
            .contentShape(Rectangle())
            .highPriorityGesture(DragGesture(minimumDistance: 0).onChanged { gesture in
                let point = SurfAceAnnotationFrameStroke.Point(
                    x: min(width, max(0, gesture.location.x / proxy.size.width * width)),
                    y: min(height, max(0, gesture.location.y / proxy.size.height * height)), pressure: 0.5)
                if erasing {
                    let remaining = draft.contents.strokes.filter { !hits($0, point) }
                    if remaining != draft.contents.strokes { changed(remaining, !erased); erased = true }
                } else {
                    if strokeId == nil { strokeId = UUID().uuidString.lowercased(); startedAt = now }
                    samples.append(point)
                    let xs = samples.map(\.x), ys = samples.map(\.y)
                    let minX = xs.min() ?? point.x, minY = ys.min() ?? point.y
                    let stroke = SurfAceAnnotationFrameStroke(strokeId: strokeId!, points: samples,
                        bbox: .init(x: minX, y: minY, width: (xs.max() ?? minX) - minX, height: (ys.max() ?? minY) - minY),
                        startedAt: startedAt, endedAt: now)
                    changed(draft.contents.strokes.filter { $0.strokeId != stroke.strokeId } + [stroke], samples.count == 1)
                }
            }.onEnded { _ in strokeId = nil; samples = []; erased = false })
        }
        .aspectRatio(width / height, contentMode: .fit)
    }

    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private func hits(_ stroke: SurfAceAnnotationFrameStroke, _ point: SurfAceAnnotationFrameStroke.Point) -> Bool {
        guard let first = stroke.points.first else { return false }
        var previous = first
        for next in stroke.points {
            let dx = next.x - previous.x, dy = next.y - previous.y
            let length = dx*dx + dy*dy
            let t = length == 0 ? 0 : min(1, max(0, ((point.x-previous.x)*dx + (point.y-previous.y)*dy) / length))
            if hypot(point.x - previous.x - t*dx, point.y - previous.y - t*dy) <= 8 { return true }
            previous = next
        }
        return false
    }
}

struct SurfAceRegistrySettingsView: View {
    let runtime: SurfAceRuntime
    @State private var text = ""
    @State private var fleetDestination: (url: URL, fleetId: String)?
    @State private var confirmFleetChange = false
    @State private var checkingFleet = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("ws://host:port/", text: $text)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("surf-ace-registry-url-field")
                        .onSubmit { runtime.saveRegistryURL(text) }
                    if let error = runtime.registryURLValidationError {
                        Text(error)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("surf-ace-registry-url-error")
                    }
                } header: {
                    Text("Fleet service URL")
                } footer: {
                    Text("When no URL is saved, Surf Ace looks for your fleet using Bonjour.")
                }
                Section {
                    Button("Save") { runtime.saveRegistryURL(text) }
                    if runtime.outboundFleetId != nil {
                        Button("Switch fleet…") { checkFleetURL() }
                            .disabled(checkingFleet)
                    }
                    Button("Clear saved URL", role: .destructive) {
                        runtime.clearRegistryURL()
                        text = ""
                    }
                    .disabled(runtime.registrySavedURL == nil)
                }
                Section("Connection") {
                    if let fleet = runtime.outboundFleetId {
                        LabeledContent("Fleet", value: fleet)
                    }
                    if let error = runtime.outboundConnectionDescription { Text(error) }
                }
            }
            .navigationTitle("Fleet")
            .confirmationDialog("Switch Surf Ace fleet?", isPresented: $confirmFleetChange,
                                titleVisibility: .visible, presenting: fleetDestination) { destination in
                Button("Switch fleet") {
                    runtime.chooseOutboundFleet(url: destination.url, expectedFleet: destination.fleetId)
                }
            } message: { destination in
                Text("Join fleet " + destination.fleetId + " at " + destination.url.absoluteString + ".")
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .onAppear { text = runtime.registrySavedURL ?? "" }
    }

    private func checkFleetURL() {
        let entered = text
        checkingFleet = true
        Task { @MainActor in
            defer { checkingFleet = false }
            guard let destination = await runtime.checkOutboundFleetURL(entered) else { return }
            if runtime.outboundFleetId != nil, runtime.outboundFleetId != destination.fleetId {
                fleetDestination = destination
                confirmFleetChange = true
            } else {
                runtime.saveRegistryURL(destination.url.absoluteString)
            }
        }
    }

}

private struct SurfAceCentralConnectionBanner: View {
    let message: String
    let state: SurfAceConnectionBarState

    private var title: LocalizedStringResource {
        switch state {
        case .connecting: "Registry reconnecting"
        case .connected: "Registry connection recovered"
        case .disconnected: "Registry disconnected"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.callout.weight(.semibold))
            ScrollView(.vertical) {
                Text(message)
                    .font(.caption)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 120)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: 560, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.orange.opacity(0.72), lineWidth: 1)
        }
        .accessibilityElement(children: .combine)
    }
}

// The preview is deliberately view-local. Only a successful gesture end may
// request a durable topology transaction from SurfAceRuntime.
struct SurfAceSplitPreviewState {
    private(set) var weights: [Double]?
    private(set) var token: UUID?
    private(set) var topologyEpoch: Int?
    private(set) var pendingCommits: Set<UUID> = []

    mutating func update(weights: [Double], token: UUID, topologyEpoch: Int) {
        if self.token != token { self.topologyEpoch = topologyEpoch }
        self.weights = weights
        self.token = token
    }

    func visibleWeights(count: Int, topologyEpoch: Int) -> [Double]? {
        guard self.topologyEpoch == topologyEpoch, weights?.count == count else { return nil }
        return weights
    }

    func completedWeights(token: UUID, topologyEpoch: Int) -> (weights: [Double], revision: Int64)? {
        guard self.token == token, self.topologyEpoch == topologyEpoch,
              let weights else { return nil }
        return (weights, Int64(topologyEpoch))
    }

    mutating func queueCommit(token: UUID) {
        pendingCommits.insert(token)
    }

    func mayCommit(token: UUID) -> Bool {
        pendingCommits.contains(token)
    }

    mutating func finishCommit(token: UUID) {
        pendingCommits.remove(token)
        cancel(token: token)
    }

    mutating func cancel(token: UUID) {
        pendingCommits.remove(token)
        guard self.token == token else { return }
        weights = nil
        self.token = nil
        topologyEpoch = nil
    }

    mutating func cancelAll() {
        pendingCommits.removeAll()
        weights = nil
        token = nil
        topologyEpoch = nil
    }
}

private struct SurfAcePaneTreeChild: Identifiable {
    let index: Int
    let node: SurfAcePaneLayoutNode

    // A pane's view state must follow its subtree when a preceding sibling is
    // closed. An array offset would hand the removed pane's state to the next.
    var id: String { node.layoutIdentity }
}

private struct SurfAcePaneTreeView: View {
    @Environment(\.scenePhase) private var scenePhase
    let runtime: SurfAceRuntime
    @Bindable var surface: SurfAceSurfaceModel
    let node: SurfAcePaneLayoutNode
    let surfaceBounds: CGRect
    var tileBounds: CGRect? = nil
    var poppedPaneId: Int?
    var onTogglePopout: (Int) -> Void = { _ in }
    var path: [Int] = []
    @State private var splitPreview = SurfAceSplitPreviewState()

    var body: some View {
        switch node {
        case .empty:
            surfAceSurfaceBackdropColor()
        case .leaf(let paneId, _):
            if let pane = surface.panesById[paneId] {
                GeometryReader { proxy in
                    let tile = tileBounds ?? surfaceBounds
                    let expanded = poppedPaneId == paneId
                    let displayed = expanded ? surfAcePanePopoutBounds(in: surfaceBounds) : tile
                    SurfAcePaneView(runtime: runtime, surface: surface, pane: pane,
                                    surfaceBounds: surfaceBounds, isPoppedOut: expanded,
                                    onTogglePopout: { onTogglePopout(paneId) })
                        .frame(width: expanded ? displayed.width : proxy.size.width,
                               height: expanded ? displayed.height : proxy.size.height)
                        .offset(x: expanded ? displayed.minX - tile.minX : 0,
                                y: expanded ? displayed.minY - tile.minY : 0)
                        .allowsHitTesting(poppedPaneId == nil || expanded)
                        .accessibilityHidden(poppedPaneId != nil && !expanded)
                        .onChange(of: poppedPaneId, initial: true) { _, popout in
                            runtime.setPanePresentationCoverage(surfaceId: surface.surfaceId, paneId: paneId,
                                                                covered: popout != nil && popout != paneId)
                        }
                }
            } else {
                Color.clear
            }
        case .split(let direction, let children, _):
            GeometryReader { proxy in
                let weights = splitPreview.visibleWeights(count: children.count, topologyEpoch: surface.topologyEpoch)
                    ?? children.map(\.layoutWeight)
                let totalWeight = surfAceSplitTotalWeight(weights)
                if direction == .vertical {
                    ZStack(alignment: .topLeading) {
                        HStack(spacing: 0) {
                            ForEach(children.enumerated().map { SurfAcePaneTreeChild(index: $0.offset, node: $0.element) }) { child in
                                SurfAcePaneTreeView(runtime: runtime, surface: surface, node: child.node,
                                    surfaceBounds: surfaceBounds,
                                    tileBounds: surfAceSplitChildBounds(parent: tileBounds ?? surfaceBounds,
                                        direction: direction, weights: weights, index: child.index),
                                    poppedPaneId: poppedPaneId, onTogglePopout: onTogglePopout, path: path + [child.index])
                                    .frame(width: max(1, proxy.size.width * weights[child.index] / totalWeight), height: proxy.size.height)
                                    .zIndex(child.node.paneIDs.contains(poppedPaneId ?? -1) ? 1 : 0)
                            }
                        }
                        ForEach(Array(children.indices.dropLast()), id: \.self) { index in
                            let offset = proxy.size.width * weights.prefix(index + 1).reduce(0, +) / totalWeight
                            SurfAceSplitResizeHandle(
                                direction: direction,
                                weights: weights,
                                childIndex: index,
                                extent: proxy.size.width
                            ) { weights, token in
                                guard scenePhase == .active else { return }
                                splitPreview.update(weights: weights, token: token, topologyEpoch: surface.topologyEpoch)
                            } onCommit: { _, token in
                                guard scenePhase == .active,
                                      let completed = splitPreview.completedWeights(
                                    token: token, topologyEpoch: surface.topologyEpoch
                                ) else {
                                    splitPreview.cancel(token: token)
                                    return
                                }
                                splitPreview.queueCommit(token: token)
                                runtime.resizeSplit(
                                    surfaceId: surface.surfaceId, path: path, weights: completed.weights,
                                    expectedTopologyRevision: completed.revision,
                                    shouldCommit: {
                                        scenePhase == .active && splitPreview.mayCommit(token: token)
                                    }
                                ) {
                                    splitPreview.finishCommit(token: token)
                                }
                            } onCancel: { token in
                                splitPreview.cancel(token: token)
                            }
                            .position(x: offset, y: proxy.size.height / 2)
                            .allowsHitTesting(poppedPaneId == nil)
                            .opacity(poppedPaneId == nil ? 1 : 0)
                        }
                    }
                } else {
                    ZStack(alignment: .topLeading) {
                        VStack(spacing: 0) {
                            ForEach(children.enumerated().map { SurfAcePaneTreeChild(index: $0.offset, node: $0.element) }) { child in
                                SurfAcePaneTreeView(runtime: runtime, surface: surface, node: child.node,
                                    surfaceBounds: surfaceBounds,
                                    tileBounds: surfAceSplitChildBounds(parent: tileBounds ?? surfaceBounds,
                                        direction: direction, weights: weights, index: child.index),
                                    poppedPaneId: poppedPaneId, onTogglePopout: onTogglePopout, path: path + [child.index])
                                    .frame(width: proxy.size.width, height: max(1, proxy.size.height * weights[child.index] / totalWeight))
                                    .zIndex(child.node.paneIDs.contains(poppedPaneId ?? -1) ? 1 : 0)
                            }
                        }
                        ForEach(Array(children.indices.dropLast()), id: \.self) { index in
                            let offset = proxy.size.height * weights.prefix(index + 1).reduce(0, +) / totalWeight
                            SurfAceSplitResizeHandle(
                                direction: direction,
                                weights: weights,
                                childIndex: index,
                                extent: proxy.size.height
                            ) { weights, token in
                                guard scenePhase == .active else { return }
                                splitPreview.update(weights: weights, token: token, topologyEpoch: surface.topologyEpoch)
                            } onCommit: { _, token in
                                guard scenePhase == .active,
                                      let completed = splitPreview.completedWeights(
                                    token: token, topologyEpoch: surface.topologyEpoch
                                ) else {
                                    splitPreview.cancel(token: token)
                                    return
                                }
                                splitPreview.queueCommit(token: token)
                                runtime.resizeSplit(
                                    surfaceId: surface.surfaceId, path: path, weights: completed.weights,
                                    expectedTopologyRevision: completed.revision,
                                    shouldCommit: {
                                        scenePhase == .active && splitPreview.mayCommit(token: token)
                                    }
                                ) {
                                    splitPreview.finishCommit(token: token)
                                }
                            } onCancel: { token in
                                splitPreview.cancel(token: token)
                            }
                            .position(x: proxy.size.width / 2, y: offset)
                            .allowsHitTesting(poppedPaneId == nil)
                            .opacity(poppedPaneId == nil ? 1 : 0)
                        }
                    }
                }
            }
            .background(surfAceSplitBackdropColor())
            .onChange(of: scenePhase) { _, phase in
                guard phase != .active else { return }
                splitPreview.cancelAll()
            }
        }
    }
}

private struct SurfAceSplitResizeHandle: View {
    let direction: SurfAceLayoutDirection
    let weights: [Double]
    let childIndex: Int
    let extent: CGFloat
    let onPreview: ([Double], UUID) -> Void
    let onCommit: ([Double], UUID) -> Void
    let onCancel: (UUID) -> Void
    @GestureState private var isDragging = false
    @State private var dragStartLocation: CGFloat?
    @State private var dragStartWeights: [Double]?
    @State private var dragToken: UUID?

    var body: some View {
        Image(systemName: "line.3.horizontal")
            .font(.system(size: SurfAceSplitHandleLayout.iconSize, weight: .semibold))
            .foregroundStyle(.white.opacity(0.86))
            .rotationEffect(direction == .vertical ? .degrees(90) : .zero)
            .frame(width: SurfAceSplitHandleLayout.visibleSize, height: SurfAceSplitHandleLayout.visibleSize)
            .background {
                Circle()
                    .fill(.regularMaterial)
            }
            .overlay {
                Circle()
                    .stroke(.white.opacity(0.18), lineWidth: 1)
            }
            .contentShape(Rectangle())
            .accessibilityIdentifier("surf-ace-split-resize-handle")
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($isDragging) { _, state, _ in state = true }
                    .onChanged { value in
                        let startLocation = dragStartLocation ?? axisLocation(value.startLocation)
                        let startWeights = dragStartWeights ?? weights
                        let token = dragToken ?? UUID()
                        dragStartLocation = startLocation
                        dragStartWeights = startWeights
                        dragToken = token
                        onPreview(resizedWeights(from: startWeights, startLocation: startLocation, currentLocation: axisLocation(value.location)), token)
                    }
                    .onEnded { value in
                        let token = dragToken ?? UUID()
                        let finalWeights = resizedWeights(
                            from: dragStartWeights ?? weights,
                            startLocation: dragStartLocation ?? axisLocation(value.startLocation),
                            currentLocation: axisLocation(value.location)
                        )
                        onPreview(finalWeights, token)
                        onCommit(finalWeights, token)
                        dragStartLocation = nil
                        dragStartWeights = nil
                        dragToken = nil
                    }
            )
            .onChange(of: isDragging) { wasDragging, dragging in
                guard wasDragging, !dragging, let token = dragToken else { return }
                onCancel(token)
                dragStartLocation = nil
                dragStartWeights = nil
                dragToken = nil
            }
    }

    private func axisLocation(_ point: CGPoint) -> CGFloat {
        direction == .vertical ? point.x : point.y
    }

    private func resizedWeights(from startWeights: [Double], startLocation: CGFloat, currentLocation: CGFloat) -> [Double] {
        guard extent > 0,
              childIndex >= 0,
              childIndex + 1 < startWeights.count else {
            return weights
        }
        let totalWeight = surfAceSplitTotalWeight(startWeights)
        let before = startWeights[childIndex]
        let after = startWeights[childIndex + 1]
        let pairTotal = before + after
        let minimumWeight = min(max(0.05, totalWeight * 0.05), pairTotal / 2)
        let deltaWeight = Double((currentLocation - startLocation) / extent) * totalWeight
        let nextBefore = min(max(minimumWeight, before + deltaWeight), max(minimumWeight, pairTotal - minimumWeight))
        var nextWeights = startWeights
        nextWeights[childIndex] = nextBefore
        nextWeights[childIndex + 1] = max(minimumWeight, pairTotal - nextBefore)
        return nextWeights
    }
}

#if DEBUG
// The UI-test probe stays entirely local and uses the production split handle.
// It never creates SurfAceRuntime, a listener, or a Bonjour publisher.
struct SurfAceResizeProbeView: View {
    @State private var weights = [1.0, 1.0]

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                HStack(spacing: 0) {
                    SurfAceResizeProbeWebView()
                        .frame(width: proxy.size.width * weights[0] / 2)
                    SurfAceResizeProbeWebView()
                        .frame(width: proxy.size.width * weights[1] / 2)
                }
                SurfAceSplitResizeHandle(
                    direction: .vertical,
                    weights: weights,
                    childIndex: 0,
                    extent: proxy.size.width
                ) { weights, _ in
                    self.weights = weights
                } onCommit: { _, _ in } onCancel: { _ in }
                    .position(x: proxy.size.width * weights[0] / 2, y: proxy.size.height / 2)
                Text(String(format: "first weight %.3f", weights[0]))
                    .accessibilityIdentifier("surf-ace-resize-probe-weight")
                    .padding(12)
                    .background(.black)
                    .foregroundStyle(.white)
            }
        }
    }
}

private struct SurfAceResizeProbeWebView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView {
        let view = WKWebView(frame: .zero)
        view.loadHTMLString("<html><body style='background:#183047'></body></html>", baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

// Exercises the shipping pane tree and resizeSplit path with a local runtime.
// The app's normal startup is bypassed, so this never opens a listener.
// Local UI fixture: no runtime.start, transport, registry or discovery.
struct SurfAcePopoutProbeView: View {
    @State private var runtime: SurfAceRuntime
    @State private var surface: SurfAceSurfaceModel?
    private let narrowChrome = ProcessInfo.processInfo.environment["SURF_ACE_NARROW_CHROME_PROBE"] == "1"

    init() {
        let name = "SurfAcePopoutUI.\(UUID().uuidString)"
        _runtime = State(initialValue: SurfAceRuntime(
            userDefaults: UserDefaults(suiteName: name)!,
            locklessStateURL: FileManager.default.temporaryDirectory
                .appendingPathComponent(name).appendingPathComponent("authority.json"),
            enableFleetDiscovery: false, isolatedTestLoopback: true))
    }

    var body: some View {
        if let surface {
            SurfAceWindowView(runtime: runtime, surface: surface)
                .overlay(alignment: .bottomLeading) {
                    Text("topology revision \(surface.topologyEpoch)")
                        .accessibilityIdentifier("surf-ace-popout-topology")
                        .padding(4).background(.black).foregroundStyle(.white)
                        .allowsHitTesting(false)
                }
                .frame(width: narrowChrome ? 1000 : nil, height: narrowChrome ? 600 : nil)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("surf-ace-popout-probe-host")
        } else {
            Color.clear.task {
                let local = runtime.registerSurface(sceneKey: "popout-ui")
                let panes = (1...3).map { SurfAcePaneModel(paneId: $0, paneLabel: $0) }
                for pane in panes {
                    let id = pane.paneId
                    let html = """
                    <html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head>
                    <body style='background:#183047;color:white'>
                    <button style='margin:80px 8px 0;padding:20px' onclick='++window.clicks;document.getElementById("count").textContent="Pane \(id) clicks "+window.clicks'>Increment pane \(id)</button>
                    <p id='count'>Pane \(id) clicks 0</p><script>window.clicks=0;</script>
                    </body></html>
                    """
                    pane.currentEntry = SurfAcePaneEntry.from(frame: SurfAceFrame(
                        contentId: "popout-ui-\(id)", revision: 1, contentType: .html,
                        payload: .html(html: html, baseURL: nil), reloadSource: nil,
                        title: "Pane \(id)", scrollable: true, interactive: true))
                }
                if narrowChrome {
                    for pane in panes {
                        pane.backStack = [pane.currentEntry]
                        pane.forwardStack = [pane.currentEntry]
                    }
                }
                local.panesById = Dictionary(uniqueKeysWithValues: panes.map { ($0.paneId, $0) })
                local.paneLayout = narrowChrome
                    ? .split(direction: .vertical, children: [
                        .leaf(1, weight: 0.24), .leaf(2, weight: 0.26), .leaf(3, weight: 0.5),
                    ])
                    : .split(direction: .vertical, children: [
                        .leaf(1, weight: 1), .split(direction: .horizontal,
                            children: [.leaf(2, weight: 2), .leaf(3, weight: 1)], weight: 3),
                    ])
                surface = local
            }
        }
    }
}

struct SurfAceResizeTreeProbeView: View {
    var direction: SurfAceLayoutDirection = .vertical
    var authority = false
    var showUnsavedStatus = false
    @State private var runtime: SurfAceRuntime
    @State private var surface: SurfAceSurfaceModel?

    init(
        direction: SurfAceLayoutDirection = .vertical,
        authority: Bool = false,
        showUnsavedStatus: Bool = false
    ) {
        self.direction = direction
        self.authority = authority
        self.showUnsavedStatus = showUnsavedStatus
        let runtime: SurfAceRuntime
        if authority {
            let name = "SurfAceResizeAuthorityProbe.\(UUID().uuidString)"
            runtime = SurfAceRuntime(
                userDefaults: UserDefaults(suiteName: name)!,
                locklessStateURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent(name, isDirectory: true)
                    .appendingPathComponent("authority-v1.json"),
                enableFleetDiscovery: false,
                isolatedTestLoopback: true
            )
        } else {
            runtime = SurfAceRuntime()
        }
        _runtime = State(initialValue: runtime)
    }

    var body: some View {
        GeometryReader { proxy in
            if let surface {
                ZStack(alignment: .topLeading) {
                    if authority {
                        SurfAceWindowView(runtime: runtime, surface: surface)
                    } else {
                        SurfAcePaneTreeView(
                            runtime: runtime,
                            surface: surface,
                            node: surface.paneLayout,
                            surfaceBounds: CGRect(origin: .zero, size: proxy.size),
                            poppedPaneId: nil
                        )
                    }
                    if !showUnsavedStatus {
                        Text(weightLabel(surface.paneLayout))
                            .accessibilityIdentifier("surf-ace-resize-tree-weight")
                            .padding(12)
                            .background(.black)
                            .foregroundStyle(.white)
                        Text("topology revision \(surface.topologyEpoch)")
                            .accessibilityIdentifier("surf-ace-resize-tree-revision")
                            .padding(12)
                            .background(.black)
                            .foregroundStyle(.white)
                            .offset(y: 48)
                        if authority {
                            Text(authorityContentLabel(surface))
                                .accessibilityIdentifier("surf-ace-resize-authority-content")
                                .padding(12)
                                .background(.black)
                                .foregroundStyle(.white)
                                .offset(y: 96)
                        }
                    }
                }
                .coordinateSpace(name: surfAceSurfaceCoordinateSpaceName)
            }
        }
        .task {
            guard surface == nil else { return }
            let local: SurfAceSurfaceModel
            if authority {
                await runtime.restoreLocklessAuthority(reason: "resize-ui-authority-probe")
                guard let registered = await runtime.registerSurfaceForScene(sceneKey: "resize-ui-authority-probe") else { return }
                let adapter: SurfAceLocklessRuntimeAdapter
                do {
                    adapter = try runtime.locklessAuthorityForLocalMutation()
                    let surfaceId = registered.surfaceId
                    let splitDirection = direction == .vertical ? "vertical" : "horizontal"
                    _ = try await adapter.commitLocalMutation(operation: "test.resize.ui_split") { state, _ in
                        let split = try SurfAceLocklessTopologyOperations.paneSplit(
                            state: &state, surfaceId: surfaceId,
                            paneId: 1, count: 2,
                            direction: splitDirection,
                            expectedTopologyRevision: state.liveSurfaces[surfaceId]?.topologyRevision ?? -1
                        )
                        for paneId in [Int64(1), split.newPaneIds[0]] {
                            _ = try SurfAceLocklessContentOperations.set(
                                state: &state,
                                intent: .init(
                                    content: .object(["html": .string(
                                        "<html><body style='height:200vh;background:#183047'>Local pane</body></html>"
                                    )]),
                                    contentId: "ct_resize_probe_\(paneId)",
                                    contentType: "html",
                                    controllerProductName: nil,
                                    friendlyChatName: nil,
                                    paneId: paneId,
                                    surfaceId: surfaceId
                                )
                            )
                        }
                        return .integer(split.newPaneIds[0])
                    }
                    await runtime.restoreLocklessAuthority(reason: "resize-ui-authority-split")
                } catch {
                    return
                }
                local = registered
            } else {
                local = runtime.registerSurface(sceneKey: "resize-ui-probe")
            }
            let left = SurfAcePaneModel(paneId: 1, paneLabel: 1)
            let right = SurfAcePaneModel(paneId: 2, paneLabel: 2)
            if !authority {
                for pane in [left, right] {
                    pane.currentEntry = SurfAcePaneEntry.from(frame: SurfAceFrame(
                        contentId: "ct_resize_probe_\(pane.paneId)",
                        revision: 1,
                        contentType: .html,
                        payload: .html(html: "<html><body style='height:200vh;background:#183047'>Local pane</body></html>", baseURL: nil),
                        reloadSource: nil,
                        title: "Local pane",
                        scrollable: true,
                        interactive: true
                    ))
                }
                local.panesById = [1: left, 2: right]
                local.paneLayout = .split(
                    direction: direction,
                    children: [.leaf(1, weight: 1), .leaf(2, weight: 1)]
                )
            }
            if showUnsavedStatus {
                runtime.resizeSaveFailures.insert(local.surfaceId)
            }
            surface = local
        }
    }

    private func weightLabel(_ layout: SurfAcePaneLayoutNode) -> String {
        guard case .split(_, let children, _) = layout,
              let first = children.first else { return "first weight missing" }
        return String(format: "first weight %.3f", first.layoutWeight)
    }

    private func authorityContentLabel(_ surface: SurfAceSurfaceModel) -> String {
        let retained = [1, 2].allSatisfy { paneId in
            surface.panesById[paneId]?.currentEntry.contentId == "ct_resize_probe_\(paneId)"
        }
        return retained ? "authority content retained" : "authority content missing"
    }
}
#endif

private struct SurfAcePaneView: View {
    let runtime: SurfAceRuntime
    @Bindable var surface: SurfAceSurfaceModel
    @Bindable var pane: SurfAcePaneModel
    let surfaceBounds: CGRect
    var isPoppedOut = false
    var onTogglePopout: () -> Void = {}
    @State private var toolbarCollapsed = false

    var body: some View {
        GeometryReader { proxy in
            let paneFrame = proxy.frame(in: .named(surfAceSurfaceCoordinateSpaceName))
            let showsSpatialEmptyPaneChrome = surfAceShowsSpatialEmptyPaneChrome(entry: pane.currentEntry)
            ZStack {
                ZStack {
                    ZStack {
                        SurfAcePaneRepresentable(
                            runtime: runtime,
                            surfaceId: surface.surfaceId,
                            pane: pane,
                            onInteractionBegan: {
                                collapseToolbarForPaneInteraction()
                            }
                        )
                        .id("\(surface.surfaceId):\(pane.paneInstanceId)")
                        // Content geometry belongs to the allocated tile, not
                        // the intrinsic minimum of an overlaid toolbar.
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .background(surfAcePaneBackdropColor(isEmpty: showsSpatialEmptyPaneChrome))
                        .contentShape(Rectangle())
                        .simultaneousGesture(
                            TapGesture().onEnded {
                                collapseToolbarForPaneInteraction()
                            },
                            including: .gesture
                        )

                        if showsSpatialEmptyPaneChrome {
                            SurfAceSpatialEmptyPaneFill()
                        }
                    }
                    .surfAceSpatialWindowContentClip(paneFrame: paneFrame, surfaceBounds: surfaceBounds)

                    let identity = surfAcePaneChromeIdentityParts(surface: surface, pane: pane)
                    SurfAcePaneIdentityOverlay(
                        displayId: identity.displayId,
                        windowLabel: identity.windowLabel,
                        paneSize: proxy.size,
                        connectionState: surface.connectionBarState
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                    .padding(.trailing, surfAcePaneIdentityChromeInset())
                    .padding(.bottom, surfAcePaneIdentityChromeInset())
                    .surfAceSpatialIdentityDepthOffset()
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)

                    if let status = pane.annotationDoneError ?? pane.annotationDeliveryStatus {
                        VStack {
                            Spacer()
                            if !pane.noteReplies.isEmpty {
                                ScrollView {
                                    Text(pane.noteReplies.joined(separator: "\n\n"))
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .frame(maxHeight: 180)
                                .padding(12)
                                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                                .accessibilityIdentifier("notes.replies")
                            }
                            Text(status)
                                .font(.caption)
                                .padding(6)
                                .background(.regularMaterial, in: Capsule())
                                .padding(.bottom, 96)
                                .accessibilityIdentifier("annotation.delivery.status")
                        }
                        .allowsHitTesting(!pane.noteReplies.isEmpty)
                    }

                    if !showsSpatialEmptyPaneChrome, let toast = pane.toast {
                        VStack {
                            Spacer()
                            Text(toast)
                                .font(.custom(SurfAceChromeFont.regularName, size: 13))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(.black.opacity(0.74), in: Capsule())
                                .padding(.bottom, 96)
                        }
                        .onAppear {
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                                runtime.clearToast(surfaceId: surface.surfaceId, paneId: pane.paneId)
                            }
                        }
                    }

                    if !showsSpatialEmptyPaneChrome {
                        VStack {
                            Spacer()
                            if !toolbarCollapsed || isPoppedOut {
                                SurfAcePaneControls(
                                    runtime: runtime, surface: surface, pane: pane,
                                    isPoppedOut: isPoppedOut, onTogglePopout: onTogglePopout
                                )
                                    .padding(.bottom, SurfAcePaneChromeLayout.bottomInset)
                                    .surfAceSpatialChromeDepthOffset()
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                        }
                        .zIndex(20_000)
                    }

                    if !showsSpatialEmptyPaneChrome && toolbarCollapsed && !isPoppedOut {
                        VStack {
                            Spacer()
                            HStack {
                                Button {
                                    runtime.activateKeyboardPane(surfaceId: surface.surfaceId, paneId: pane.paneId)
                                    withAnimation(.easeOut(duration: 0.2)) {
                                        toolbarCollapsed = false
                                    }
                                } label: {
                                    Image(systemName: "dock.rectangle")
                                }
                                .buttonStyle(SurfAceGlassButtonStyle())
                                .accessibilityLabel("Restore toolbar")
                                .padding(.leading, SurfAcePaneChromeLayout.dockInset)
                                .padding(.bottom, SurfAcePaneChromeLayout.dockInset)
                                .surfAceSpatialChromeDepthOffset()

                                Spacer()
                            }
                        }
                        .zIndex(20_001)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .overlay {
                    SurfAceAnnotationBorder(
                        active: !showsSpatialEmptyPaneChrome && surfAceShowsAnnotationBorder(annotationMode: pane.annotationMode),
                        pulsing: pane.isDrawingFlushSending
                    )
                }
                .overlay {
                    SurfAceKeyboardActiveBorder(
                        active: !showsSpatialEmptyPaneChrome && surfAceShowsKeyboardFocusOutline(
                            activePaneId: surface.activeKeyboardPaneId,
                            paneId: pane.paneId,
                            paneCount: surface.panes.count
                        )
                    )
                        .allowsHitTesting(false)
                        .zIndex(10_000)
                }
                .clipped()

                if showsSpatialEmptyPaneChrome {
                    SurfAceSpatialEmptyPaneMarkers()
                        .zIndex(1)
                }
            }
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(.black, lineWidth: isPoppedOut ? 5 : 0)
                    .overlay {
                        RoundedRectangle(cornerRadius: 12)
                            .strokeBorder(.white, lineWidth: isPoppedOut ? 3 : 0)
                    }
                    .allowsHitTesting(false)
            }
            .onChange(of: proxy.size) { _, newSize in
                pane.lastMeasuredSize = newSize
            }
            .onChange(of: isPoppedOut) { _, _ in
                toolbarCollapsed = false
            }
            .onAppear {
                publishGeometrySnapshot(paneFrame: paneFrame)
            }
            .onChange(of: paneFrame) { _, newFrame in
                publishGeometrySnapshot(paneFrame: newFrame)
            }
            .onChange(of: surface.surfaceEpoch) { _, _ in
                publishGeometrySnapshot(paneFrame: paneFrame)
            }
            .onChange(of: surface.topologyEpoch) { _, _ in
                publishGeometrySnapshot(paneFrame: paneFrame)
            }
            .onChange(of: scrollCollapseKey) { _, _ in
                guard !pane.annotationMode, !toolbarCollapsed else { return }
                withAnimation(.easeOut(duration: 0.2)) {
                    toolbarCollapsed = true
                }
            }
            .onChange(of: pane.annotationMode) { _, annotationMode in
                guard annotationMode, toolbarCollapsed else { return }
                withAnimation(.easeOut(duration: 0.2)) {
                    toolbarCollapsed = false
                }
            }
        }
        .contentShape(Rectangle())
        .simultaneousGesture(
            TapGesture().onEnded {
                runtime.activateKeyboardPane(surfaceId: surface.surfaceId, paneId: pane.paneId)
            },
            including: .gesture
        )
    }

    private func collapseToolbarForPaneInteraction() {
        runtime.activateKeyboardPane(surfaceId: surface.surfaceId, paneId: pane.paneId)
        guard !pane.annotationMode, !toolbarCollapsed else { return }
        withAnimation(.easeOut(duration: 0.2)) {
            toolbarCollapsed = true
        }
    }

    private func publishGeometrySnapshot(paneFrame: CGRect) {
        runtime.updatePaneGeometrySnapshot(
            surfaceId: surface.surfaceId,
            paneId: pane.paneId,
            paneFrame: paneFrame,
            contentViewport: paneFrame,
            splitSpacing: surfAcePaneSplitSpacing
        )
    }

    private var scrollCollapseKey: String {
        "\(pane.lastViewport.scrollOffset.x):\(pane.lastViewport.scrollOffset.y)"
    }
}

func surfAceShowsKeyboardFocusOutline(activePaneId: Int?, paneId: Int, paneCount: Int) -> Bool {
    paneCount > 1 && activePaneId == paneId
}

func surfAceShowsAnnotationBorder(annotationMode: Bool) -> Bool {
    annotationMode
}

func surfAceKeyboardFocusBandWidth() -> CGFloat {
    20
}

func surfAceShowsSpatialEmptyPaneChrome(entry: SurfAcePaneEntry) -> Bool {
#if os(visionOS)
    surfAceEntryIsVisibleEmpty(entry)
#else
    false
#endif
}

private func surfAceSurfaceBackdropColor() -> Color {
#if os(visionOS)
    Color.clear
#else
    Color.black.opacity(0.94)
#endif
}

private func surfAcePaneBackdropColor(isEmpty: Bool) -> Color {
#if os(visionOS)
    isEmpty ? Color.clear : Color.black.opacity(0.92)
#else
    Color.black.opacity(0.92)
#endif
}

private func surfAceSplitBackdropColor() -> Color {
#if os(visionOS)
    Color.clear
#else
    Color.white.opacity(0.12)
#endif
}

struct SurfAceSpatialWindowContentCorners: Equatable {
    let topLeading: Bool
    let topTrailing: Bool
    let bottomLeading: Bool
    let bottomTrailing: Bool

    var uiRectCorners: UIRectCorner {
        var corners: UIRectCorner = []
        if topLeading {
            corners.insert(.topLeft)
        }
        if topTrailing {
            corners.insert(.topRight)
        }
        if bottomLeading {
            corners.insert(.bottomLeft)
        }
        if bottomTrailing {
            corners.insert(.bottomRight)
        }
        return corners
    }
}

enum SurfAceSpatialPaneChromeCorner: CaseIterable {
    case topLeading
    case topTrailing
    case bottomLeading
    case bottomTrailing
}

func surfAceSpatialWindowContentCorners(
    paneFrame: CGRect,
    surfaceBounds: CGRect,
    tolerance: CGFloat
) -> SurfAceSpatialWindowContentCorners {
    let touchesLeading = abs(paneFrame.minX - surfaceBounds.minX) <= tolerance
    let touchesTrailing = abs(paneFrame.maxX - surfaceBounds.maxX) <= tolerance
    let touchesTop = abs(paneFrame.minY - surfaceBounds.minY) <= tolerance
    let touchesBottom = abs(paneFrame.maxY - surfaceBounds.maxY) <= tolerance

    return SurfAceSpatialWindowContentCorners(
        topLeading: touchesTop && touchesLeading,
        topTrailing: touchesTop && touchesTrailing,
        bottomLeading: touchesBottom && touchesLeading,
        bottomTrailing: touchesBottom && touchesTrailing
    )
}

private struct SurfAceSpatialWindowContentClipShape: Shape {
    let corners: SurfAceSpatialWindowContentCorners
    let cornerRadius: CGFloat

    func path(in rect: CGRect) -> Path {
        let radius = max(0, min(cornerRadius, rect.width / 2, rect.height / 2))
        guard radius > 0, !corners.uiRectCorners.isEmpty else {
            return Path(rect)
        }
        return Path(UIBezierPath(
            roundedRect: rect,
            byRoundingCorners: corners.uiRectCorners,
            cornerRadii: CGSize(width: radius, height: radius)
        ).cgPath)
    }
}

private struct SurfAceSpatialEmptyPaneFill: View {
    var body: some View {
        Canvas { context, size in
            drawFill(in: &context, size: size)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func drawFill(in context: inout GraphicsContext, size: CGSize) {
        let inset = SurfAceSpatialPaneChromeLayout.cornerInset + SurfAceSpatialPaneChromeLayout.lineWidth / 2
        let rect = CGRect(
            x: inset,
            y: inset,
            width: size.width - inset * 2,
            height: size.height - inset * 2
        )
        guard rect.width > 0, rect.height > 0 else { return }

        context.fill(
            Path(roundedRect: rect, cornerRadius: SurfAceSpatialPaneChromeLayout.cornerRadius),
            with: .color(.white.opacity(SurfAceSpatialPaneChromeLayout.fillOpacity))
        )
    }
}

private struct SurfAceSpatialEmptyPaneMarkers: View {
    var body: some View {
        GeometryReader { proxy in
            let contentSize = proxy.size
            let chromeOutset = SurfAceSpatialPaneChromeLayout.outwardOffset

            Canvas { context, _ in
                context.translateBy(x: chromeOutset, y: chromeOutset)

                let markerSize = SurfAceSpatialPaneChromeLayout.cornerInset
                    + SurfAceSpatialPaneChromeLayout.cornerRadius
                    + SurfAceSpatialPaneChromeLayout.lineWidth
                drawCorner(in: &context, size: contentSize, markerSize: markerSize, corner: .topLeading)
                drawCorner(in: &context, size: contentSize, markerSize: markerSize, corner: .topTrailing)
                drawCorner(in: &context, size: contentSize, markerSize: markerSize, corner: .bottomLeading)
                drawCorner(in: &context, size: contentSize, markerSize: markerSize, corner: .bottomTrailing)
            }
            .frame(width: contentSize.width + chromeOutset * 2, height: contentSize.height + chromeOutset * 2)
            .offset(x: -chromeOutset, y: -chromeOutset)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func drawCorner(in context: inout GraphicsContext, size: CGSize, markerSize: CGFloat, corner: SurfAceSpatialPaneChromeCorner) {
        guard let frame = surfAceSpatialEmptyPaneMarkerFrame(
            size: size,
            markerSize: markerSize,
            cornerInset: SurfAceSpatialPaneChromeLayout.cornerInset,
            outwardOffset: SurfAceSpatialPaneChromeLayout.outwardOffset,
            lineWidth: SurfAceSpatialPaneChromeLayout.lineWidth,
            corner: corner
        ) else { return }

        var path = cornerPath(size: frame.size, corner: corner)
        path = path.applying(CGAffineTransform(translationX: frame.minX, y: frame.minY))
        context.stroke(
            path,
            with: .color(.white.opacity(SurfAceSpatialPaneChromeLayout.opacity)),
            style: StrokeStyle(
                lineWidth: SurfAceSpatialPaneChromeLayout.lineWidth,
                lineCap: .round,
                lineJoin: .round
            )
        )
    }

    private func cornerPath(size: CGSize, corner: SurfAceSpatialPaneChromeCorner) -> Path {
        var path = Path()
        let strokeInset = SurfAceSpatialPaneChromeLayout.lineWidth / 2
        let minX = strokeInset
        let maxX = size.width - strokeInset
        let minY = strokeInset
        let maxY = size.height - strokeInset
        let radius = min(SurfAceSpatialPaneChromeLayout.cornerRadius, size.width - SurfAceSpatialPaneChromeLayout.lineWidth, size.height - SurfAceSpatialPaneChromeLayout.lineWidth)
        let trim = SurfAceSpatialPaneChromeLayout.endpointTrimDegrees

        switch corner {
        case .topLeading:
            path.addArc(
                center: CGPoint(x: minX + radius, y: minY + radius),
                radius: radius,
                startAngle: .degrees(180 + trim),
                endAngle: .degrees(270 - trim),
                clockwise: false
            )
        case .topTrailing:
            path.addArc(
                center: CGPoint(x: maxX - radius, y: minY + radius),
                radius: radius,
                startAngle: .degrees(360 - trim),
                endAngle: .degrees(270 + trim),
                clockwise: true
            )
        case .bottomLeading:
            path.addArc(
                center: CGPoint(x: minX + radius, y: maxY - radius),
                radius: radius,
                startAngle: .degrees(180 - trim),
                endAngle: .degrees(90 + trim),
                clockwise: true
            )
        case .bottomTrailing:
            path.addArc(
                center: CGPoint(x: maxX - radius, y: maxY - radius),
                radius: radius,
                startAngle: .degrees(trim),
                endAngle: .degrees(90 - trim),
                clockwise: false
            )
        }

        return path
    }
}

func surfAceSpatialEmptyPaneMarkerFrame(
    size: CGSize,
    markerSize: CGFloat,
    cornerInset: CGFloat,
    outwardOffset: CGFloat,
    lineWidth: CGFloat,
    corner: SurfAceSpatialPaneChromeCorner
) -> CGRect? {
    let width = min(markerSize, size.width)
    let height = min(markerSize, size.height)
    guard width > lineWidth, height > lineWidth else { return nil }

    let inset = min(cornerInset, max(0, min(size.width - width, size.height - height)))
    let minimumVisibleSpan = min(SurfAceSpatialPaneChromeLayout.minimumVisibleMarkerSpan, min(width, height))
    let offset = min(outwardOffset, max(0, inset + min(width, height) - minimumVisibleSpan))
    let leadingX = inset - offset
    let trailingX = size.width - width - inset + offset
    let topY = inset - offset
    let bottomY = size.height - height - inset + offset

    return CGRect(
        x: corner == .topLeading || corner == .bottomLeading ? leadingX : trailingX,
        y: corner == .topLeading || corner == .topTrailing ? topY : bottomY,
        width: width,
        height: height
    )
}

struct SurfAcePaneChromeIdentityParts: Equatable {
    let displayId: String
    let windowLabel: String
}

@MainActor
func surfAcePaneChromeIdentityParts(surface: SurfAceSurfaceModel, pane: SurfAcePaneModel) -> SurfAcePaneChromeIdentityParts {
    SurfAcePaneChromeIdentityParts(
        displayId: pane.displayId(windowLabel: surface.windowLabel),
        windowLabel: surface.windowLabel
    )
}

func surfAcePaneChromeShowsIdentityLabels(connectionState _: SurfAceConnectionBarState) -> Bool {
    true
}

private struct SurfAcePaneIdentityOverlay: View {
    let displayId: String
    let windowLabel: String
    let paneSize: CGSize
    let connectionState: SurfAceConnectionBarState

    private var fontSize: CGFloat {
        max(1, min(paneSize.width, paneSize.height) / 4)
    }

    var body: some View {
        HStack(alignment: .surfAceIdentityBaseline, spacing: fontSize * SurfAceRajdhaniMetrics.identitySpacingRatio) {
            if surfAcePaneChromeShowsIdentityLabels(connectionState: connectionState) {
                if !windowLabel.isEmpty {
                    Text(windowLabel.uppercased())
                        .font(.custom(SurfAceChromeFont.regularName, size: fontSize * SurfAceRajdhaniMetrics.windowTextRatio))
                        .foregroundStyle(connectionColor.opacity(0.35))
                        .lineLimit(1)
                        .tracking(fontSize * SurfAceRajdhaniMetrics.windowTextRatio * SurfAceRajdhaniMetrics.windowTrackingRatio)
                        .padding(.horizontal, fontSize * SurfAceRajdhaniMetrics.windowBoxPaddingRatio)
                        .frame(minWidth: fontSize * SurfAceRajdhaniMetrics.windowBoxHeightRatio)
                        .frame(height: fontSize * SurfAceRajdhaniMetrics.windowBoxHeightRatio)
                        .overlay {
                            RoundedRectangle(cornerRadius: fontSize * 0.04, style: .continuous)
                                .strokeBorder(connectionColor.opacity(0.35), lineWidth: max(1, fontSize * 0.008))
                        }
                        .alignmentGuide(.surfAceIdentityBaseline) { dimensions in dimensions[.bottom] }
                } else {
                    RoundedRectangle(cornerRadius: fontSize * 0.04, style: .continuous)
                        .strokeBorder(connectionColor.opacity(0.35), lineWidth: max(1, fontSize * 0.008))
                        .frame(
                            width: fontSize * SurfAceRajdhaniMetrics.windowBoxHeightRatio,
                            height: fontSize * SurfAceRajdhaniMetrics.windowBoxHeightRatio
                        )
                        .accessibilityLabel("Window label pending")
                        .alignmentGuide(.surfAceIdentityBaseline) { dimensions in dimensions[.bottom] }
                }

                SurfAcePaneNumberText(
                    paneLabel: displayId.isEmpty ? "…" : displayId.uppercased(),
                    fontSize: fontSize,
                    isPending: displayId.isEmpty,
                    pendingColor: connectionColor
                )
                    .lineLimit(1)
                    .minimumScaleFactor(0.35)
                    .accessibilityLabel(displayId.isEmpty ? "Pane label pending" : "Pane \(displayId)")
                    .alignmentGuide(.surfAceIdentityBaseline) { dimensions in dimensions[.lastTextBaseline] }
            }
        }
        .alignmentGuide(.bottom) { dimensions in dimensions[.surfAceIdentityBaseline] }
    }

    private var connectionColor: Color {
        switch connectionState {
        case .connected:
            return Color(red: 0.13, green: 0.77, blue: 0.37)
        case .connecting:
            return Color(red: 0.96, green: 0.65, blue: 0.04)
        case .disconnected:
            return Color(red: 0.94, green: 0.27, blue: 0.27)
        }
    }
}

private extension View {
    @ViewBuilder
    func surfAceSpatialWindowContentClip(paneFrame: CGRect, surfaceBounds: CGRect) -> some View {
        #if os(visionOS)
        self.clipShape(SurfAceSpatialWindowContentClipShape(
            corners: surfAceSpatialWindowContentCorners(
                paneFrame: paneFrame,
                surfaceBounds: surfaceBounds,
                tolerance: SurfAceSpatialWindowContentLayout.edgeTolerance
            ),
            cornerRadius: SurfAceSpatialWindowContentLayout.cornerRadius
        ))
        #else
        self
        #endif
    }

    @ViewBuilder
    func surfAceSpatialIdentityDepthOffset() -> some View {
        #if os(visionOS)
        self.offset(z: SurfAceSpatialIdentityLayout.depthOffset)
        #else
        self
        #endif
    }

    @ViewBuilder
    func surfAceSpatialChromeDepthOffset() -> some View {
        #if os(visionOS)
        self.offset(z: SurfAceSpatialChromeDepthLayout.depthOffset)
        #else
        self
        #endif
    }
}

// Arrange the same control groups in rows when the tile is narrow. Keeping
// one Layout and one set of subviews preserves native toggle/focus identity;
// 44pt hit targets are neither scaled down nor clipped to make a row fit.
private struct SurfAcePaneControlsLayout: Layout {
    let spacing: CGFloat = 7

    private struct Item {
        let index: Int
        let size: CGSize
    }

    private func rows(width: CGFloat, subviews: Subviews) -> [[Item]] {
        var result: [[Item]] = []
        var row: [Item] = []
        var extent: CGFloat = 0
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil))
            let nextExtent = extent + (row.isEmpty ? 0 : spacing) + size.width
            if !row.isEmpty && nextExtent > width {
                result.append(row)
                row = []
                extent = 0
            }
            row.append(Item(index: index, size: size))
            extent += (row.count == 1 ? 0 : spacing) + size.width
        }
        if !row.isEmpty { result.append(row) }
        return result
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let idealWidth = subviews.reduce(CGFloat.zero) { $0 + $1.sizeThatFits(.unspecified).width }
            + spacing * CGFloat(max(0, subviews.count - 1))
        let width = proposal.width ?? idealWidth
        let arranged = rows(width: width, subviews: subviews)
        let height = arranged.reduce(CGFloat.zero) { $0 + ($1.map(\.size.height).max() ?? 0) }
            + spacing * CGFloat(max(0, arranged.count - 1))
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(width: bounds.width, subviews: subviews) {
            let height = row.map(\.size.height).max() ?? 0
            let width = row.reduce(CGFloat.zero) { $0 + $1.size.width }
                + spacing * CGFloat(max(0, row.count - 1))
            var x = bounds.midX - width / 2
            for item in row {
                subviews[item.index].place(
                    at: CGPoint(x: x, y: y + (height - item.size.height) / 2),
                    anchor: .topLeading, proposal: ProposedViewSize(item.size))
                x += item.size.width + spacing
            }
            y += height + spacing
        }
    }
}

private struct SurfAcePaneControls: View {
    let runtime: SurfAceRuntime
    @Bindable var surface: SurfAceSurfaceModel
    @Bindable var pane: SurfAcePaneModel
    let isPoppedOut: Bool
    let onTogglePopout: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @State private var fontSizePopoverVisible = false
    @State private var registrySettingsVisible = false
    @State private var notesVisible = false

    var body: some View {
        SurfAcePaneControlsLayout {
            if pane.drawingRestoreWarningVisible {
                SurfAceWarningIndicator()
            }

            if pane.browserControlsAvailable {
                SurfAceBrowserControlsPill(runtime: runtime, surface: surface, pane: pane)
            }

            if hasNavigationContext {
                HStack(spacing: 4) {
                    if pane.canGoBack {
                        Button {
                            runtime.navigateHistory(
                                surfaceId: surface.surfaceId,
                                paneId: pane.paneId,
                                direction: .back
                            )
                        } label: {
                            Image(systemName: "chevron.backward")
                        }
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityLabel("Back")
                        .accessibilityIdentifier("surf-ace-pane-history-back-\(pane.paneId)")
                        .accessibilityHint("Shows \(provenance.accessibilityLabel)")
                    }

                    if pane.canGoForward {
                        Button {
                            runtime.navigateHistory(
                                surfaceId: surface.surfaceId,
                                paneId: pane.paneId,
                                direction: .forward
                            )
                        } label: {
                            Image(systemName: "chevron.forward")
                        }
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityLabel("Forward")
                        .accessibilityIdentifier("surf-ace-pane-history-forward-\(pane.paneId)")
                        .accessibilityHint("Shows \(provenance.accessibilityLabel)")
                    }

                    SurfAceCompositeProvenanceView(provenance: provenance)
                        .frame(minWidth: 0, idealWidth: 180, maxWidth: 280)
                }
                .surfAceControlPillChrome()
            }

            HStack(spacing: 4) {
                SurfAcePanePopoutButton(
                    paneId: pane.paneId, isPoppedOut: isPoppedOut,
                    foregroundColor: UIColor(surfAceToolbarForegroundColor(for: colorScheme)),
                    onToggle: onTogglePopout
                )
                .frame(width: SurfAcePaneChromeLayout.controlHitSize,
                       height: SurfAcePaneChromeLayout.controlHitSize)

                Button {
                    runtime.activateKeyboardPane(surfaceId: surface.surfaceId, paneId: pane.paneId)
                    fontSizePopoverVisible.toggle()
                } label: {
                    Image(systemName: "textformat.size")
                }
                .buttonStyle(SurfAceGlassButtonStyle())
                .accessibilityLabel("Font size")
                .accessibilityIdentifier("FontSize")
                .popover(isPresented: $fontSizePopoverVisible, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
                    HStack(spacing: 4) {
                        Button {
                            runtime.scalePaneContent(surfaceId: surface.surfaceId, paneId: pane.paneId, action: .decrease)
                        } label: {
                            Image(systemName: "minus")
                        }
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityLabel("Decrease font size")

                        Button("100") {
                            runtime.scalePaneContent(surfaceId: surface.surfaceId, paneId: pane.paneId, action: .reset)
                        }
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityLabel("Reset font size")

                        Button {
                            runtime.scalePaneContent(surfaceId: surface.surfaceId, paneId: pane.paneId, action: .increase)
                        } label: {
                            Image(systemName: "plus")
                        }
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityLabel("Increase font size")
                    }
                    .padding(4)
                    .presentationCompactAdaptation(.popover)
                }

                Button {
                    registrySettingsVisible = true
                } label: {
                    Image(systemName: "network")
                }
                .buttonStyle(SurfAceGlassButtonStyle())
                .accessibilityLabel("Registry settings")
                .accessibilityIdentifier("surf-ace-registry-settings")
                .sheet(isPresented: $registrySettingsVisible) {
                    SurfAceRegistrySettingsView(runtime: runtime)
                }

                Button {
                    notesVisible = true
                } label: {
                    Image(systemName: runtime.paneHasNotes(surfaceId: surface.surfaceId, paneId: pane.paneId) ? "note.text" : "square.and.pencil")
                }
                .buttonStyle(SurfAceGlassButtonStyle())
                .accessibilityLabel(runtime.paneHasNotes(surfaceId: surface.surfaceId, paneId: pane.paneId) ? "Saved notes" : "Notes")
                .accessibilityIdentifier("surf-ace-notes")
                .sheet(isPresented: $notesVisible) {
                    SurfAceNotesPanel(runtime: runtime, surfaceId: surface.surfaceId, paneId: pane.paneId)
                }

                Button {
                    fontSizePopoverVisible = false
                    runtime.setAnnotationMode(
                        surfaceId: surface.surfaceId,
                        paneId: pane.paneId,
                        enabled: true,
                        fingerDrawEnabled: pane.annotationMode ? !pane.fingerDrawEnabled : true
                    )
                } label: {
                    Image(systemName: "hand.draw")
                }
                .buttonStyle(SurfAceGlassButtonStyle())
                .accessibilityLabel("Sketch")
                .accessibilityIdentifier("hand.draw")
                .disabled(pane.annotationDonePending)

                if pane.annotationDeliveryStatus != nil {
                    Button("Retry sync") { runtime.retryNotesSync() }
                        .buttonStyle(SurfAceGlassButtonStyle())
                }
                if pane.annotationMode || pane.annotationDeliveryStatus != nil {
                    Button("Send") { runtime.sendNote(surfaceId: surface.surfaceId, paneId: pane.paneId) }
                        .disabled(pane.annotationDonePending)
                        .buttonStyle(SurfAceGlassButtonStyle())
                        .accessibilityIdentifier("Send")
                }
                if pane.annotationMode {
                    Button {
                        runtime.setAnnotationMode(
                            surfaceId: surface.surfaceId,
                            paneId: pane.paneId,
                            enabled: false,
                            fingerDrawEnabled: false
                        )
                    } label: {
                        if pane.annotationDoneSpinning {
                            ProgressView().accessibilityLabel("Saving annotation")
                        } else {
                            Text("Done")
                        }
                    }
                    .disabled(pane.annotationDonePending)
                    .buttonStyle(SurfAceGlassButtonStyle())
                    .accessibilityLabel("Done")
                    .accessibilityValue(pane.annotationDonePending ? "Saving" : "Ready")
                    .accessibilityIdentifier("Done")
                }
            }
            .surfAceControlPillChrome()
        }
    }

    private var provenance: SurfAceCompositeProvenance {
        pane.currentCompositeProvenance()
    }

    private var hasNavigationContext: Bool {
        pane.currentEntry.contentId != nil || pane.currentEntry.payload != nil || pane.canGoBack || pane.canGoForward
    }
}

// Keep the same native toolbar control mounted across enter/Restore. Explicit
// responder/accessibility ownership avoids leaving focus inside the covered
// WebKit content when SwiftUI relocates the pane's bottom toolbar.
private struct SurfAcePanePopoutButton: UIViewRepresentable {
    let paneId: Int
    let isPoppedOut: Bool
    let foregroundColor: UIColor
    let onToggle: () -> Void

    func makeUIView(context: Context) -> SurfAcePanePopoutControl {
        SurfAcePanePopoutControl()
    }

    func updateUIView(_ button: SurfAcePanePopoutControl, context: Context) {
        button.configure(paneId: paneId, expanded: isPoppedOut,
                         foregroundColor: foregroundColor, onToggle: onToggle)
    }
}

private final class SurfAcePanePopoutControl: UIButton {
    private let chrome = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    private var expanded = false
    private var focusPending = false
    private var focusGeneration = 0
    private var onToggle: () -> Void = {}

    init() {
        super.init(frame: .zero)
        chrome.isUserInteractionEnabled = false
        chrome.layer.cornerRadius = SurfAcePaneChromeLayout.controlVisualSize / 2
        chrome.clipsToBounds = true
        chrome.layer.borderWidth = 1
        insertSubview(chrome, at: 0)
        // UIButton is the sole accessibility and keyboard target.
        isAccessibilityElement = true
        addTarget(self, action: #selector(activateToggle), for: .touchUpInside)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var canBecomeFirstResponder: Bool { true }

    override var keyCommands: [UIKeyCommand]? {
        [" ", "\r"].map { input in
            let command = UIKeyCommand(input: input, modifierFlags: [], action: #selector(activateToggle))
            command.wantsPriorityOverSystemBehavior = true
            return command
        }
    }

    func configure(paneId: Int, expanded: Bool, foregroundColor: UIColor,
                   onToggle: @escaping () -> Void) {
        self.onToggle = onToggle
        if self.expanded != expanded {
            self.expanded = expanded
            focusGeneration += 1
            focusPending = true
        }
        setImage(UIImage(
            systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 12)
        ), for: .normal)
        tintColor = foregroundColor
        chrome.layer.borderColor = foregroundColor.withAlphaComponent(0.18).cgColor
        accessibilityLabel = expanded ? "Restore" : "Pop out"
        accessibilityValue = expanded ? "Expanded" : "Tiled"
        accessibilityIdentifier = "surf-ace-pane-popout-\(paneId)"
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // UIButton creates and orders its image view lazily. Keep material
        // behind that image after UIKit has completed its own layout.
        sendSubviewToBack(chrome)
        let size = SurfAcePaneChromeLayout.controlVisualSize
        chrome.frame = CGRect(x: (bounds.width - size) / 2,
                              y: (bounds.height - size) / 2, width: size, height: size)
        guard focusPending, window != nil, !bounds.isEmpty else { return }
        focusPending = false
        let generation = focusGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window,
                  self.focusGeneration == generation else { return }
            // Ancestors move the retained toolbar without changing this
            // button's bounds. Finish their layout before targeting its new
            // accessibility frame, rather than focusing during local layout.
            window.layoutIfNeeded()
            guard self.window === window, self.focusGeneration == generation else { return }
            self.becomeFirstResponder()
            UIAccessibility.post(notification: .layoutChanged, argument: self)
        }
    }

    override func accessibilityActivate() -> Bool {
        // Use exactly the same action as touch and keyboard activation.
        onToggle()
        return true
    }

    @objc private func activateToggle() { onToggle() }
}

private struct SurfAceCompositeProvenanceView: View {
    let provenance: SurfAceCompositeProvenance
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        GeometryReader { proxy in
            let font = scaledFont
            let compositeFloor = measuredWidth("… — …", font: font)
            let collapsedFloor = measuredWidth("…", font: font)
            switch provenance.widthClass(
                availableWidth: proxy.size.width,
                compositeMinimumWidth: compositeFloor,
                collapsedMinimumWidth: collapsedFloor
            ) {
            case .composite:
                HStack(spacing: 4) {
                    Text("\u{2068}\(provenance.friendlyChatName)\u{2069}")
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    Text("—").fixedSize()
                    Text("\u{2068}\(provenance.controllerProductName)\u{2069}")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .lineLimit(1)
                .truncationMode(.tail)
            case .collapsed:
                Text("…").frame(maxWidth: .infinity)
            case .hidden:
                Color.clear
            }
        }
        .frame(height: scaledFont.lineHeight)
        .font(.custom(SurfAceChromeFont.regularName, size: scaledFont.pointSize))
        .foregroundStyle(surfAceToolbarForegroundColor(for: colorScheme).opacity(0.86))
        .padding(.leading, 4)
        .padding(.trailing, 10)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(provenance.accessibilityLabel)
        .accessibilityAddTraits(.isStaticText)
        .allowsHitTesting(false)
    }

    private var scaledFont: UIFont {
        let base = UIFont(name: SurfAceChromeFont.regularName, size: 16)
            ?? UIFont.systemFont(ofSize: 16)
        return UIFontMetrics(forTextStyle: .body).scaledFont(for: base)
    }

    private func measuredWidth(_ value: String, font: UIFont) -> CGFloat {
        ceil((value as NSString).size(withAttributes: [.font: font]).width)
    }
}

private struct SurfAceBrowserControlsPill: View {
    let runtime: SurfAceRuntime
    @Bindable var surface: SurfAceSurfaceModel
    @Bindable var pane: SurfAcePaneModel

    var body: some View {
        HStack(spacing: 6) {
            Button {
                runtime.browserGoBack(surfaceId: surface.surfaceId, paneId: pane.paneId)
            } label: {
                Image(systemName: "chevron.backward")
            }
            .buttonStyle(SurfAceGlassButtonStyle())
            .accessibilityLabel("Browser Back")
            .disabled(!pane.canBrowserGoBack)
            .opacity(pane.canBrowserGoBack ? 1 : 0.4)

            Button {
                runtime.browserGoForward(surfaceId: surface.surfaceId, paneId: pane.paneId)
            } label: {
                Image(systemName: "chevron.forward")
            }
            .buttonStyle(SurfAceGlassButtonStyle())
            .accessibilityLabel("Browser Forward")
            .disabled(!pane.canBrowserGoForward)
            .opacity(pane.canBrowserGoForward ? 1 : 0.4)

            Button {
                runtime.reloadPane(surfaceId: surface.surfaceId, paneId: pane.paneId)
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(SurfAceGlassButtonStyle())
        }
        .surfAceControlPillChrome()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Browser controls")
    }
}

private struct SurfAceWarningIndicator: View {
    var body: some View {
        Image(systemName: "exclamationmark.triangle.fill")
            .font(.custom(SurfAceChromeFont.regularName, size: 12))
            .foregroundStyle(Color.yellow)
            .frame(minWidth: SurfAcePaneChromeLayout.controlHitSize, minHeight: SurfAcePaneChromeLayout.controlHitSize)
            .padding(.horizontal, 3)
            .background(.black.opacity(0.58), in: Capsule())
            .accessibilityLabel("Drawing restore warning")
    }
}

private struct SurfAceGlassButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        let foregroundColor = surfAceToolbarForegroundColor(for: colorScheme)

        configuration.label
            .font(.custom(SurfAceChromeFont.regularName, size: 12))
            .foregroundStyle(foregroundColor)
            .frame(minWidth: SurfAcePaneChromeLayout.controlVisualSize, minHeight: SurfAcePaneChromeLayout.controlVisualSize)
            .background {
                Capsule()
                    .fill(.regularMaterial)
            }
            .overlay {
                Capsule()
                    .strokeBorder(foregroundColor.opacity(configuration.isPressed ? 0.32 : 0.18), lineWidth: 1)
            }
            .frame(minWidth: SurfAcePaneChromeLayout.controlHitSize, minHeight: SurfAcePaneChromeLayout.controlHitSize)
            .contentShape(Capsule())
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

func surfAceToolbarForegroundColor(for colorScheme: ColorScheme) -> Color {
    colorScheme == .dark ? .white : .black
}

func surfAceToolbarChromeStrokeColor(for colorScheme: ColorScheme) -> Color {
    surfAceToolbarForegroundColor(for: colorScheme).opacity(0.18)
}

private struct SurfAceControlPillChrome: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .padding(4)
            .surfAceGlassBackground(interactive: false)
            .overlay {
                Capsule()
                    .strokeBorder(surfAceToolbarChromeStrokeColor(for: colorScheme), lineWidth: 1)
            }
    }
}

private extension View {
    func surfAceControlPillChrome() -> some View {
        modifier(SurfAceControlPillChrome())
    }

    @ViewBuilder
    func surfAceGlassBackground(interactive: Bool) -> some View {
        #if os(visionOS)
        self.background(.regularMaterial, in: Capsule())
        #else
        if interactive {
            self.background(.regularMaterial, in: Capsule())
        } else {
            self.glassEffect(.regular, in: Capsule())
        }
        #endif
    }
}

private struct SurfAceAnnotationBorder: View {
    let active: Bool
    let pulsing: Bool
    @State private var animatePulse = false

    var body: some View {
        RoundedRectangle(cornerRadius: 0, style: .continuous)
            .strokeBorder(Color.orange.opacity(active ? (pulsing && animatePulse ? 0.42 : 0.95) : 0), lineWidth: 2)
            .animation(.easeInOut(duration: 0.2), value: active)
            .onAppear {
                animatePulse = pulsing
            }
            .onChange(of: pulsing) { _, newValue in
                if newValue {
                    withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) {
                        animatePulse = true
                    }
                } else {
                    animatePulse = false
                }
            }
    }
}

private struct SurfAceKeyboardActiveBorder: View {
    let active: Bool

    var body: some View {
        let edgeColor = Color(red: 0.5, green: 0.5, blue: 0.5).opacity(active ? 0.25 : 0)
        let clearColor = Color(red: 0.5, green: 0.5, blue: 0.5).opacity(0)
        let bandWidth = surfAceKeyboardFocusBandWidth()

        ZStack {
            VStack(spacing: 0) {
                LinearGradient(colors: [edgeColor, clearColor], startPoint: .top, endPoint: .bottom)
                    .frame(height: bandWidth)
                Spacer(minLength: 0)
                LinearGradient(colors: [clearColor, edgeColor], startPoint: .top, endPoint: .bottom)
                    .frame(height: bandWidth)
            }

            HStack(spacing: 0) {
                LinearGradient(colors: [edgeColor, clearColor], startPoint: .leading, endPoint: .trailing)
                    .frame(width: bandWidth)
                Spacer(minLength: 0)
                LinearGradient(colors: [clearColor, edgeColor], startPoint: .leading, endPoint: .trailing)
                    .frame(width: bandWidth)
            }
        }
        .allowsHitTesting(false)
        .animation(.easeOut(duration: 0.12), value: active)
    }
}

private struct SurfAcePaneNumberText: View {
    let paneLabel: String
    let fontSize: CGFloat
    var isPending = false
    var pendingColor: Color? = nil

    var body: some View {
        paneNumberText
    }

    private var paneNumberText: some View {
        Text(paneLabel)
            .font(.custom(SurfAceChromeFont.boldName, size: fontSize))
            .monospacedDigit()
            .tracking(fontSize * SurfAceRajdhaniMetrics.paneNumberTrackingRatio)
            .foregroundStyle(isPending
                ? (pendingColor ?? Color.secondary).opacity(0.65)
                : Color(red: 0.5, green: 0.5, blue: 0.5).opacity(0.3))
    }
}

private struct SurfAcePaneRepresentable: UIViewRepresentable {
    let runtime: SurfAceRuntime
    let surfaceId: String
    let pane: SurfAcePaneModel
    let onInteractionBegan: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(runtime: runtime, surfaceId: surfaceId, paneId: pane.paneId, onInteractionBegan: onInteractionBegan)
    }

    func makeUIView(context: Context) -> SurfAceSurfaceHostView {
        let view = pane.retainedHostView ?? SurfAceSurfaceHostView()
        let preserveDisplay = pane.retainedHostView != nil && view.displays(entry: pane.currentEntry)
        if pane.retainedHostView != nil {
            view.removeFromSuperview()
        }
        pane.retainedHostView = view
        context.coordinator.attach(hostView: view)
        runtime.attachPaneBridge(surfaceId: surfaceId, paneId: pane.paneId,
                                 bridge: context.coordinator, preserveDisplay: preserveDisplay)
        return view
    }

    func updateUIView(_ uiView: SurfAceSurfaceHostView, context: Context) {
        context.coordinator.onInteractionBegan = onInteractionBegan
        context.coordinator.updateBinding(surfaceId: surfaceId, paneId: pane.paneId, hostView: uiView)
    }

    static func dismantleUIView(_ uiView: SurfAceSurfaceHostView, coordinator: Coordinator) {
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject, SurfAcePaneBridging {
        private weak var hostView: SurfAceSurfaceHostView?
        private let runtime: SurfAceRuntime
        private var surfaceId: String
        private var paneId: Int
        var onInteractionBegan: () -> Void

        init(runtime: SurfAceRuntime, surfaceId: String, paneId: Int, onInteractionBegan: @escaping () -> Void) {
            self.runtime = runtime
            self.surfaceId = surfaceId
            self.paneId = paneId
            self.onInteractionBegan = onInteractionBegan
        }

        func attach(hostView: SurfAceSurfaceHostView) {
            self.hostView = hostView
            hostView.onInteractionBegan = { [weak self] in
                guard let self else { return }
                self.onInteractionBegan()
            }
            hostView.onPresentation = { [weak self] contentId, phase, message in
                guard let self else { return }
                self.runtime.noteOutboundPresentation(surfaceId: self.surfaceId, paneId: self.paneId,
                                                      contentId: contentId, phase: phase, message: message)
            }
            hostView.onBrowserVisit = { [weak self] contentId, allow in
                guard let self else { return false }
                return self.runtime.orderOutboundBrowserVisit(surfaceId: self.surfaceId, paneId: self.paneId,
                                                              contentId: contentId, allow: allow)
            }
            hostView.onBrowserVisitCommitted = { [weak self] contentId, url, requiresLiveDocument, isCurrent in
                guard let self else { return }
                self.runtime.commitOutboundBrowserVisit(surfaceId: self.surfaceId, paneId: self.paneId,
                                                        contentId: contentId, url: url,
                                                        requiresLiveDocument: requiresLiveDocument, isCurrent: isCurrent)
            }
            hostView.onBrowserFormReplayUnavailable = { [weak self] in
                guard let self else { return }
                self.runtime.reportBrowserFormReplayUnavailable(surfaceId: self.surfaceId, paneId: self.paneId)
            }
            hostView.onBrowserControlFramesInvalidated = { [weak self] _, tokens in
                guard let self else { return }
                self.runtime.handleBrowserControlFramesInvalidated(tokens: tokens)
            }
            hostView.onPencilContact = { [weak self] in
                guard let self else { return }
                self.runtime.handlePencilContact(surfaceId: self.surfaceId, paneId: self.paneId)
            }
            hostView.onSelectionChanged = { [weak self] text, rect in
                guard let self else { return }
                self.runtime.handleSelectionChanged(surfaceId: self.surfaceId, paneId: self.paneId, text: text, rect: rect)
            }
            hostView.onScrollSettled = { [weak self] viewport, visibleText in
                guard let self else { return }
                self.runtime.handleScrollSettled(surfaceId: self.surfaceId, paneId: self.paneId, viewport: viewport, visibleText: visibleText)
            }
            hostView.onTapEvent = { [weak self] kind, position, nearestContent in
                guard let self else { return }
                self.runtime.handleTapEvent(surfaceId: self.surfaceId, paneId: self.paneId, kind: kind, position: position, nearestContent: nearestContent)
            }
            hostView.onNavigationEvent = { [weak self] url, sentAt in
                guard let self else { return }
                self.runtime.handleNavigationEvent(surfaceId: self.surfaceId, paneId: self.paneId, url: url, sentAt: sentAt)
            }
            hostView.onPDFPageChanged = { [weak self] page, totalPages, pageText in
                guard let self else { return }
                self.runtime.handlePDFPageChanged(
                    surfaceId: self.surfaceId,
                    paneId: self.paneId,
                    page: page,
                    totalPages: totalPages,
                    pageText: pageText
                )
            }
            hostView.onStrokeBatch = { [weak self] strokes, drawingData in
                guard let self else { return }
                self.runtime.handleNewStrokes(
                    surfaceId: self.surfaceId,
                    paneId: self.paneId,
                    strokes: strokes,
                    drawingData: drawingData
                )
            }
            hostView.setBrowserNavigationStateChangeHandler { [weak self] canGoBack, canGoForward in
                Task { @MainActor in
                    guard let self else { return }
                    self.runtime.handleBrowserNavigationStateChanged(
                        surfaceId: self.surfaceId,
                        paneId: self.paneId,
                        canGoBack: canGoBack,
                        canGoForward: canGoForward
                    )
                }
            }
        }

        func updateBinding(surfaceId: String, paneId: Int, hostView: SurfAceSurfaceHostView) {
            guard self.surfaceId != surfaceId || self.paneId != paneId || self.hostView !== hostView else {
                return
            }
            runtime.detachPaneBridge(surfaceId: self.surfaceId, paneId: self.paneId, bridge: self)
            self.surfaceId = surfaceId
            self.paneId = paneId
            attach(hostView: hostView)
            runtime.attachPaneBridge(surfaceId: surfaceId, paneId: paneId, bridge: self)
        }

        func detach() {
            runtime.detachPaneBridge(surfaceId: surfaceId, paneId: paneId, bridge: self)
            hostView = nil
        }

        func render(entry: SurfAcePaneEntry?, restoreViewport: SurfAceViewport?) {
            hostView?.render(entry: entry, restoreViewport: restoreViewport)
        }

        func adoptBrowserEntry(_ entry: SurfAcePaneEntry) -> Bool {
            hostView?.adoptBrowserEntry(entry) ?? false
        }

        func retainBrowserResponses(for entryIDs: Set<String>) {
            hostView?.retainBrowserResponses(for: entryIDs)
        }

        func reloadBrowserURL() {
            hostView?.reloadBrowserURL()
        }

        func observeBrowserPresentation(contentId: String) {
            hostView?.observeBrowserPresentation(contentId: contentId)
        }

        func renderBrowserURL(entry: SurfAcePaneEntry) async -> SurfAceBrowserNavigationResult {
            guard let hostView else {
                return SurfAceBrowserNavigationResult(errorMessage: "pane bridge is detached", status: "failed", url: entry.url ?? "")
            }
            return await hostView.renderBrowserURL(entry: entry)
        }

        func setContentScale(_ scale: CGFloat) {
            hostView?.setContentScale(scale)
        }

        func setInteraction(annotationMode: Bool, fingerDrawEnabled: Bool) {
            hostView?.setInteraction(annotationMode: annotationMode, fingerDrawEnabled: fingerDrawEnabled)
        }

        func restoreDrawing(from drawingData: Data, strokes: [SurfAceStroke]) -> Bool {
            hostView?.restoreDrawing(from: drawingData, strokes: strokes) ?? drawingData.isEmpty
        }

        func restoreDrawingStrokes(_ strokes: [SurfAceStroke]) -> Bool {
            hostView?.restoreDrawingStrokes(strokes) ?? strokes.isEmpty
        }

        func setAnnotationBackground(_ image: Data?) {
            hostView?.setAnnotationBackground(image)
        }

        func captureDrawingData() -> Data {
            hostView?.captureDrawingData() ?? Data()
        }

        func captureStrokes() -> [SurfAceStroke] {
            hostView?.captureStrokes() ?? []
        }

        func fetchSnapshot() async -> SurfAceSurfaceSnapshot? {
            await hostView?.fetchSnapshot()
        }

        func fetchAnnotationBackgroundSnapshot() async -> SurfAceSurfaceSnapshot? {
            await hostView?.fetchAnnotationBackgroundSnapshot()
        }

        func fetchSnapshotMetadata() async -> SurfAceSurfaceSnapshot? {
            await hostView?.fetchSnapshotMetadata()
        }

        func applyHTMLPatch(_ patch: SurfAceFramePatchRequest) async -> SurfAceHTMLPatchResult {
            await hostView?.applyHTMLPatch(patch) ?? .failed("pane renderer unavailable")
        }

        func removeDrawingStrokeIDs(_ strokeIDs: [String]) {
            hostView?.removeDrawingStrokeIDs(strokeIDs)
        }

        func clearDrawings() {
            hostView?.clearDrawings()
        }
    }
}

@MainActor
final class SurfAceSceneProbeController: UIViewController {
    var onConnect: (@Sendable (String, UIScene) -> Void)?
    private var connectedSceneKey: String?

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        resolveSceneKeyIfNeeded()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        resolveSceneKeyIfNeeded()
    }

    private func resolveSceneKeyIfNeeded() {
        guard connectedSceneKey == nil,
              let scene = view.window?.windowScene else {
            return
        }
        let sceneKey = scene.session.persistentIdentifier
        connectedSceneKey = sceneKey
        SurfAceSceneActivation.log(
            event: "scene_probe_connect",
            fields: [
                ("scene_key", sceneKey),
                ("activation_state", "\(scene.activationState.rawValue)")
            ]
        )
        onConnect?(sceneKey, scene)
    }
}

private struct SurfAceSceneProbeRepresentable: UIViewControllerRepresentable {
    let onConnect: @Sendable (String, UIScene) -> Void

    func makeUIViewController(context: Context) -> SurfAceSceneProbeController {
        let controller = SurfAceSceneProbeController()
        controller.view.isHidden = true
        controller.onConnect = onConnect
        return controller
    }

    func updateUIViewController(_ uiViewController: SurfAceSceneProbeController, context: Context) {
        uiViewController.onConnect = onConnect
    }
}

@MainActor
private final class SurfAceWeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

@MainActor
private final class SurfAceAnnotationCanvasView: PKCanvasView {
    var annotationMode = false
    var fingerDrawEnabled = false
    var onPencilContact: (() -> Void)?
    var onFingerStroke: ((PKStroke) -> Void)?
    private var activeFingerTouch: UITouch?
    private var activeFingerStartTime: TimeInterval = 0
    private var activeFingerPoints: [PKStrokePoint] = []

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard super.point(inside: point, with: event) else {
            return false
        }
        if annotationMode {
            return true
        }
        return event?.allTouches?.contains { $0.type == .pencil } == true
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        if touches.contains(where: { $0.type == .pencil }) {
            onPencilContact?()
        }
        if beginFingerStrokeIfNeeded(touches) {
            return
        }
        super.touchesBegan(touches, with: event)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if appendFingerStrokePointIfNeeded(touches) {
            return
        }
        super.touchesMoved(touches, with: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        if finishFingerStrokeIfNeeded(touches) {
            return
        }
        super.touchesEnded(touches, with: event)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        if cancelFingerStrokeIfNeeded(touches) {
            return
        }
        super.touchesCancelled(touches, with: event)
    }

    private func beginFingerStrokeIfNeeded(_ touches: Set<UITouch>) -> Bool {
        guard annotationMode, fingerDrawEnabled, activeFingerTouch == nil,
              let touch = touches.first(where: { $0.type == .direct }) else {
            return false
        }
        activeFingerTouch = touch
        activeFingerStartTime = touch.timestamp
        activeFingerPoints = [strokePoint(for: touch)]
        return true
    }

    private func appendFingerStrokePointIfNeeded(_ touches: Set<UITouch>) -> Bool {
        guard let activeFingerTouch,
              touches.contains(where: { $0 === activeFingerTouch }) else {
            return false
        }
        activeFingerPoints.append(strokePoint(for: activeFingerTouch))
        return true
    }

    private func finishFingerStrokeIfNeeded(_ touches: Set<UITouch>) -> Bool {
        guard let activeFingerTouch,
              touches.contains(where: { $0 === activeFingerTouch }) else {
            return false
        }
        activeFingerPoints.append(strokePoint(for: activeFingerTouch))
        let points = activeFingerPoints
        resetFingerStroke()
        guard points.count >= 2 else {
            return true
        }
        onFingerStroke?(
            PKStroke(
                ink: PKInk(.pen, color: .systemOrange),
                path: PKStrokePath(controlPoints: points, creationDate: Date())
            )
        )
        return true
    }

    private func cancelFingerStrokeIfNeeded(_ touches: Set<UITouch>) -> Bool {
        guard let activeFingerTouch,
              touches.contains(where: { $0 === activeFingerTouch }) else {
            return false
        }
        resetFingerStroke()
        return true
    }

    private func resetFingerStroke() {
        activeFingerTouch = nil
        activeFingerStartTime = 0
        activeFingerPoints = []
    }

    private func strokePoint(for touch: UITouch) -> PKStrokePoint {
        let location = touch.location(in: self)
        return PKStrokePoint(
            location: location,
            timeOffset: max(0, touch.timestamp - activeFingerStartTime),
            size: CGSize(width: 4, height: 4),
            opacity: 1,
            force: max(1, touch.force),
            azimuth: 0,
            altitude: .pi / 2
        )
    }
}

@MainActor
private final class SurfAcePencilContactGestureRecognizer: UIGestureRecognizer {
    var onPencilContact: (() -> Void)?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        allowedTouchTypes = [NSNumber(value: UITouch.TouchType.pencil.rawValue)]
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        if touches.contains(where: { $0.type == .pencil }) {
            onPencilContact?()
        }
        state = .failed
    }
}

enum SurfAceExternalBrowserURL {
    static func resolve(_ rawURL: String, relativeTo baseURL: URL? = nil) -> URL? {
        guard let resolved = URL(string: rawURL, relativeTo: baseURL)?.absoluteURL,
              let scheme = resolved.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = resolved.host, !host.isEmpty else {
            return nil
        }
        return resolved
    }
}

@MainActor
final class SurfAceSurfaceHostView: UIView, PKCanvasViewDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    var onInteractionBegan: (() -> Void)?
    var onPencilContact: (() -> Void)?
    var onSelectionChanged: ((String, CGRect?) -> Void)?
    var onScrollSettled: ((SurfAceViewport, String) -> Void)?
    var onTapEvent: ((String, SurfAcePoint, String) -> Void)?
    var onNavigationEvent: ((String, Int64) -> Void)?
    var onPDFPageChanged: ((Int, Int, String?) -> Void)?
    var onStrokeBatch: (([SurfAceStroke], Data) -> Void)?
    var onBrowserNavigationStateChanged: ((_ canGoBack: Bool, _ canGoForward: Bool) -> Void)?
    var onPresentation: ((String, String, String?) -> Void)?
    var onBrowserVisit: ((String, @escaping @MainActor (Bool) -> Void) -> Bool)?
    var onBrowserVisitCommitted: ((String, URL, Bool, @escaping @MainActor () -> Bool) -> Void)?
    var onBrowserFormReplayUnavailable: (() -> Void)?
    var onBrowserControlFramesInvalidated: ((WKWebView, [String]) -> Void)?

    let browserControlRegistry = SurfAceBrowserWebViewRegistry()

    private struct TrackedStroke {
        let strokeId: String
        var stroke: PKStroke
        var signature: String
    }

    private let selectionMessageName = "surfAceSelection"
    private let scrollMessageName = "surfAceScroll"
    private let tapMessageName = "surfAceTap"
    private let navigationMessageName = "surfAceNavigation"
    private let focusMessageName = "surfAceFocus"

    private struct BrowserResponse {
        let view: WKWebView
        let navigation: WKNavigation
    }

    private lazy var webView = makeWebView()
    private var browserResponses: [String: BrowserResponse] = [:]
    private let browserResponseUnavailable = UILabel()
    private weak var sessionStorageSeedView: WKWebView?
    private var transferringBrowserContext = false
    private static let restoreSessionStorage = """
        if (location.origin === snapshot.origin) {
            Storage.prototype.clear.call(sessionStorage);
            for (const [key, value] of Object.entries(snapshot.values)) {
                Storage.prototype.setItem.call(sessionStorage, key, value);
            }
        }
        """
    private let pdfView = PDFView()
    private let canvasView = SurfAceAnnotationCanvasView()
    private let annotationBackground = UIImageView()
    private let pencilContactRecognizer = SurfAcePencilContactGestureRecognizer()
    private var currentEntry: SurfAcePaneEntry?
    private var pdfPresentationFailed = false
    private var presentationLoad: WKNavigation?
    private var presentationFragment: String?
    private var authorizedVisitContentId: String?
    private var authorizedVisitRequiresLiveDocument = false
    private var browserVisit: WKNavigation?
    private var paintedWebNavigation: WKNavigation?
    private var failedWebNavigation: WKNavigation?
    private var presentationGeneration = 0

    private var pendingBrowserVisit: Bool { authorizedVisitContentId != nil }
    private var pendingBrowserNavigation: CheckedContinuation<SurfAceBrowserNavigationResult, Never>?
    private var pendingBrowserNavigationLoad: WKNavigation?
    private var pendingBrowserNavigationURL: String?
    private var annotationMode = false
    private var fingerDrawEnabled = false
    private var trackedStrokes: [TrackedStroke] = []
    private var isApplyingProgrammaticDrawingChange = false
    private var pendingViewportRestore: SurfAceViewport?
    private var pendingHTMLRenderActive = false
    private var pendingHTMLRenderContinuations: [CheckedContinuation<Void, Never>] = []
    private var contentScale: CGFloat = 1
    private var lastCanvasBounds: CGRect = .zero
    private var lastViewport = SurfAceViewport(
        scrollOffset: SurfAcePoint(x: 0, y: 0),
        visibleRect: SurfAceRect(x: 0, y: 0, width: 1, height: 1),
        contentSize: SurfAceSize(width: 1, height: 1),
        zoomLevel: 1
    )
    private var lastVisibleText = ""
    private var lastSelection: SurfAceSelection?
    private var browserNavigationObservers: [NSKeyValueObservation] = []
    private var lastReportedBrowserCanGoBack = false
    private var lastReportedBrowserCanGoForward = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        setupViewHierarchy()
        setupPDFTracking()
        setupInteractionTracking()
        setupBrowserNavigationObservers()
        render(entry: nil, restoreViewport: nil)
    }

    private func makeWebView(sessionStorage: String? = nil) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        configureWebView(webView)
        setupScripts(for: webView)
        if let sessionStorage, let literal = try? JSONEncoder().encode(sessionStorage) {
            let source = "(() => { const snapshot = JSON.parse(\(String(decoding: literal, as: UTF8.self)));\n\(Self.restoreSessionStorage) })();"
            webView.configuration.userContentController.addUserScript(WKUserScript(
                source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
            sessionStorageSeedView = webView
        }
        return webView
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layoutWebViewport()
        preserveDrawingAlignmentAfterCanvasResize()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    func displays(entry: SurfAcePaneEntry) -> Bool {
        let visibleEntry = surfAceEntryIsVisibleEmpty(entry) ? nil : entry
        return currentEntry?.contentId == visibleEntry?.contentId
            && currentEntry?.revision == visibleEntry?.revision
            && currentEntry?.contentType == visibleEntry?.contentType
    }

    func render(entry: SurfAcePaneEntry?, restoreViewport: SurfAceViewport?) {
        let response = entry?.contentId.flatMap { browserResponses[$0] }
        let preservesActiveResponse = browserResponses.values.contains { $0.view === webView }
        let sourceAvailable = !webView.isHidden || transferringBrowserContext
        resetWebPresentation(stopLoading: !preservesActiveResponse || pendingBrowserVisit)
        currentEntry = entry
        let replacesView = response.map { $0.view !== webView } ?? preservesActiveResponse
        guard replacesView, entry?.url != nil, sourceAvailable else {
            if let response { mountWebView(response.view) }
            else if preservesActiveResponse { mountWebView(makeWebView()) }
            renderPrepared(entry: entry, restoreViewport: restoreViewport, response: response)
            return
        }
        let generation = presentationGeneration
        let source = webView
        transferringBrowserContext = true
        source.isHidden = true
        // The requested history URL can redirect. Match the origins of the actual documents.
        Task { @MainActor [weak self] in
            guard let self, self.presentationGeneration == generation else { return }
            let storage = try? await source.callAsyncJavaScript("""
                if (location.origin === 'null') return null;
                return JSON.stringify({origin: location.origin, values: Object.fromEntries(Object.entries(sessionStorage))});
                """, contentWorld: .defaultClient) as? String
            guard self.presentationGeneration == generation else { return }
            if let response, let storage, self.browserResponses[entry?.contentId ?? ""]?.view === response.view {
                _ = try? await response.view.callAsyncJavaScript("""
                    const snapshot = JSON.parse(storage);
                    \(Self.restoreSessionStorage)
                    """, arguments: ["storage": storage], contentWorld: .defaultClient)
            }
            guard self.presentationGeneration == generation else { return }
            let retained = entry?.contentId.flatMap { self.browserResponses[$0] }
            self.mountWebView(retained?.view ?? self.makeWebView(sessionStorage: storage))
            self.transferringBrowserContext = false
            self.renderPrepared(entry: entry, restoreViewport: restoreViewport, response: retained)
        }
    }

    private func renderPrepared(entry: SurfAcePaneEntry?, restoreViewport: SurfAceViewport?, response: BrowserResponse?) {
        pdfPresentationFailed = false
        finishPendingBrowserNavigation(
            status: "failed",
            errorMessage: "browser_url navigation was superseded",
            url: pendingBrowserNavigationURL
        )
        currentEntry = entry
        applyWebCanvas()
        layoutWebViewport()
        reportBrowserNavigationStateIfNeeded()
        pendingViewportRestore = nil
        let html: String
        let baseURL: URL?

        if let entry {
            switch entry.payload {
            case .html(let rawHTML, let suppliedBaseURL):
                html = rawHTML
                baseURL = suppliedBaseURL.flatMap(URL.init(string:))
                pendingViewportRestore = restoreViewport
                beginPendingHTMLRender()
                showWebView()
            case .image(let data, let mediaType, let alt):
                beginPendingHTMLRender()
                html = imageHTML(data: data, mediaType: mediaType, alt: alt)
                baseURL = nil
                showWebView()
            case .pdf(let data):
                finishPendingHTMLRender()
                renderPDF(Data(base64Encoded: data, options: [.ignoreUnknownCharacters]).flatMap(PDFDocument.init(data:)))
                applyCurrentInteractionState()
                return
            case .localFile(let type, let name, let mediaType):
                let file = surfAceLocalContentFile(name)
                switch type {
                case .pdf:
                    finishPendingHTMLRender()
                    renderPDF(PDFDocument(url: file))
                    applyCurrentInteractionState()
                    return
                case .html:
                    beginPendingHTMLRender()
                    pendingViewportRestore = restoreViewport
                    showWebView()
                    presentationLoad = webView.loadFileURL(file, allowingReadAccessTo: file)
                    applyCurrentInteractionState()
                    return
                case .image:
                    let data = (try? Data(contentsOf: file, options: .mappedIfSafe)) ?? Data()
                    html = imageHTML(data: data.base64EncodedString(), mediaType: mediaType, alt: entry.title)
                case .video:
                    beginPendingHTMLRender()
                    showWebView()
                    presentationLoad = webView.loadFileURL(file, allowingReadAccessTo: file)
                    applyCurrentInteractionState()
                    return
                case .markdown:
                    html = markdownHTML((try? String(contentsOf: file, encoding: .utf8)) ?? "")
                default:
                    html = placeholderHTML(title: "Content unavailable", detail: "This file could not be displayed.")
                }
                beginPendingHTMLRender()
                baseURL = nil
                showWebView()
            case .terminal(let lines, _):
                beginPendingHTMLRender()
                html = terminalHTML(lines: lines)
                baseURL = nil
                showWebView()
            case .markdown(let markdown):
                beginPendingHTMLRender()
                html = markdownHTML(markdown)
                baseURL = nil
                showWebView()
            case .video(let url):
                beginPendingHTMLRender()
                html = videoHTML(url: url)
                baseURL = nil
                showWebView()
            case .some(.canvas):
                beginPendingHTMLRender()
                html = placeholderHTML(title: "Canvas", detail: "No preview is available for this pane.")
                baseURL = nil
                showWebView()
            case .browserURL(let url, _, _):
                if entry.requiresLiveBrowserDocument == true {
                    if let response {
                        showWebView()
                        reportWebLoad(response.navigation)
                    } else {
                        webView.isHidden = true
                        pdfView.isHidden = true
                        browserResponseUnavailable.isHidden = false
                        if let contentId = entry.contentId {
                            onPresentation?(contentId, "failed", browserResponseUnavailable.text)
                        }
                    }
                    applyCurrentInteractionState()
                    return
                }
                beginPendingHTMLRender()
                pendingViewportRestore = restoreViewport
                guard let requestURL = URL(string: url) else {
                    html = placeholderHTML(title: "Browser URL", detail: "Invalid URL.")
                    baseURL = nil
                    showWebView()
                    break
                }
                showWebView()
                // A restored entry may share the current document URL. Load its
                // document first so WebKit cannot satisfy the request by scrolling.
                var documentURL = requestURL
                if isFragmentNavigation(from: webView.url, to: requestURL),
                   var components = URLComponents(url: requestURL, resolvingAgainstBaseURL: true) {
                    let fragment = components.percentEncodedFragment
                    components.fragment = nil
                    if let url = components.url {
                        documentURL = url
                        presentationFragment = fragment
                    }
                }
                presentationLoad = webView.load(URLRequest(url: documentURL))
                applyCurrentInteractionState()
                return
            case nil:
#if os(visionOS)
                showEmptyPane()
                applyCurrentInteractionState()
                return
#else
                beginPendingHTMLRender()
                html = standbyHTML()
                baseURL = nil
                showWebView()
#endif
            }
        } else {
#if os(visionOS)
            showEmptyPane()
            applyCurrentInteractionState()
            return
#else
            beginPendingHTMLRender()
            html = standbyHTML()
            baseURL = nil
            showWebView()
#endif
        }

        presentationLoad = webView.loadHTMLString(html, baseURL: baseURL)
        applyCurrentInteractionState()
    }

    func adoptBrowserEntry(_ entry: SurfAcePaneEntry) -> Bool {
        guard let visit = browserVisit, paintedWebNavigation === visit,
              webView.url?.absoluteString == entry.url else { return false }
        currentEntry = entry
        if entry.requiresLiveBrowserDocument == true, let contentId = entry.contentId {
            browserResponses[contentId] = BrowserResponse(view: webView, navigation: visit)
        }
        authorizedVisitContentId = nil
        applyWebCanvas()
        applyCurrentInteractionState()
        return true
    }

    func retainBrowserResponses(for entryIDs: Set<String>) {
        browserResponses = browserResponses.filter { entryIDs.contains($0.key) }
    }

    private func mountWebView(_ replacement: WKWebView) {
        guard replacement !== webView else { return }
        webView.removeFromSuperview()
        webView = replacement
        insertSubview(webView, at: 0)
        setupBrowserNavigationObservers()
    }

    func renderBrowserURL(entry: SurfAcePaneEntry) async -> SurfAceBrowserNavigationResult {
        resetWebPresentation()
        pdfPresentationFailed = false
        finishPendingBrowserNavigation(
            status: "failed",
            errorMessage: "browser_url navigation was superseded",
            url: pendingBrowserNavigationURL
        )
        return await withCheckedContinuation { continuation in
            currentEntry = entry
            applyWebCanvas()
            reportBrowserNavigationStateIfNeeded()
            pendingViewportRestore = nil
            pendingBrowserNavigation = continuation
            pendingBrowserNavigationURL = entry.url
            guard case .browserURL(let url, _, _) = entry.payload,
                  let requestURL = URL(string: url) else {
                finishPendingBrowserNavigation(status: "failed", errorMessage: "Invalid URL.", url: entry.url)
                return
            }
            finishPendingHTMLRender()
            showWebView()
            let navigation = webView.load(URLRequest(url: requestURL))
            presentationLoad = navigation
            pendingBrowserNavigationLoad = navigation
            applyCurrentInteractionState()
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                self?.finishPendingBrowserNavigation(
                    status: "started_unverified",
                    errorMessage: "browser_url navigation was not verified before timeout",
                    navigation: navigation,
                    url: self?.pendingBrowserNavigationURL
                )
            }
        }
    }

    func reloadBrowserURL() {
        guard let entry = currentEntry, !webView.isHidden else { return }
        render(entry: entry, restoreViewport: lastViewport)
    }

    func browserGoBack() {
        guard webView.canGoBack else { return }
        webView.goBack()
    }

    func browserGoForward() {
        guard webView.canGoForward else { return }
        webView.goForward()
    }

    var isBrowserControlAvailable: Bool {
        !webView.isHidden && browserResponseUnavailable.isHidden && !pdfPresentationFailed && !transferringBrowserContext
    }

    var activeBrowserWebView: WKWebView? {
        isBrowserControlAvailable ? webView : nil
    }

    var currentBrowserDocumentId: String? {
        guard isBrowserControlAvailable else { return nil }
        return browserControlRegistry.mainFrameToken(for: webView)
    }

    var currentBrowserPresentationScale: CGFloat {
        webPresentationScale
    }

    var currentBrowserCanGoBack: Bool {
        !webView.isHidden && webView.canGoBack
    }

    var currentBrowserCanGoForward: Bool {
        !webView.isHidden && webView.canGoForward
    }

    var currentBrowserURL: String {
        webView.url?.absoluteString ?? currentEntry?.url ?? ""
    }

    var currentBrowserTitle: String {
        webView.title ?? currentEntry?.title ?? ""
    }

    var currentBrowserIsLoading: Bool {
        webView.isLoading || pendingHTMLRenderActive
    }

    var currentBrowserScrollOffset: CGPoint? {
        guard !webView.isHidden else { return nil }
        let scrollView = webView.scrollView
        let scale = max(scrollView.zoomScale, 0.01) * max(webView.pageZoom, 0.01)
        return CGPoint(
            x: max(0, scrollView.contentOffset.x) / scale,
            y: max(0, scrollView.contentOffset.y) / scale
        )
    }

    func scrollBrowserPage(byViewportDelta delta: CGPoint) {
        guard !webView.isHidden else { return }
        let scrollView = webView.scrollView
        let presentationScale = max(webPresentationScale, 0.01)
        let scaledDX = delta.x / presentationScale
        let scaledDY = delta.y / presentationScale
        let minX = -scrollView.adjustedContentInset.left
        let minY = -scrollView.adjustedContentInset.top
        let maxX = max(minX, scrollView.contentSize.width - scrollView.bounds.width + scrollView.adjustedContentInset.right)
        let maxY = max(minY, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let nextX = min(max(scrollView.contentOffset.x + scaledDX, minX), maxX)
        let nextY = min(max(scrollView.contentOffset.y + scaledDY, minY), maxY)
        scrollView.setContentOffset(CGPoint(x: nextX, y: nextY), animated: false)
    }

    func setBrowserNavigationStateChangeHandler(_ handler: ((_ canGoBack: Bool, _ canGoForward: Bool) -> Void)?) {
        onBrowserNavigationStateChanged = handler
        reportBrowserNavigationStateIfNeeded(force: true)
    }

    private func setupBrowserNavigationObservers() {
        browserNavigationObservers.forEach { $0.invalidate() }
        browserNavigationObservers = [
            webView.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
                Task { @MainActor in self?.reportBrowserNavigationStateIfNeeded() }
            },
            webView.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
                Task { @MainActor in self?.reportBrowserNavigationStateIfNeeded() }
            },
        ]
        reportBrowserNavigationStateIfNeeded(force: true)
    }

    private func reportBrowserNavigationStateIfNeeded(force: Bool = false) {
        let isBrowserURL: Bool = {
            guard case .browserURL = currentEntry?.payload else { return false }
            return true
        }()
        let canGoBack = isBrowserURL && webView.canGoBack
        let canGoForward = isBrowserURL && webView.canGoForward
        guard force || canGoBack != lastReportedBrowserCanGoBack || canGoForward != lastReportedBrowserCanGoForward else {
            return
        }
        lastReportedBrowserCanGoBack = canGoBack
        lastReportedBrowserCanGoForward = canGoForward
        onBrowserNavigationStateChanged?(canGoBack, canGoForward)
    }

    func setInteraction(annotationMode: Bool, fingerDrawEnabled: Bool) {
        self.annotationMode = annotationMode
        self.fingerDrawEnabled = fingerDrawEnabled
        applyCurrentInteractionState()
    }

    func setContentScale(_ scale: CGFloat) {
        contentScale = max(0.5, min(scale, 2))
        layoutWebViewport()
        applyCurrentContentScale()
    }

    func restoreDrawing(from drawingData: Data, strokes: [SurfAceStroke]) -> Bool {
        isApplyingProgrammaticDrawingChange = true
        defer { isApplyingProgrammaticDrawingChange = false }

        guard !drawingData.isEmpty else {
            canvasView.drawing = PKDrawing()
            trackedStrokes = []
            return true
        }
        guard let drawing = try? PKDrawing(data: drawingData) else {
            canvasView.drawing = PKDrawing()
            trackedStrokes = []
            return false
        }

        canvasView.drawing = drawing
        trackedStrokes = zip(drawing.strokes, strokes).map { stroke, serialized in
            TrackedStroke(strokeId: serialized.strokeId, stroke: stroke, signature: strokeSignature(stroke))
        }
        return true
    }

    func restoreDrawingStrokes(_ strokes: [SurfAceStroke]) -> Bool {
        isApplyingProgrammaticDrawingChange = true
        defer { isApplyingProgrammaticDrawingChange = false }

        guard !strokes.isEmpty else {
            canvasView.drawing = PKDrawing()
            trackedStrokes = []
            return true
        }

        let creationDate = Date()
        let pkStrokes = strokes.map { serialized in
            let firstTimestamp = serialized.points.first?.timestamp ?? 0
            let controlPoints = serialized.points.map { point in
                PKStrokePoint(
                    location: CGPoint(x: point.x, y: point.y),
                    timeOffset: TimeInterval(point.timestamp - firstTimestamp) / 1000.0,
                    size: CGSize(width: 4, height: 4),
                    opacity: 1,
                    force: CGFloat(point.pressure ?? 1),
                    azimuth: 0,
                    altitude: .pi / 2
                )
            }
            return PKStroke(
                ink: PKInk(.pen, color: .systemOrange),
                path: PKStrokePath(controlPoints: controlPoints, creationDate: creationDate)
            )
        }
        canvasView.drawing = PKDrawing(strokes: pkStrokes)
        trackedStrokes = zip(pkStrokes, strokes).map { stroke, serialized in
            TrackedStroke(strokeId: serialized.strokeId, stroke: stroke, signature: strokeSignature(stroke))
        }
        return true
    }

    func captureDrawingData() -> Data {
        canvasView.drawing.dataRepresentation()
    }

    func captureStrokes() -> [SurfAceStroke] {
        _ = syncTrackedStrokes(with: canvasView.drawing.strokes, emitChanges: false)
        return trackedStrokes.map { serializeStroke($0.stroke, strokeId: $0.strokeId) }
    }

    func fetchSnapshot() async -> SurfAceSurfaceSnapshot? {
        await fetchPresentationSnapshot(includeCanvas: true)
    }

    func fetchAnnotationBackgroundSnapshot() async -> SurfAceSurfaceSnapshot? {
        await fetchPresentationSnapshot(includeCanvas: false)
    }

    private func fetchPresentationSnapshot(includeCanvas: Bool) async -> SurfAceSurfaceSnapshot? {
        guard canCapturePresentation else { return nil }
        if currentEntry == nil {
            guard let image = captureEmptyPane(includeCanvas: includeCanvas) else { return nil }
            return SurfAceSurfaceSnapshot(viewport: lastViewport, selection: lastSelection, imageBase64: image)
        }
        guard webView.isHidden || paintedWebNavigation != nil else { return nil }
        let generation = presentationGeneration
        let navigation = paintedWebNavigation
        let frame = bounds
        let webFrame = webView.frame
        let page = pdfView.currentPage
        let pageRect = page.map { pdfView.convert($0.bounds(for: pdfView.displayBox), from: $0) }
        let metadata = await fetchSnapshotMetadata()
        guard let imageBase64 = await capturePresentation(includeCanvas: includeCanvas),
              generation == presentationGeneration, navigation === paintedWebNavigation,
              bounds == frame, webView.frame == webFrame,
              page === pdfView.currentPage,
              pageRect == page.map({ pdfView.convert($0.bounds(for: pdfView.displayBox), from: $0) }) else { return nil }
        return SurfAceSurfaceSnapshot(viewport: metadata.viewport, selection: metadata.selection,
                                      imageBase64: imageBase64)
    }

    func fetchSnapshotMetadata() async -> SurfAceSurfaceSnapshot {
        await waitForPendingHTMLRenderIfNeeded()

        switch currentEntry?.payload {
        case .html, .markdown, .image, .terminal, .browserURL, .video, .canvas, .localFile(.html, _, _),
             .localFile(.image, _, _), .localFile(.markdown, _, _), .localFile(.video, _, _):
            await refreshWebViewportFromDocument()
        case .pdf, .localFile(.pdf, _, _):
            lastViewport = pdfViewport()
            lastSelection = nil
        case .localFile, nil:
            break
        }

        return SurfAceSurfaceSnapshot(
            viewport: lastViewport,
            selection: lastSelection,
            imageBase64: nil
        )
    }

    func fetchScrollMetadataForTesting() async -> SurfAceSurfaceSnapshot? {
        guard let payload = await evaluateScrollPayload() else { return nil }
        return SurfAceSurfaceSnapshot(viewport: payload.viewport, selection: payload.selection, imageBase64: nil)
    }

    var hasPendingWebContentRenderForTesting: Bool {
        pendingHTMLRenderActive
    }

    func applyHTMLPatch(_ patch: SurfAceFramePatchRequest) async -> SurfAceHTMLPatchResult {
        let supportedActions: Set<String> = ["replace_inner", "replace_outer", "insert_before", "insert_after", "remove"]
        guard supportedActions.contains(patch.action) else {
            return .invalidAction
        }
        if patch.action != "remove", patch.html == nil {
            return .failed("Patch html is required for action \(patch.action)")
        }

        let payload: [String: Any?] = [
            "selector": patch.selector,
            "action": patch.action,
            "html": patch.html,
        ]
        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload.compactMapValues { $0 }),
              let bodyJSON = String(data: bodyData, encoding: .utf8) else {
            return .failed("Patch payload serialization failed")
        }

        let script = """
        (function() {
          const patch = \(bodyJSON);
          const target = document.querySelector(patch.selector);
          if (!target) { return JSON.stringify({ ok: false, reason: "selector_not_found" }); }
          const html = patch.html || "";
          switch (patch.action) {
            case "replace_inner": target.innerHTML = html; break;
            case "replace_outer": target.outerHTML = html; break;
            case "insert_before": target.insertAdjacentHTML("beforebegin", html); break;
            case "insert_after": target.insertAdjacentHTML("afterend", html); break;
            case "remove": target.remove(); break;
            default: return JSON.stringify({ ok: false, reason: "invalid_action" });
          }
          return JSON.stringify({ ok: true, html: document.documentElement.outerHTML });
        })();
        """

        guard let result = await evaluateJSONObject(script),
              let ok = result["ok"] as? Bool else {
            return .failed("Patch evaluation failed")
        }

        guard ok else {
            switch result["reason"] as? String {
            case "selector_not_found":
                return .selectorNotFound
            case "invalid_action":
                return .invalidAction
            default:
                return .failed("Patch rejected by renderer")
            }
        }

        guard let updatedHTML = result["html"] as? String else {
            return .failed("Updated html unavailable")
        }
        return .success(updatedHTML: updatedHTML)
    }

    func removeDrawingStrokeIDs(_ strokeIDs: [String]) {
        let removeSet = Set(strokeIDs)
        let remaining = trackedStrokes.filter { !removeSet.contains($0.strokeId) }
        trackedStrokes = remaining
        applyDrawing(strokes: remaining.map(\.stroke))
    }

    func clearDrawings() {
        trackedStrokes.removeAll()
        applyDrawing(strokes: [])
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == SurfAceBrowserControl.messageHandlerName {
            if SurfAceFeatureFlags.browserControlEnabled {
                browserControlRegistry.handleScriptMessage(
                    message,
                    onFramesInvalidated: onBrowserControlFramesInvalidated
                )
            }
            return
        }
        guard message.webView === webView, !transferringBrowserContext,
              let body = message.body as? [String: Any] else { return }
        onInteractionBegan?()

        switch message.name {
        case selectionMessageName:
            if let text = body["text"] as? String,
               let rect = parseRect(body["viewBoundingRect"] as? [String: Any]) {
                let presentedRect = webView.convert(rect, to: self)
                let selection = SurfAceSelection.text(text, boundingRect: presentedRect.surfAceRect)
                lastSelection = selection
                onSelectionChanged?(text, presentedRect)
            }
        case scrollMessageName:
            guard let viewport = parseViewport(body["viewport"] as? [String: Any]) else { return }
            let visibleText = (body["visibleText"] as? String) ?? ""
            lastViewport = viewport
            lastVisibleText = visibleText
            onScrollSettled?(viewport, visibleText)
        case tapMessageName:
            guard let position = parsePoint(body["viewPosition"] as? [String: Any]) else { return }
            let nearestContent = (body["nearestContent"] as? String) ?? ""
            let kind = (body["kind"] as? String) == "long_press" ? "long_press" : "tap"
            let presentedPosition = webView.convert(position, to: self)
            onTapEvent?(kind, SurfAcePoint(x: Double(presentedPosition.x), y: Double(presentedPosition.y)), nearestContent)
        case navigationMessageName:
            guard let url = body["url"] as? String, !url.isEmpty else { return }
            let sentAt = parseInt64(body["sentAt"]) ?? Int64(Date().timeIntervalSince1970 * 1000)
            onNavigationEvent?(url, sentAt)
        case focusMessageName:
            onInteractionBegan?()
        default:
            break
        }
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        // Programmatic updates reconcile stroke IDs at the call site. In particular,
        // a finger stroke still needs to be reported by handleFingerStroke.
        guard !isApplyingProgrammaticDrawingChange else { return }
        let changed = syncTrackedStrokes(with: canvasView.drawing.strokes, emitChanges: true)
        guard !changed.isEmpty else { return }
        onInteractionBegan?()
        onStrokeBatch?(changed, canvasView.drawing.dataRepresentation())
    }

    private func configureWebView(_ webView: WKWebView) {
        webView.translatesAutoresizingMaskIntoConstraints = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // The pane has already resolved its content viewport; safe-area insets
        // must not subtract a second band from the edge-pinned WebKit view.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 26.0, visionOS 26.0, *) {
            // Pane chrome is outside this viewport; native scroll-edge fades
            // would otherwise obscure content in its safe-area bands.
            webView.scrollView.topEdgeEffect.isHidden = true
            webView.scrollView.bottomEdgeEffect.isHidden = true
            webView.scrollView.leftEdgeEffect.isHidden = true
            webView.scrollView.rightEdgeEffect.isHidden = true
        }
        #if !os(visionOS)
        webView.scrollView.keyboardDismissMode = .onDrag
        #endif
    }

    private func setupViewHierarchy() {
#if os(visionOS)
        backgroundColor = .clear
#else
        backgroundColor = .black
#endif

        pdfView.translatesAutoresizingMaskIntoConstraints = false
        pdfView.backgroundColor = .black
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.usePageViewController(false)

        canvasView.translatesAutoresizingMaskIntoConstraints = false
        canvasView.backgroundColor = .clear
        canvasView.isOpaque = false
        canvasView.delegate = self
        canvasView.onPencilContact = { [weak self] in
            self?.onPencilContact?()
        }
        canvasView.onFingerStroke = { [weak self] stroke in
            self?.handleFingerStroke(stroke)
        }
        canvasView.tool = PKInkingTool(.pen, color: .systemOrange, width: 4)

        addSubview(webView)
        addSubview(pdfView)
        annotationBackground.translatesAutoresizingMaskIntoConstraints = false
        annotationBackground.contentMode = .scaleToFill
        annotationBackground.isUserInteractionEnabled = false
        annotationBackground.isHidden = true
        addSubview(annotationBackground)
        addSubview(canvasView)
        browserResponseUnavailable.translatesAutoresizingMaskIntoConstraints = false
        browserResponseUnavailable.text = "Form response unavailable"
        browserResponseUnavailable.textColor = .white
        browserResponseUnavailable.font = .preferredFont(forTextStyle: .body)
        browserResponseUnavailable.numberOfLines = 0
        browserResponseUnavailable.isHidden = true
        addSubview(browserResponseUnavailable)

        NSLayoutConstraint.activate([
            browserResponseUnavailable.centerXAnchor.constraint(equalTo: centerXAnchor),
            browserResponseUnavailable.centerYAnchor.constraint(equalTo: centerYAnchor),
            browserResponseUnavailable.widthAnchor.constraint(lessThanOrEqualTo: layoutMarginsGuide.widthAnchor),
            pdfView.leadingAnchor.constraint(equalTo: leadingAnchor),
            pdfView.trailingAnchor.constraint(equalTo: trailingAnchor),
            pdfView.topAnchor.constraint(equalTo: topAnchor),
            pdfView.bottomAnchor.constraint(equalTo: bottomAnchor),
            annotationBackground.leadingAnchor.constraint(equalTo: leadingAnchor),
            annotationBackground.trailingAnchor.constraint(equalTo: trailingAnchor),
            annotationBackground.topAnchor.constraint(equalTo: topAnchor),
            annotationBackground.bottomAnchor.constraint(equalTo: bottomAnchor),
            canvasView.leadingAnchor.constraint(equalTo: leadingAnchor),
            canvasView.trailingAnchor.constraint(equalTo: trailingAnchor),
            canvasView.topAnchor.constraint(equalTo: topAnchor),
            canvasView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    private func setupScripts(for webView: WKWebView) {
        let controller = webView.configuration.userContentController
        addBridgeScript(to: controller)
        controller.add(SurfAceWeakScriptMessageHandler(target: self), name: selectionMessageName)
        controller.add(SurfAceWeakScriptMessageHandler(target: self), name: scrollMessageName)
        controller.add(SurfAceWeakScriptMessageHandler(target: self), name: tapMessageName)
        controller.add(SurfAceWeakScriptMessageHandler(target: self), name: navigationMessageName)
        controller.add(SurfAceWeakScriptMessageHandler(target: self), name: focusMessageName)
        if SurfAceFeatureFlags.browserControlEnabled {
            addBrowserControlScript(to: controller)
            controller.add(
                SurfAceWeakScriptMessageHandler(target: self),
                contentWorld: SurfAceBrowserControl.contentWorld,
                name: SurfAceBrowserControl.messageHandlerName
            )
        }
    }

    private func addBridgeScript(to controller: WKUserContentController) {
        controller.addUserScript(WKUserScript(source: bridgeScript(), injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    }

    private func addBrowserControlScript(to controller: WKUserContentController) {
        guard let source = SurfAceBrowserControl.scriptSource() else { return }
        controller.addUserScript(WKUserScript(
            source: source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false,
            in: SurfAceBrowserControl.contentWorld
        ))
    }

    private func clearSessionStorageSeed(in webView: WKWebView) {
        guard sessionStorageSeedView === webView else { return }
        sessionStorageSeedView = nil
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        addBridgeScript(to: controller)
        if SurfAceFeatureFlags.browserControlEnabled {
            addBrowserControlScript(to: controller)
        }
    }

    private func setupInteractionTracking() {
        let recognizer = UITapGestureRecognizer(target: self, action: #selector(handlePaneTapGesture(_:)))
        recognizer.cancelsTouchesInView = false
        recognizer.delaysTouchesBegan = false
        recognizer.delaysTouchesEnded = false
        addGestureRecognizer(recognizer)

        pencilContactRecognizer.onPencilContact = { [weak self] in
            self?.onPencilContact?()
        }
        addGestureRecognizer(pencilContactRecognizer)
    }

    @objc
    private func handlePaneTapGesture(_ recognizer: UITapGestureRecognizer) {
        if recognizer.state == .ended {
            onInteractionBegan?()
        }
    }

    private func setupPDFTracking() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handlePDFPageChangedNotification(_:)),
            name: Notification.Name.PDFViewPageChanged,
            object: pdfView
        )
    }

    func setAnnotationBackground(_ image: Data?) {
        annotationBackground.image = image.flatMap { UIImage(data: $0) }
        annotationBackground.isHidden = annotationBackground.image == nil
        // The restored Sketch ink uses the frozen view's coordinates.
        canvasView.isHidden = annotationBackground.isHidden
    }

    private func applyCurrentInteractionState() {
        let entryScrollable = currentEntry?.scrollable ?? true
        let entryInteractive = currentEntry?.interactive ?? true
        canvasView.isUserInteractionEnabled = annotationMode
        canvasView.annotationMode = annotationMode
        canvasView.fingerDrawEnabled = fingerDrawEnabled
        if annotationMode {
            webView.scrollView.isScrollEnabled = false
            webView.isUserInteractionEnabled = false
            pdfView.isUserInteractionEnabled = false
            pdfScrollView()?.isScrollEnabled = false
            canvasView.drawingPolicy = fingerDrawEnabled ? .anyInput : .pencilOnly
        } else {
            webView.scrollView.isScrollEnabled = entryScrollable
            webView.isUserInteractionEnabled = entryInteractive
            pdfView.isUserInteractionEnabled = entryInteractive
            pdfScrollView()?.isScrollEnabled = entryScrollable
            canvasView.drawingPolicy = .pencilOnly
        }
    }

    private func resetWebPresentation(stopLoading: Bool = true) {
        presentationGeneration += 1
        transferringBrowserContext = false
        clearSessionStorageSeed(in: webView)
        browserResponseUnavailable.isHidden = true
        authorizedVisitContentId = nil
        authorizedVisitRequiresLiveDocument = false
        browserVisit = nil
        paintedWebNavigation = nil
        failedWebNavigation = nil
        presentationLoad = nil
        presentationFragment = nil
        if stopLoading { webView.stopLoading() }
        finishPendingHTMLRender()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard webView === self.webView, browserResponseUnavailable.isHidden else { return .cancel }
        let type = navigationAction.navigationType
        let mainFrame = navigationAction.targetFrame?.isMainFrame == true
        let requiresLiveDocument = (navigationAction.request.httpMethod ?? "GET") != "GET"
        if mainFrame, type == .formResubmitted || (type == .backForward && requiresLiveDocument) {
            onBrowserFormReplayUnavailable?()
            return .cancel
        }
        if mainFrame && (transferringBrowserContext || (currentEntry?.requiresLiveBrowserDocument == true && type == .reload)) {
            return .cancel
        }
        guard !webView.isHidden, mainFrame,
              let url = navigationAction.request.url, ["http", "https"].contains(url.scheme ?? ""),
              type != .reload,
              !pendingBrowserVisit || type != .other,
              presentationLoad == nil || type != .other,
              let contentId = currentEntry?.contentId, let onBrowserVisit else { return .allow }
        let generation = presentationGeneration
        let sameDocument = !requiresLiveDocument && isFragmentNavigation(from: webView.url, to: url)
        return await withCheckedContinuation { decision in
            let ordered = onBrowserVisit(contentId) { [weak self] allowed in
                guard allowed, let self, self.presentationGeneration == generation,
                      self.currentEntry?.contentId == contentId else {
                    decision.resume(returning: .cancel)
                    return
                }
                // Fragment navigation scrolls the current document and may never call didCommit.
                if !sameDocument {
                    self.authorizedVisitContentId = contentId
                    self.authorizedVisitRequiresLiveDocument = requiresLiveDocument
                    self.browserVisit = nil
                }
                decision.resume(returning: .allow)
            }
            if !ordered { decision.resume(returning: .allow) }
        }
    }

    private func isFragmentNavigation(from currentURL: URL?, to url: URL) -> Bool {
        guard let currentURL,
              var current = URLComponents(url: currentURL, resolvingAgainstBaseURL: true),
              var destination = URLComponents(url: url, resolvingAgainstBaseURL: true),
              destination.fragment != nil else { return false }
        current.fragment = nil
        destination.fragment = nil
        return current == destination
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard webView === self.webView, let navigation, !webView.isHidden, presentationLoad !== navigation else { return }
        if pendingBrowserVisit {
            presentationLoad = nil
            presentationFragment = nil
            browserVisit = navigation
        } else if presentationLoad == nil {
            // Pages outside the outbound display path can still navigate in WebKit.
            presentationLoad = navigation
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        clearSessionStorageSeed(in: webView)
        browserResponses = browserResponses.filter { $0.value.view !== webView }
        guard webView === self.webView, let navigation, !webView.isHidden else { return }
        if browserVisit === navigation, let contentId = authorizedVisitContentId, let url = webView.url {
            paintedWebNavigation = navigation
            let generation = presentationGeneration
            onBrowserVisitCommitted?(contentId, url, authorizedVisitRequiresLiveDocument) { [weak self] in
                self?.presentationGeneration == generation && self?.browserVisit === navigation
            }
        } else if presentationLoad === navigation, presentationFragment == nil,
                  case .browserURL = currentEntry?.payload {
            reportWebLoad(navigation)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView, let navigation, !webView.isHidden else { return }
        if presentationLoad === navigation {
            if let fragment = presentationFragment {
                restorePresentationFragment(fragment, navigation: navigation)
                return
            }
            presentationLoad = nil
            reportWebLoad(navigation)
        } else if browserVisit === navigation, !pendingBrowserVisit {
            reportWebLoad(navigation)
        }
    }

    private func restorePresentationFragment(_ fragment: String, navigation: WKNavigation) {
        Task { @MainActor [weak self] in
            guard let self, self.presentationLoad === navigation else { return }
            do {
                _ = try await self.webView.callAsyncJavaScript("""
                    const destination = new URL(location.href);
                    if (destination.hash) return;
                    destination.hash = '#' + fragment;
                    if (destination.href === location.href) return;
                    await new Promise(resolve => {
                        addEventListener('hashchange', () => resolve(), { once: true });
                        location.replace(destination.href);
                    });
                    """, arguments: ["fragment": fragment], contentWorld: .defaultClient)
                guard self.presentationLoad === navigation else { return }
                self.presentationLoad = nil
                self.presentationFragment = nil
                self.reportWebLoad(navigation)
            } catch {
                self.failWebNavigation(navigation, error: error)
            }
        }
    }

    private func reportWebLoad(_ navigation: WKNavigation) {
        paintedWebNavigation = navigation
        observeBrowserPresentation(contentId: currentEntry?.contentId)
    }

    func observeBrowserPresentation(contentId: String?) {
        guard currentEntry?.contentId == contentId, let navigation = paintedWebNavigation,
              failedWebNavigation !== navigation, !pdfPresentationFailed else { return }
        authorizedVisitContentId = nil
        if let contentId { onPresentation?(contentId, "loaded", nil) }
        let generation = presentationGeneration
        Task { @MainActor [weak self] in
            guard let self, self.isCurrentWebPaint(navigation, generation: generation) else { return }
            await self.restorePendingViewportIfNeeded()
            guard self.isCurrentWebPaint(navigation, generation: generation) else { return }
            await self.applyWebContentScale()
            guard self.isCurrentWebPaint(navigation, generation: generation) else { return }
            await self.publishCurrentWebViewportIfNeeded()
            guard self.isCurrentWebPaint(navigation, generation: generation) else { return }
            self.finishPendingHTMLRender()
            self.finishPendingBrowserNavigation(status: "applied", errorMessage: nil, navigation: navigation,
                                                url: self.pendingBrowserNavigationURL)
            self.reportBrowserNavigationStateIfNeeded()
            if let contentId, self.currentEntry?.contentId == contentId,
               await self.capturePresentation(includeCanvas: false) != nil,
               self.currentEntry?.contentId == contentId,
               self.isCurrentWebPaint(navigation, generation: generation) {
                self.onPresentation?(contentId, "displayed", nil)
            }
        }
    }

    private func isCurrentWebPaint(_ navigation: WKNavigation, generation: Int) -> Bool {
        presentationGeneration == generation && paintedWebNavigation === navigation
            && failedWebNavigation !== navigation && !webView.isHidden && !pendingBrowserVisit
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if SurfAceFeatureFlags.browserControlEnabled {
            browserControlRegistry.invalidateAll(
                for: webView,
                onFramesInvalidated: onBrowserControlFramesInvalidated
            )
        }
        browserResponses = browserResponses.filter { $0.value.view !== webView }
        guard webView === self.webView, !webView.isHidden, !pdfPresentationFailed else { return }
        finishPendingBrowserNavigation(status: "failed", errorMessage: "Web content process stopped", url: webView.url?.absoluteString)
        if let contentId = currentEntry?.contentId { onPresentation?(contentId, "loading", nil) }
        render(entry: currentEntry, restoreViewport: lastViewport)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard webView === self.webView, browserResponseUnavailable.isHidden, navigationAction.targetFrame == nil,
              let externalURL = SurfAceExternalBrowserURL.resolve(navigationAction.request.url?.absoluteString ?? "") else {
            return nil
        }
        UIApplication.shared.open(externalURL, options: [:])
        return nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        browserResponses = browserResponses.filter { $0.value.navigation !== navigation }
        guard webView === self.webView else { return }
        failWebNavigation(navigation, error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        failWebNavigation(navigation, error: error)
    }

    private func failWebNavigation(_ navigation: WKNavigation?, error: Error) {
        guard let navigation, !webView.isHidden,
              presentationLoad === navigation || browserVisit === navigation
                || (currentEntry?.requiresLiveBrowserDocument == true && paintedWebNavigation === navigation) else { return }
        if browserVisit === navigation, authorizedVisitContentId != nil {
            authorizedVisitContentId = nil
            browserVisit = nil
            if paintedWebNavigation === navigation {
                render(entry: currentEntry, restoreViewport: lastViewport)
            }
            return
        }
        presentationLoad = nil
        presentationFragment = nil
        browserVisit = nil
        finishPendingHTMLRender()
        finishPendingBrowserNavigation(status: "failed", error: error, navigation: navigation, url: pendingBrowserNavigationURL)
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        failedWebNavigation = navigation
        if let contentId = currentEntry?.contentId { onPresentation?(contentId, "failed", error.localizedDescription) }
    }

    private func finishPendingBrowserNavigation(status: String, errorMessage: String?, navigation: WKNavigation? = nil, url: String?) {
        finishPendingBrowserNavigation(status: status, errorMessage: errorMessage, errorDomain: nil, errorCode: nil, navigation: navigation, url: url)
    }

    private func finishPendingBrowserNavigation(status: String, error: Error, navigation: WKNavigation? = nil, url: String?) {
        let nsError = error as NSError
        finishPendingBrowserNavigation(status: status, errorMessage: error.localizedDescription, errorDomain: nsError.domain, errorCode: nsError.code, navigation: navigation, url: url)
    }

    private func finishPendingBrowserNavigation(status: String, errorMessage: String?, errorDomain: String?, errorCode: Int?, navigation: WKNavigation? = nil, url: String?) {
        guard let continuation = pendingBrowserNavigation else { return }
        if let navigation, pendingBrowserNavigationLoad !== navigation {
            return
        }
        pendingBrowserNavigation = nil
        pendingBrowserNavigationLoad = nil
        let resolvedURL = url ?? pendingBrowserNavigationURL ?? ""
        pendingBrowserNavigationURL = nil
        continuation.resume(returning: SurfAceBrowserNavigationResult(errorMessage: errorMessage, errorDomain: errorDomain, errorCode: errorCode, status: status, url: resolvedURL))
    }

    private func applyWebCanvas() {
        // Let WebKit paint the browser canvas, including the page's color-scheme.
        // Generated presentations retain their transparent pane composition.
        switch currentEntry?.payload {
        case .html, .browserURL, .localFile(.html, _, _):
            webView.isOpaque = true
        default:
            webView.isOpaque = false
        }
    }

    private func showWebView() {
        pdfView.document = nil
        pdfView.isHidden = true
        webView.isHidden = false
    }

    private func showEmptyPane() {
        finishPendingHTMLRender()
        pdfView.document = nil
        pdfView.isHidden = true
        webView.stopLoading()
        webView.loadHTMLString(standbyHTML(), baseURL: nil)
        webView.isHidden = true
    }

    private func renderPDF(_ document: PDFDocument?) {
        webView.isHidden = true
        pdfView.isHidden = false
        guard let document else {
            pdfPresentationFailed = true
            if let contentId = currentEntry?.contentId {
                onPresentation?(contentId, "failed", "PDFKit could not open the document")
            }
            pdfView.document = nil
            webView.loadHTMLString(placeholderHTML(title: "PDF unavailable", detail: "This PDF could not be rendered on iOS."), baseURL: nil)
            showWebView()
            return
        }

        pdfView.document = document
        pdfView.goToFirstPage(nil)
        applyPDFContentScale()
        lastViewport = pdfViewport()
        lastVisibleText = currentPDFPageText() ?? ""
        let contentId = currentEntry?.contentId
        if let contentId { onPresentation?(contentId, "loaded", nil) }
        DispatchQueue.main.async { [weak self, weak document] in
            guard let self, let document, self.pdfView.document === document else { return }
            self.layoutIfNeeded()
            self.pdfView.layoutIfNeeded()
            self.applyPDFContentScale()
            self.notifyPDFPageChanged()
            if let contentId, self.currentEntry?.contentId == contentId, self.canCapturePresentation,
               self.capturePDFPresentation(includeCanvas: false) != nil {
                self.onPresentation?(contentId, "displayed", nil)
            }
        }
    }

    private func applyCurrentContentScale() {
        guard surfAcePaneContentCanScale(currentEntry ?? .empty()) else { return }
        switch currentEntry?.payload {
        case .pdf, .localFile(.pdf, _, _):
            applyPDFContentScale()
        case .html, .image, .terminal, .markdown, .browserURL, .localFile(.html, _, _),
             .localFile(.image, _, _), .localFile(.markdown, _, _):
            Task { @MainActor in
                await applyWebContentScale()
            }
        case .canvas, .video, .localFile, nil:
            break
        }
    }

    private func applyPDFContentScale() {
        guard !pdfView.isHidden, pdfView.document != nil else { return }
        let baseScale = max(pdfView.scaleFactorForSizeToFit, 0.1)
        pdfView.autoScales = false
        pdfView.scaleFactor = baseScale * contentScale
        lastViewport = pdfViewport()
    }

    private var webPresentationScale: CGFloat {
        switch currentEntry?.payload {
        case .html, .browserURL, .localFile(.html, _, _):
            (SurfAceWebContentScale.base * contentScale * 1000).rounded() / 1000
        default:
            1
        }
    }

    private func layoutWebViewport() {
        let scale = webPresentationScale
        // Give WebKit the complete logical viewport before scaling its native
        // presentation. Every nested frame lays out against that viewport; no
        // document zoom or site-specific sizing changes are needed.
        let viewport = CGRect(x: 0, y: 0, width: bounds.width / scale, height: bounds.height / scale)
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let transform = CGAffineTransform(scaleX: scale, y: scale)
        guard webView.bounds != viewport || webView.center != center || webView.transform != transform else { return }
        webView.bounds = viewport
        webView.center = center
        webView.transform = transform
    }

    private func applyWebContentScale() async {
        guard !webView.isHidden else { return }
        let baseScale: CGFloat = switch currentEntry?.payload {
        case .html, .browserURL, .localFile(.html, _, _):
            SurfAceWebContentScale.base
        case .image, .terminal, .markdown, .video, .canvas, .pdf, .localFile, nil:
            1
        }
        let effectiveScale = (baseScale * contentScale * 1000).rounded() / 1000
        let scalesWholePage: Bool = switch currentEntry?.payload {
        case .html, .browserURL, .localFile(.html, _, _): true
        default: false
        }
        layoutWebViewport()
        webView.pageZoom = 1
        let documentZoom = scalesWholePage ? "" : "document.documentElement.style.zoom = scale === 1 ? \"\" : String(scale);"
        let script = """
        (() => {
          const scale = \(effectiveScale);
          \(documentZoom)
          document.body?.style.setProperty("--surf-ace-content-scale", String(scale));
        })();
        """
        _ = try? await webView.evaluateJavaScript(script)
    }

    private func pdfScrollView() -> UIScrollView? {
        if let scrollView = pdfView.subviews.compactMap({ $0 as? UIScrollView }).first {
            return scrollView
        }
        return pdfView.subviews
            .flatMap(\.subviews)
            .compactMap { $0 as? UIScrollView }
            .first
    }

    private func pdfViewport() -> SurfAceViewport {
        let scrollView = pdfScrollView()
        let contentOffset = scrollView?.contentOffset ?? .zero
        let contentSize = scrollView?.contentSize ?? bounds.size
        return SurfAceViewport(
            scrollOffset: SurfAcePoint(x: Double(contentOffset.x), y: Double(contentOffset.y)),
            visibleRect: SurfAceRect(
                x: Double(contentOffset.x),
                y: Double(contentOffset.y),
                width: Double(max(bounds.width, 1)),
                height: Double(max(bounds.height, 1))
            ),
            contentSize: SurfAceSize(
                width: Double(max(contentSize.width, 1)),
                height: Double(max(contentSize.height, 1))
            ),
            zoomLevel: Double(scrollView?.zoomScale ?? pdfView.scaleFactor)
        )
    }

    private func currentPDFPageText() -> String? {
        pdfView.currentPage?.string?.prefix(4096).description
    }

    @objc
    private func handlePDFPageChangedNotification(_ notification: Notification) {
        notifyPDFPageChanged()
    }

    private func notifyPDFPageChanged() {
        guard let document = pdfView.document,
              let currentPage = pdfView.currentPage else {
            return
        }
        lastViewport = pdfViewport()
        let page = max(document.index(for: currentPage) + 1, 1)
        let totalPages = max(document.pageCount, 1)
        let pageText = currentPage.string?.prefix(4096).description
        lastVisibleText = pageText ?? ""
        onPDFPageChanged?(page, totalPages, pageText)
    }

    private func applyDrawing(strokes: [PKStroke]) {
        isApplyingProgrammaticDrawingChange = true
        canvasView.drawing = PKDrawing(strokes: strokes)
        isApplyingProgrammaticDrawingChange = false
    }

    private func handleFingerStroke(_ stroke: PKStroke) {
        let strokes = canvasView.drawing.strokes + [stroke]
        applyDrawing(strokes: strokes)
        let changed = syncTrackedStrokes(with: canvasView.drawing.strokes, emitChanges: true)
        guard !changed.isEmpty else { return }
        onInteractionBegan?()
        onStrokeBatch?(changed, canvasView.drawing.dataRepresentation())
    }

    private func preserveDrawingAlignmentAfterCanvasResize() {
        let oldBounds = lastCanvasBounds
        let newBounds = canvasView.bounds
        defer { lastCanvasBounds = newBounds }

        guard annotationMode,
              !canvasView.drawing.strokes.isEmpty,
              oldBounds.width > 1,
              oldBounds.height > 1,
              newBounds.width > 1,
              newBounds.height > 1,
              oldBounds.size != newBounds.size else {
            return
        }

        let transform = CGAffineTransform(
            scaleX: newBounds.width / oldBounds.width,
            y: newBounds.height / oldBounds.height
        )
        let resizedStrokes = canvasView.drawing.strokes.map { stroke in
            PKStroke(
                ink: stroke.ink,
                path: stroke.path,
                transform: stroke.transform.concatenating(transform),
                mask: stroke.mask
            )
        }
        for index in resizedStrokes.indices where index < trackedStrokes.count {
            trackedStrokes[index].stroke = resizedStrokes[index]
            trackedStrokes[index].signature = strokeSignature(resizedStrokes[index])
        }
        applyDrawing(strokes: resizedStrokes)
    }

    private func syncTrackedStrokes(with strokes: [PKStroke], emitChanges: Bool) -> [SurfAceStroke] {
        var next: [TrackedStroke] = []
        var changed: [SurfAceStroke] = []

        for (index, stroke) in strokes.enumerated() {
            let signature = strokeSignature(stroke)
            if index < trackedStrokes.count {
                var existing = trackedStrokes[index]
                if existing.signature != signature {
                    existing.signature = signature
                    existing.stroke = stroke
                    if emitChanges {
                        changed.append(serializeStroke(stroke, strokeId: existing.strokeId))
                    }
                } else {
                    existing.stroke = stroke
                }
                next.append(existing)
            } else {
                let strokeId = randomStrokeID()
                let tracked = TrackedStroke(strokeId: strokeId, stroke: stroke, signature: signature)
                next.append(tracked)
                if emitChanges {
                    changed.append(serializeStroke(stroke, strokeId: strokeId))
                }
            }
        }

        trackedStrokes = next
        return changed
    }

    private func strokeSignature(_ stroke: PKStroke) -> String {
        let count = stroke.path.count
        let lastPoint = count > 0 ? stroke.path[count - 1] : nil
        let x = lastPoint?.location.x ?? 0
        let y = lastPoint?.location.y ?? 0
        let force = lastPoint?.force ?? 0
        return "\(count)-\(x)-\(y)-\(force)-\(stroke.ink.inkType.rawValue)"
    }

    private func serializeStroke(_ stroke: PKStroke, strokeId: String) -> SurfAceStroke {
        let nowMilliseconds = Int64(Date().timeIntervalSince1970 * 1000)
        var points: [SurfAceStrokePoint] = []
        for index in 0..<stroke.path.count {
            let point = stroke.path[index]
            points.append(
                SurfAceStrokePoint(
                    x: Double(point.location.x),
                    y: Double(point.location.y),
                    pressure: Double(point.force),
                    timestamp: nowMilliseconds + Int64(point.timeOffset * 1000)
                )
            )
        }
        return SurfAceStroke(
            strokeId: strokeId,
            points: points,
            tool: fingerDrawEnabled ? "finger" : "pencil"
        )
    }

    private func evaluateSnapshotPayload() async -> (viewport: SurfAceViewport, selection: SurfAceSelection?)? {
        let script = "window.__surfAceSnapshotPayload ? JSON.stringify(window.__surfAceSnapshotPayload()) : null;"
        guard let object = await evaluateJSONObject(script),
              let viewport = parseViewport(object["viewport"] as? [String: Any]) else {
            return nil
        }

        var selection: SurfAceSelection?
        if let selectionObject = object["selection"] as? [String: Any],
           let text = selectionObject["text"] as? String,
           let rect = parseRect(selectionObject["viewBoundingRect"] as? [String: Any]) {
            selection = .text(text, boundingRect: webView.convert(rect, to: self).surfAceRect)
        }

        return (viewport, selection)
    }

    private func evaluateScrollPayload() async -> (viewport: SurfAceViewport, visibleText: String, selection: SurfAceSelection?)? {
        let script = "window.__surfAceScrollPayload ? JSON.stringify(window.__surfAceScrollPayload()) : null;"
        guard let object = await evaluateJSONObject(script),
              let viewport = parseViewport(object["viewport"] as? [String: Any]) else {
            return nil
        }

        let visibleText = (object["visibleText"] as? String) ?? ""
        var selection: SurfAceSelection?
        if let selectionObject = object["selection"] as? [String: Any],
           let text = selectionObject["text"] as? String,
           let rect = parseRect(selectionObject["viewBoundingRect"] as? [String: Any]) {
            selection = .text(text, boundingRect: webView.convert(rect, to: self).surfAceRect)
        }

        return (viewport, visibleText, selection)
    }

    private func evaluateJSONObject(_ script: String) async -> [String: Any]? {
        await withCheckedContinuation { continuation in
            webView.evaluateJavaScript(script) { result, _ in
                guard let json = result as? String,
                      let data = json.data(using: .utf8),
                      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: object)
            }
        }
    }

    private func evaluateJavaScriptVoid(_ script: String) async {
        await withCheckedContinuation { continuation in
            webView.evaluateJavaScript(script) { _, _ in
                continuation.resume()
            }
        }
    }

    private func beginPendingHTMLRender() {
        finishPendingHTMLRender()
        pendingHTMLRenderActive = true
    }

    private func waitForPendingHTMLRenderIfNeeded() async {
        guard pendingHTMLRenderActive else { return }
        await withCheckedContinuation { continuation in
            if pendingHTMLRenderActive {
                pendingHTMLRenderContinuations.append(continuation)
            } else {
                continuation.resume()
            }
        }
    }

    private func finishPendingHTMLRender() {
        pendingHTMLRenderActive = false
        let continuations = pendingHTMLRenderContinuations
        pendingHTMLRenderContinuations.removeAll()
        continuations.forEach { $0.resume() }
    }

    private func restorePendingViewportIfNeeded() async {
        guard let viewport = pendingViewportRestore else { return }
        pendingViewportRestore = nil

        let script = """
        (function() {
          const doc = document.documentElement;
          const body = document.body;
          const maxX = Math.max(
            (doc ? doc.scrollWidth : 0),
            (body ? body.scrollWidth : 0),
            window.innerWidth || 0
          ) - (window.innerWidth || 0);
          const maxY = Math.max(
            (doc ? doc.scrollHeight : 0),
            (body ? body.scrollHeight : 0),
            window.innerHeight || 0
          ) - (window.innerHeight || 0);
          window.scrollTo(
            Math.max(0, Math.min(\(viewport.scrollOffset.x), Math.max(maxX, 0))),
            Math.max(0, Math.min(\(viewport.scrollOffset.y), Math.max(maxY, 0)))
          );
        })();
        """
        await evaluateJavaScriptVoid(script)
    }

    private func publishCurrentWebViewportIfNeeded() async {
        guard case .some(.html) = currentEntry?.payload else { return }
        guard let payload = await evaluateScrollPayload() else { return }
        lastViewport = payload.viewport
        lastVisibleText = payload.visibleText
        lastSelection = payload.selection ?? lastSelection
        onScrollSettled?(payload.viewport, payload.visibleText)
    }

    private func refreshWebViewportFromDocument() async {
        guard let payload = await evaluateSnapshotPayload() else { return }
        lastViewport = payload.viewport
        lastSelection = payload.selection ?? lastSelection
    }

    private func parseViewport(_ object: [String: Any]?) -> SurfAceViewport? {
        guard let object,
              let scrollOffset = parsePoint(object["scrollOffset"] as? [String: Any]),
              let visibleRect = parseRect(object["visibleRect"] as? [String: Any]),
              let contentSize = parseSize(object["contentSize"] as? [String: Any]),
              let zoomLevel = parseDouble(object["zoomLevel"]) else {
            return nil
        }
        return SurfAceViewport(
            scrollOffset: SurfAcePoint(x: Double(scrollOffset.x), y: Double(scrollOffset.y)),
            visibleRect: visibleRect.surfAceRect,
            contentSize: SurfAceSize(width: Double(contentSize.width), height: Double(contentSize.height)),
            zoomLevel: zoomLevel
        )
    }

    private func parsePoint(_ object: [String: Any]?) -> CGPoint? {
        guard let object,
              let x = parseDouble(object["x"]),
              let y = parseDouble(object["y"]) else {
            return nil
        }
        return CGPoint(x: x, y: y)
    }

    private func parseRect(_ object: [String: Any]?) -> CGRect? {
        guard let object,
              let x = parseDouble(object["x"]),
              let y = parseDouble(object["y"]),
              let width = parseDouble(object["width"]),
              let height = parseDouble(object["height"]) else {
            return nil
        }
        return CGRect(x: x, y: y, width: width, height: height)
    }

    private func parseSize(_ object: [String: Any]?) -> CGSize? {
        guard let object,
              let width = parseDouble(object["width"]),
              let height = parseDouble(object["height"]) else {
            return nil
        }
        return CGSize(width: width, height: height)
    }

    private func parseDouble(_ value: Any?) -> Double? {
        if let value = value as? Double { return value }
        if let value = value as? CGFloat { return Double(value) }
        if let value = value as? NSNumber { return value.doubleValue }
        if let value = value as? String { return Double(value) }
        return nil
    }

    private func parseInt64(_ value: Any?) -> Int64? {
        if let value = value as? Int64 { return value }
        if let value = value as? Int { return Int64(value) }
        if let value = value as? NSNumber { return value.int64Value }
        if let value = value as? String { return Int64(value) }
        return nil
    }

    private var canCapturePresentation: Bool {
        window?.windowScene?.activationState == .foregroundActive && !pendingBrowserVisit
            && !transferringBrowserContext && browserResponseUnavailable.isHidden
            && !pdfPresentationFailed && bounds.width > 1 && bounds.height > 1
    }

    private func capturePresentation(includeCanvas: Bool) async -> String? {
        guard canCapturePresentation else { return nil }
        if !pdfView.isHidden { return capturePDFPresentation(includeCanvas: includeCanvas) }
        if !webView.isHidden {
            guard let navigation = paintedWebNavigation else { return nil }
            let generation = presentationGeneration
            let frame = bounds
            let webFrame = webView.frame
            guard let image = await captureWebViewSnapshot(), canCapturePresentation,
                  isCurrentWebPaint(navigation, generation: generation),
                  bounds == frame, webView.frame == webFrame else { return nil }
            return renderCompositeImageBase64(webImage: image, includeCanvas: includeCanvas)
        }
        return nil
    }

    private func captureEmptyPane(includeCanvas: Bool) -> String? {
        let wasHidden = canvasView.isHidden
        if !includeCanvas { canvasView.isHidden = true }
        defer { canvasView.isHidden = wasHidden }
        return captureFullScreenshotBase64()
    }

    private func capturePDFPresentation(includeCanvas: Bool) -> String? {
        guard let document = pdfView.document, let page = pdfView.currentPage,
              page.document === document, pdfView.visiblePages.contains(where: { $0 === page }) else { return nil }
        let pageRect = pdfView.convert(page.bounds(for: pdfView.displayBox), from: page)
        guard pdfView.bounds.intersects(pageRect) else { return nil }
        let renderer = UIGraphicsImageRenderer(bounds: bounds)
        var drewPDF = false
        let image = renderer.image { _ in
            (backgroundColor ?? .black).setFill()
            UIRectFill(bounds)
            drewPDF = pdfView.drawHierarchy(in: pdfView.convert(pdfView.bounds, to: self), afterScreenUpdates: true)
            if includeCanvas && !canvasView.isHidden && !canvasView.drawing.strokes.isEmpty {
                drewPDF = canvasView.drawHierarchy(in: canvasView.convert(canvasView.bounds, to: self),
                                                    afterScreenUpdates: true) && drewPDF
            }
        }
        return drewPDF ? image.pngData()?.base64EncodedString() : nil
    }

    private func captureWebViewSnapshot() async -> UIImage? {
        guard webView.bounds.width > 1, webView.bounds.height > 1 else { return nil }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = webView.bounds
        configuration.afterScreenUpdates = true
        return await withCheckedContinuation { continuation in
            webView.takeSnapshot(with: configuration) { image, _ in
                continuation.resume(returning: image)
            }
        }
    }

    private func renderCompositeImageBase64(webImage: UIImage, includeCanvas: Bool = true) -> String? {
        let renderer = UIGraphicsImageRenderer(bounds: bounds)
        let image = renderer.image { _ in
            UIColor.black.setFill()
            UIRectFill(bounds)
            webImage.draw(in: webView.convert(webView.bounds, to: self))
            if includeCanvas && !canvasView.isHidden && !canvasView.drawing.strokes.isEmpty {
                canvasView.drawHierarchy(in: canvasView.convert(canvasView.bounds, to: self), afterScreenUpdates: true)
            }
        }
        return image.pngData()?.base64EncodedString()
    }

    private func captureFullScreenshotBase64() -> String? {
        guard bounds.width > 1, bounds.height > 1 else { return nil }
        let renderer = UIGraphicsImageRenderer(bounds: bounds)
        var drewHierarchy = false
        let image = renderer.image { _ in
            drewHierarchy = drawHierarchy(in: bounds, afterScreenUpdates: true)
        }
        return drewHierarchy ? image.pngData()?.base64EncodedString() : nil
    }

    private func standbyHTML() -> String {
        """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0" />
          <style>html, body { margin: 0; min-height: 100%; background: #000; overflow: hidden; }</style>
        </head>
        <body></body>
        </html>
        """
    }

    private func imageHTML(data: String, mediaType: String, alt: String?) -> String {
        let escapedAlt = escapeHTML(alt ?? "")
        return """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=5.0,user-scalable=yes" />
          <style>
            body { margin: 0; background: #0a0f14; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
            img { max-width: 100%; max-height: 100vh; object-fit: contain; }
          </style>
        </head>
        <body><img alt="\(escapedAlt)" src="data:\(mediaType);base64,\(data)" /></body>
        </html>
        """
    }

    private func videoHTML(url: String) -> String {
        let escapedURL = escapeHTML(url)
        return """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=3.0,user-scalable=yes" />
          <style>
            html, body { margin: 0; min-height: 100%; background: #05080c; }
            body {
              min-height: 100vh;
              display: flex;
              align-items: center;
              justify-content: center;
            }
            video {
              width: 100%;
              max-height: 100vh;
              background: #000;
            }
          </style>
        </head>
        <body>
          <video controls playsinline preload="metadata" src="\(escapedURL)"></video>
        </body>
        </html>
        """
    }

    private func markdownHTML(_ markdown: String) -> String {
        return """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=3.0,user-scalable=yes" />
          <style>
            html, body { margin: 0; min-height: 100%; background: #fbfcff; color: #172033; }
            body {
              padding: clamp(24px, 4vw, 56px);
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
              font-size: 17px;
              line-height: 1.62;
              overflow-wrap: anywhere;
            }
            h1, h2, h3, h4, h5, h6 { margin: 1.35em 0 0.55em; color: #0d1628; line-height: 1.2; }
            h1:first-child, h2:first-child, h3:first-child, h4:first-child, h5:first-child, h6:first-child { margin-top: 0; }
            h1 { font-size: 2rem; }
            h2 { font-size: 1.55rem; }
            h3 { font-size: 1.25rem; }
            p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
            ul, ol { padding-left: 1.5em; }
            li + li { margin-top: 0.3em; }
            code {
              padding: 0.15em 0.3em;
              border-radius: 5px;
              background: #eef2f8;
              color: #0d1628;
              font-family: "SF Mono", Menlo, ui-monospace, monospace;
              font-size: 0.92em;
            }
            pre {
              overflow: auto;
              padding: 14px 16px;
              border: 1px solid #d8e0ec;
              border-radius: 8px;
              background: #101828;
              color: #f5f7fb;
            }
            pre code { padding: 0; background: transparent; color: inherit; }
            blockquote { padding: 0.1em 0 0.1em 1em; border-left: 4px solid #9aabc3; color: #46546a; }
            a { color: #1d5fbf; }
            table { width: 100%; border-collapse: collapse; font-size: 0.95em; }
            th, td { padding: 8px 10px; border: 1px solid #d8e0ec; text-align: left; vertical-align: top; }
            th { background: #eef2f8; color: #0d1628; }
          </style>
        </head>
        <body>\(surfAceMarkdownToHTML(markdown))</body>
        </html>
        """
    }

    private func placeholderHTML(title: String, detail: String, backgroundCSS: String = "#0a0f14") -> String {
        let escapedTitle = escapeHTML(title)
        let escapedDetail = escapeHTML(detail)
        return """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0" />
          <style>
            html, body { margin: 0; min-height: 100%; background: \(backgroundCSS); color: #f3f5f8; }
            body {
              min-height: 100vh;
              display: flex;
              align-items: center;
              justify-content: center;
              font-family: -apple-system, BlinkMacSystemFont, sans-serif;
            }
            .card {
              max-width: 320px;
              padding: 20px 22px;
              border-radius: 18px;
              background: rgba(0, 0, 0, 0.34);
              text-align: center;
            }
            h1 { margin: 0 0 8px; font-size: 20px; }
            p { margin: 0; line-height: 1.4; color: rgba(243, 245, 248, 0.78); }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>\(escapedTitle)</h1>
            <p>\(escapedDetail)</p>
          </div>
        </body>
        </html>
        """
    }

    private func terminalHTML(lines: [String]) -> String {
        let renderedLines = lines.map(SurfAceANSI.html).joined(separator: "<br/>")
        return """
        <!doctype html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=3.0,user-scalable=yes" />
          <style>
            html, body { margin: 0; padding: 0; background: #0a0f14; color: #d4e8ff; }
            pre { margin: 0; padding: 18px; font-family: Menlo, SFMono-Regular, ui-monospace, monospace; font-size: 14px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; }
          </style>
        </head>
        <body><pre>\(renderedLines)</pre></body>
        </html>
        """
    }

    private func escapeHTML(_ string: String) -> String {
        surfAceEscapeHTML(string)
    }

    private func extractPDFText(_ base64Data: String) -> String {
        guard let decoded = Data(base64Encoded: base64Data, options: [.ignoreUnknownCharacters]),
              let document = PDFDocument(data: decoded) else {
            return ""
        }
        return document.string ?? ""
    }

    private func randomStrokeID() -> String {
        var bytes = [UInt8](repeating: 0, count: 8)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let hex: String
        if status == errSecSuccess {
            hex = bytes.map { String(format: "%02x", $0) }.joined()
        } else {
            hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        }
        return "stroke_\(hex)"
    }

    private func bridgeScript() -> String {
        #"""
        (function() {
          if (window.__surfAceBridgeInstalled) { return; }
          window.__surfAceBridgeInstalled = true;
          window.__surfAceScrollDebounce = 500;

          function cleanText(input) {
            return String(input || '').replace(/\s+/g, ' ').trim().slice(0, 4096);
          }

          function collectVisibleText() {
            const root = document.body || document.documentElement;
            function stripCssNoise(text) {
              return cleanText(String(text || '')
                .replace(/\/\*[\s\S]*?\*\//g, ' ')
                .replace(/\b[a-zA-Z0-9_.#:-]+\s*\{[^{}]*\}/g, ' '));
            }
            function extractFromSanitizedClone() {
              if (!root || !root.cloneNode) return '';
              const clone = root.cloneNode(true);
              if (!clone || !clone.querySelectorAll) return '';
              clone.querySelectorAll('style,script,noscript,template').forEach(function(el) { el.remove(); });
              return stripCssNoise(clone.innerText || '');
            }
            const sanitized = extractFromSanitizedClone();
            if (sanitized) return sanitized.slice(0, 4096);
            return stripCssNoise((document.body && document.body.innerText) || document.documentElement.innerText || '').slice(0, 4096);
          }

          // DOM client coordinates belong to the layout viewport. Keep the existing
          // document fields for logical metadata, and capture presentation coordinates
          // in the same JS turn so scrolling cannot race a later native conversion.
          function viewPoint(x, y) {
            const viewport = window.visualViewport;
            const scale = viewport ? viewport.scale : 1;
            return { x: (x - (viewport ? viewport.offsetLeft : 0)) * scale,
                     y: (y - (viewport ? viewport.offsetTop : 0)) * scale };
          }

          function currentSelection() {
            const selection = window.getSelection();
            if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
            const text = cleanText(selection.toString());
            if (!text) return null;
            const range = selection.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            const point = viewPoint(rect.x, rect.y);
            const scale = window.visualViewport ? window.visualViewport.scale : 1;
            return {
              kind: 'text',
              viewBoundingRect: { x: point.x, y: point.y,
                                  width: rect.width * scale, height: rect.height * scale },
              text: text,
              boundingRect: {
                x: rect.x + window.scrollX,
                y: rect.y + window.scrollY,
                width: rect.width,
                height: rect.height
              }
            };
          }

          window.__surfAceSnapshotPayload = function() {
            return {
              viewport: {
                scrollOffset: { x: window.scrollX || 0, y: window.scrollY || 0 },
                visibleRect: { x: window.scrollX || 0, y: window.scrollY || 0, width: window.innerWidth || 0, height: window.innerHeight || 0 },
                contentSize: {
                  width: Math.max(document.documentElement.scrollWidth || 0, document.body ? document.body.scrollWidth : 0),
                  height: Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0)
                },
                zoomLevel: (window.visualViewport && window.visualViewport.scale) || 1
              },
              selection: currentSelection()
            };
          };

          window.__surfAceScrollPayload = function() {
            const payload = window.__surfAceSnapshotPayload();
            return { ...payload, visibleText: collectVisibleText() };
          };

          function postSelectionIfAvailable() {
            const payload = window.__surfAceSnapshotPayload();
            if (payload && payload.selection && window.webkit?.messageHandlers?.surfAceSelection) {
              window.webkit.messageHandlers.surfAceSelection.postMessage(payload.selection);
            }
          }

          let scrollTimer = null;
          function postScrollSettled() {
            const payload = window.__surfAceSnapshotPayload();
            if (window.webkit?.messageHandlers?.surfAceScroll) {
              window.webkit.messageHandlers.surfAceScroll.postMessage(payload);
            }
          }

          function postTap(event, kind) {
            if (!event) return;
            const payload = {
              kind: kind,
              viewPosition: viewPoint(event.clientX || 0, event.clientY || 0),
              position: { x: (event.clientX || 0) + (window.scrollX || 0), y: (event.clientY || 0) + (window.scrollY || 0) },
              nearestContent: cleanText(event.target && event.target.innerText ? event.target.innerText : '').slice(0, 4096)
            };
            if (window.webkit?.messageHandlers?.surfAceTap) {
              window.webkit.messageHandlers.surfAceTap.postMessage(payload);
            }
          }

          function postNavigation(url) {
            if (!url) return;
            if (window.webkit?.messageHandlers?.surfAceNavigation) {
              window.webkit.messageHandlers.surfAceNavigation.postMessage({ url: String(url), sentAt: Date.now() });
            }
          }

          function postFocus() {
            if (window.webkit?.messageHandlers?.surfAceFocus) {
              window.webkit.messageHandlers.surfAceFocus.postMessage({});
            }
          }

          document.addEventListener('pointerdown', postFocus, { capture: true, passive: true });
          document.addEventListener('selectionchange', postSelectionIfAvailable);
          document.addEventListener('click', function(event) {
            const anchor = event && event.target && event.target.closest ? event.target.closest('a[href]') : null;
            if (anchor && anchor.href) {
              postNavigation(anchor.href);
              return;
            }
            postTap(event, 'tap');
          }, { passive: true });
          document.addEventListener('contextmenu', function(event) {
            postTap(event, 'long_press');
            event.preventDefault();
          });
          window.addEventListener('scroll', function() {
            clearTimeout(scrollTimer);
            scrollTimer = setTimeout(postScrollSettled, window.__surfAceScrollDebounce || 500);
          }, { passive: true });
        })();
        """#
    }
}
