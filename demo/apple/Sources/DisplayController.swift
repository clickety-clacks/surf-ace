import UIKit

@MainActor
final class DisplayController: UIViewController {
    let store = StateStore()
    private(set) var state = DisplayState()
    private(set) var stateReady = false
    private var paintedRevision: Int?
    private var paintSequence = 0
    private var lastTrace: Data?
    private var tracedEnrollment: Enrollment?
    private var tracedRevision: Int?
    private var captureJobs = Set<CommandKey>()
    private var commandPaintPending = false
    private lazy var link = FleetLink(display: self)

    private let statusLabel = UILabel()
    private let statusBar = UIStackView()
    private let paneStack = UIStackView()
    private var panes: [String: PaneView] = [:]

    var canPublish: Bool { !state.ownershipHeld && paintedRevision == state.revision }

    var linkStatus = "Offline" {
        didSet { updateStatus() }
    }
    private var localError: String? {
        didSet { updateStatus() }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        buildInterface()
        do {
            try restore()
            stateReady = true
            if let hint = ProcessInfo.processInfo.environment["SURF_ACE_DEMO_URL"] {
                try setHint(hint, reconnect: false)
            }
        } catch {
            localError = error.localizedDescription
        }
        paint()
    }

    func setActive(_ active: Bool) {
        if active {
            paint()
            if stateReady { link.setActive(true) }
        } else if stateReady {
            link.setActive(false)
        }
    }

    private var selectedWindow: DisplayWindow? {
        state.windows.first(where: { $0.ref == state.selected }) ?? state.windows.first
    }

    private func updateStatus() {
        statusLabel.text = localError ?? (state.ownershipHeld ? "Name ownership is awaiting reconciliation" : linkStatus)
    }

    private func commit(_ next: DisplayState) throws {
        if let enrollment = next.enrollment, enrollment != state.enrollment {
            try store.recordEnrollment(enrollment, revision: next.revision, replacing: state.enrollment)
        }
        try store.save(next)
        state = next
        localError = nil
    }

    private func restore() throws {
        var restored = try store.restore()
        if let enrollment = restored.enrollment {
            if let ownedRevision = try store.ownershipRevision(for: enrollment) {
                if restored.revision < ownedRevision {
                    restored.ownershipHeld = true
                    restored.clearAssignments()
                    try store.save(restored)
                    localError = "Local inventory was rolled back. Names are pending."
                }
            } else {
                let location = restored.location
                restored.move(to: nil, at: location)
                try store.save(restored)
            }
        }
        state = restored
        if restored.ownershipHeld { localError = "Name ownership is awaiting reconciliation" }
    }

    func preparePublication() throws {
        guard let enrollment = state.enrollment else { throw DemoError("Display is not enrolled") }
        try store.reservePublication(enrollment, revision: state.revision)
    }

    func saveEnrollment(_ enrollment: Enrollment, at location: URL) throws {
        guard state.enrollment != enrollment || state.location != location else { return }
        var next = state
        next.enrollment = enrollment
        next.location = location
        try commit(next)
        paint()
    }

    func move(to replacement: Enrollment, at location: URL) throws {
        guard let previous = state.enrollment, previous.fleetId != replacement.fleetId else { return }
        var next = state
        next.move(to: replacement, at: location)
        try commit(next)
        paintedRevision = nil
        paint()
    }

    func holdNames(_ reason: String) {
        var next = state
        next.ownershipHeld = true
        do { try commit(next) } catch { state.ownershipHeld = true }
        localError = reason
        paint()
    }

    func apply(_ windows: [WindowName], revision: Int, painted: @escaping () -> Void) throws {
        let byRef = try indexed(windows, by: \.ref)
        var next = state
        guard byRef.count == next.windows.count else { throw DemoError("Incomplete window assignment") }
        for i in next.windows.indices {
            guard var name = byRef[next.windows[i].ref],
                  name.panes.count == next.windows[i].panes.count else {
                throw DemoError("Incomplete pane assignment")
            }
            let paneNames = try indexed(name.panes, by: \.ref)
            name.panes = []
            for j in next.windows[i].panes.indices {
                guard let paneName = paneNames[next.windows[i].panes[j].ref] else {
                    throw DemoError("Missing pane assignment")
                }
                next.windows[i].panes[j].name = paneName
            }
            next.windows[i].name = name
        }
        if zip(state.windows, next.windows).contains(where: { old, new in
            old.name != new.name || old.panes.map(\.name) != new.panes.map(\.name)
        }) {
            try commit(next)
        }
        paint(after: painted)
    }

    private func indexed<T>(_ items: [T], by ref: KeyPath<T, String>) throws -> [String: T] {
        var result: [String: T] = [:]
        for item in items {
            guard result.updateValue(item, forKey: item[keyPath: ref]) == nil else {
                throw DemoError("Fleet repeated an object reference")
            }
        }
        return result
    }

    func markConfirmed(_ revision: Int) throws {
        guard revision == state.revision, state.confirmedRevision != revision else { return }
        var next = state
        next.confirmedRevision = revision
        try commit(next)
    }

    func command(_ message: Incoming) throws -> [String: Any]? {
        guard let id = message.id, let target = message.target, let key = message.key else { return nil }
        var result: Result
        var pngFile: String?
        if let receipt = state.receipts[key] {
            if receipt.target == target {
                result = receipt.result
                pngFile = receipt.pngFile
            } else {
                result = Result(state: .failed, message: "Request belongs to a different target")
            }
        } else if message.type == "status" {
            result = Result(state: .notCommitted)
        } else {
            do {
                result = try invoke(message, key: key, target: target)
            } catch {
                result = Result(state: .failed, message: error.localizedDescription)
            }
        }
        var response = try jsonObject(result) as? [String: Any] ?? [:]
        if let pngFile {
            do {
                response["png"] = try Data(contentsOf: store.blob(pngFile)).base64EncodedString()
                // Protocol carries an explicit null for a capture of an empty pane.
                response["entryId"] = result.entryId as Any? ?? NSNull()
            } catch {
                response = ["state": "failed", "message": error.localizedDescription]
            }
        }
        response["id"] = id
        response["controllerId"] = key.controllerId
        response["requestId"] = key.requestId
        return response
    }

    private func invoke(_ message: Incoming, key: CommandKey, target: Target) throws -> Result {
        var next = state
        var capture: CapturePlan?
        let result: Result
        var payload: URL?
        if let (window, pane) = state.indices(of: target), !state.ownershipHeld {
            let previous = state.windows[window].panes[pane]
            do {
                switch message.action {
                case "show":
                    let entry = try makeEntry(message.args, payload: &payload)
                    next.changeEntry(window: window, pane: pane) { pane in
                        pane.history.append(entry)
                        pane.current = pane.history.indices.last
                    }
                    result = Result(state: .committed, entryId: entry.entryId)
                case "split":
                    next.advanceInventory()
                    next.windows[window].panes.insert(Pane(), at: pane + 1)
                    result = Result(state: .committed, revision: next.revision)
                case "open":
                    next.advanceInventory()
                    next.windows.append(DisplayWindow())
                    next.selected = next.windows.last?.ref
                    result = Result(state: .committed, revision: next.revision)
                case "close":
                    next.close(window: window, pane: pane)
                    result = Result(state: .committed, revision: next.revision)
                case "inspect":
                    result = Result(state: .committed, entryId: previous.entry?.entryId, history: previous.history)
                case "capture":
                    capture = CapturePlan(paneRef: previous.ref, entryId: previous.entry?.entryId)
                    result = Result(state: .pending, entryId: previous.entry?.entryId)
                default:
                    result = Result(state: .failed, message: "Unknown display action")
                }
            } catch {
                result = Result(state: .failed, message: error.localizedDescription)
            }
        } else {
            result = Result(state: .failed, message: "Target assignment no longer belongs to this display")
        }
        next.receipts[key] = Receipt(target: target, result: result, capture: capture)
        do {
            try commit(next)
        } catch {
            if let payload { try? FileManager.default.removeItem(at: payload) }
            throw DemoError("Could not save command: \(error.localizedDescription)")
        }
        commandPaintPending = true
        return result
    }

    func presentCommittedCommand() {
        guard commandPaintPending else { return }
        commandPaintPending = false
        DispatchQueue.main.async { [weak self] in self?.paint() }
    }

    private func makeEntry(_ arguments: Arguments?, payload: inout URL?) throws -> Entry {
        let id = UUID().uuidString
        switch arguments?.kind {
        case .url:
            guard let url = arguments?.url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  url.host != nil else { throw DemoError("Enter a complete HTTP or HTTPS URL") }
            return Entry(entryId: id, kind: .url, url: url)
        case .pdf:
            guard let data = arguments?.data else { throw DemoError("PDF payload is missing") }
            let destination = store.blob(id + ".pdf")
            try data.write(to: destination, options: .atomic)
            payload = destination
            return Entry(entryId: id, kind: .pdf, url: nil)
        case nil:
            throw DemoError("Unknown content kind")
        }
    }

    private func recordViewer(_ entry: Entry, outcome: Outcome, message: String? = nil) {
        var next = state
        let matches = next.receipts.keys.filter {
            next.receipts[$0]?.result.entryId == entry.entryId &&
            next.receipts[$0]?.capture == nil && next.receipts[$0]?.result.history == nil &&
            [.committed, .loaded, .displayed].contains(next.receipts[$0]?.result.state ?? .notCommitted)
        }
        guard !matches.isEmpty else { return }
        for key in matches {
            next.receipts[key]?.result.state = outcome
            next.receipts[key]?.result.message = message
        }
        do { try commit(next) } catch { localError = error.localizedDescription }
    }

    private func runCaptures() {
        for (key, receipt) in state.receipts {
            guard receipt.result.state == .pending, let plan = receipt.capture,
                  !captureJobs.contains(key) else { continue }
            guard let pane = panes[plan.paneRef], pane.window != nil else {
                finishCapture(key, with: .failure(DemoError("Target window is not visible")))
                continue
            }
            guard pane.entry?.entryId == plan.entryId else {
                finishCapture(key, with: .failure(DemoError("Pane changed before capture")))
                continue
            }
            guard !pane.loading else { continue }
            captureJobs.insert(key)
            pane.capture { [weak self] result in self?.finishCapture(key, with: result) }
        }
    }

    private func finishCapture(_ key: CommandKey, with capture: Swift.Result<UIImage, Error>) {
        captureJobs.remove(key)
        guard var receipt = state.receipts[key] else { return }
        var destination: URL?
        do {
            let image = try capture.get()
            guard let pixels = image.cgImage, let data = image.pngData() else {
                throw DemoError("Could not encode pane snapshot as PNG")
            }
            let name = UUID().uuidString + ".png"
            let path = store.blob(name)
            try data.write(to: path, options: .atomic)
            destination = path
            receipt.pngFile = name
            receipt.result.state = .displayed
            receipt.result.width = pixels.width
            receipt.result.height = pixels.height
        } catch {
            receipt.result.state = .failed
            receipt.result.message = error.localizedDescription
        }
        var next = state
        next.receipts[key] = receipt
        do {
            try commit(next)
        } catch {
            if let destination { try? FileManager.default.removeItem(at: destination) }
            localError = error.localizedDescription
        }
    }

    private func paint(after completion: (() -> Void)? = nil) {
        guard isViewLoaded else { return }
        paintSequence += 1
        let sequence = paintSequence
        let revision = state.revision
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setCompletionBlock { [weak self] in
            // Always return the assignment callback, even if a newer paint replaced this one.
            DispatchQueue.main.async {
                guard let self else { return }
                if self.paintSequence == sequence {
                    self.paintedRevision = revision
                    self.traceBadges()
                    self.link.publish()
                    self.runCaptures()
                }
                completion?()
            }
        }
        let live = Set(state.windows.flatMap { $0.panes.map(\.ref) })
        panes = panes.filter { live.contains($0.key) }
        let window = selectedWindow
        let visible = (window?.panes ?? []).map { pane in
            let viewer = panes[pane.ref] ?? makeViewer(for: pane.ref)
            let address: String?
            if !state.ownershipHeld, let name = pane.name, let windowName = window?.name {
                address = windowName.windowLabel + String(name.paneLabel)
            } else {
                address = nil
            }
            viewer.configure(pane, address: address, store: store)
            return viewer
        }
        if paneStack.arrangedSubviews != visible.map({ $0 as UIView }) {
            for view in paneStack.arrangedSubviews {
                paneStack.removeArrangedSubview(view)
                view.removeFromSuperview()
            }
            for viewer in visible { paneStack.addArrangedSubview(viewer) }
        }
        view.layoutIfNeeded()
        CATransaction.commit()
    }

    private func traceBadges() {
        let traceWindow: WindowName? = {
            guard !state.ownershipHeld, let window = selectedWindow, var name = window.name else { return nil }
            name.panes = window.panes.compactMap(\.name)
            return name.panes.isEmpty ? nil : name
        }()
        if let previous = tracedEnrollment, let revision = tracedRevision, previous != state.enrollment {
            writeBadgeTrace(enrollment: previous, revision: revision, windows: [])
        }
        tracedEnrollment = state.enrollment
        tracedRevision = state.revision
        writeBadgeTrace(enrollment: state.enrollment, revision: state.revision, windows: [traceWindow].compactMap { $0 })
    }

    private func writeBadgeTrace(enrollment: Enrollment?, revision: Int, windows: [WindowName]) {
        let fields: [String: Any] = [
            "type": "badgeTrace", "installationId": enrollment?.installationId as Any? ?? NSNull(),
            "fleetId": enrollment?.fleetId as Any? ?? NSNull(),
            "revision": revision, "windows": (try? jsonObject(windows)) ?? [],
        ]
        if let data = try? JSONSerialization.data(withJSONObject: fields, options: .sortedKeys), data != lastTrace {
            lastTrace = data
            NSLog("%@", String(decoding: data, as: UTF8.self))
        }
    }

    private func makeViewer(for ref: String) -> PaneView {
        let viewer = PaneView()
        panes[ref] = viewer
        viewer.changed = { [weak self] entry, outcome, message in
            guard let self else { return }
            recordViewer(entry, outcome: outcome, message: message)
            runCaptures()
        }
        viewer.editMenu = { [weak self] in self?.paneMenu(ref) ?? UIMenu(children: []) }
        return viewer
    }

    private func buildInterface() {
        view.backgroundColor = .systemBackground
        let windows = UIButton(type: .system)
        windows.setTitle("Windows", for: .normal)
        windows.showsMenuAsPrimaryAction = true
        windows.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] finish in
            finish(self?.windowActions() ?? [])
        }])
        let settings = UIButton(type: .system, primaryAction: UIAction(title: "Fleet Settings") { [weak self] _ in
            self?.editHint()
        })
        statusLabel.font = .preferredFont(forTextStyle: .footnote)
        statusLabel.textColor = .secondaryLabel
        statusLabel.numberOfLines = 0
        statusBar.axis = .horizontal
        statusBar.alignment = .fill
        statusBar.spacing = 18
        for item in [windows, statusLabel, settings] { statusBar.addArrangedSubview(item) }
        windows.setContentHuggingPriority(.required, for: .horizontal)
        settings.setContentHuggingPriority(.required, for: .horizontal)
        statusLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        paneStack.axis = .horizontal
        paneStack.distribution = .fillEqually
        paneStack.spacing = 8
        windows.setContentHuggingPriority(.required, for: .vertical)
        settings.setContentHuggingPriority(.required, for: .vertical)
        for section in [statusBar, paneStack] {
            section.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(section)
        }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            statusBar.topAnchor.constraint(equalTo: safe.topAnchor, constant: 6),
            statusBar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 10),
            statusBar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -10),
            paneStack.topAnchor.constraint(equalTo: statusBar.bottomAnchor, constant: 8),
            paneStack.leadingAnchor.constraint(equalTo: statusBar.leadingAnchor),
            paneStack.trailingAnchor.constraint(equalTo: statusBar.trailingAnchor),
            paneStack.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -6),
        ])
        updateStatus()
    }

    private func localEdit(_ edit: (inout DisplayState) -> Void) {
        guard stateReady else { return }
        do {
            var next = state
            edit(&next)
            try commit(next)
            paint()
        } catch {
            localError = error.localizedDescription
        }
    }

    private func windowActions() -> [UIAction] {
        var actions = state.windows.enumerated().map { index, window in
            let label = state.ownershipHeld ? nil : window.name?.windowLabel
            return UIAction(title: "Window \(label ?? String(index + 1))", state: window.ref == selectedWindow?.ref ? .on : .off) { [weak self] _ in
                self?.localEdit { $0.selected = window.ref }
            }
        }
        actions.append(UIAction(title: "New Window", image: UIImage(systemName: "plus")) { [weak self] _ in
            self?.localEdit {
                $0.advanceInventory()
                $0.windows.append(DisplayWindow())
                $0.selected = $0.windows.last?.ref
            }
        })
        return actions
    }

    private func paneMenu(_ ref: String) -> UIMenu {
        guard let window = state.windows.firstIndex(where: { $0.panes.contains { $0.ref == ref } }),
              let pane = state.windows[window].panes.firstIndex(where: { $0.ref == ref }) else { return UIMenu(children: []) }
        let current = state.windows[window].panes[pane]
        return UIMenu(children: [
            UIAction(title: "Open URL") { [weak self] _ in self?.openURL(in: ref) },
            UIAction(title: "Back", attributes: (current.current ?? 0) > 0 ? [] : .disabled) { [weak self] _ in
                self?.navigate(ref, by: -1)
            },
            UIAction(title: "Forward", attributes: (current.current ?? current.history.count) + 1 < current.history.count ? [] : .disabled) { [weak self] _ in
                self?.navigate(ref, by: 1)
            },
            UIAction(title: "Split") { [weak self] _ in
                self?.editPane(ref) { state, window, pane in
                    state.advanceInventory()
                    state.windows[window].panes.insert(Pane(), at: pane + 1)
                }
            },
            UIAction(title: "Close", attributes: .destructive) { [weak self] _ in
                self?.editPane(ref) { $0.close(window: $1, pane: $2) }
            },
        ])
    }

    private func editPane(_ ref: String, _ edit: (inout DisplayState, Int, Int) -> Void) {
        guard let window = state.windows.firstIndex(where: { $0.panes.contains { $0.ref == ref } }),
              let pane = state.windows[window].panes.firstIndex(where: { $0.ref == ref }) else { return }
        localEdit { edit(&$0, window, pane) }
    }

    private func navigate(_ ref: String, by delta: Int) {
        editPane(ref) { model, window, pane in
            model.changeEntry(window: window, pane: pane) {
                guard let selected = $0.current, $0.history.indices.contains(selected + delta) else { return }
                $0.current = selected + delta
            }
        }
    }

    private func openURL(in ref: String) {
        prompt(title: "Open URL", placeholder: "https://example.com/", value: nil) { [weak self] input in
            guard let self else { return }
            guard let url = URL(string: input), ["http", "https"].contains(url.scheme ?? ""), url.host != nil else {
                localError = "Enter a complete HTTP or HTTPS URL"
                return
            }
            let entry = Entry(entryId: UUID().uuidString, kind: .url, url: url)
            editPane(ref) { model, window, pane in
                model.changeEntry(window: window, pane: pane) {
                    $0.history.append(entry)
                    $0.current = $0.history.indices.last
                }
            }
        }
    }

    private func editHint() {
        let changeFleet: ((String) -> Void)?
        if state.enrollment != nil {
            changeFleet = { [weak self] input in self?.applyHint(input, changeFleet: true) }
        } else {
            changeFleet = nil
        }
        prompt(title: "Fleet WebSocket URL", placeholder: "ws://service.example:8080/ws",
               value: state.hint?.absoluteString, changeFleet: changeFleet) { [weak self] input in
            self?.applyHint(input, changeFleet: false)
        }
    }

    private func applyHint(_ input: String, changeFleet: Bool) {
        do {
            try setHint(input, reconnect: true, changeFleet: changeFleet)
        } catch {
            localError = error.localizedDescription
        }
    }

    private func setHint(_ input: String, reconnect: Bool, changeFleet: Bool = false) throws {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        var next = state
        if text.isEmpty && !changeFleet {
            next.hint = nil
        } else {
            guard let url = URL(string: text), ["ws", "wss"].contains(url.scheme ?? ""), url.host != nil else {
                throw DemoError("Enter a complete ws:// or wss:// fleet URL")
            }
            next.hint = url
        }
        try commit(next)
        if reconnect { link.changeFleet(at: changeFleet ? next.hint : nil) }
    }

    private func prompt(title: String, placeholder: String, value: String?, changeFleet: ((String) -> Void)? = nil, save: @escaping (String) -> Void) {
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
        alert.addTextField {
            $0.text = value
            $0.placeholder = placeholder
            $0.keyboardType = .URL
            $0.autocorrectionType = .no
            $0.autocapitalizationType = .none
        }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Save", style: .default) { [weak alert] _ in
            save(alert?.textFields?.first?.text ?? "")
        })
        if let changeFleet {
            alert.addAction(UIAlertAction(title: "Join Different Fleet", style: .default) { [weak alert] _ in
                changeFleet(alert?.textFields?.first?.text ?? "")
            })
        }
        present(alert, animated: true)
    }
}
