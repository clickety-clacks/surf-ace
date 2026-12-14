import PDFKit
import UIKit
import WebKit

@MainActor
final class PaneView: UIView, WKNavigationDelegate {
    private let web = WKWebView()
    private let pdf = PDFView()
    private let content = UIView()
    private let badge = UILabel()
    private let notice = UILabel()
    private var navigation: WKNavigation?
    private var failure: String?
    private(set) var loading = false
    private(set) var entry: Entry?
    var changed: ((Entry, Outcome, String?) -> Void)?
    var editMenu: (() -> UIMenu)?

    init() {
        super.init(frame: .zero)
        clipsToBounds = true
        layer.cornerRadius = 8
        backgroundColor = .secondarySystemBackground
        badge.font = .monospacedDigitSystemFont(ofSize: 15, weight: .semibold)
        let controls = UIButton(type: .system)
        controls.setImage(UIImage(systemName: "ellipsis.circle"), for: .normal)
        controls.accessibilityLabel = "Pane actions"
        controls.showsMenuAsPrimaryAction = true
        controls.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] finish in
            finish(self?.editMenu?().children ?? [])
        }])
        let chrome = UIStackView(arrangedSubviews: [badge, controls])
        chrome.spacing = 8
        chrome.isLayoutMarginsRelativeArrangement = true
        chrome.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10)
        controls.setContentHuggingPriority(.required, for: .horizontal)
        controls.setContentHuggingPriority(.required, for: .vertical)
        let column = UIStackView(arrangedSubviews: [chrome, content])
        column.axis = .vertical
        pin(column, to: self)
        content.backgroundColor = .systemBackground
        content.clipsToBounds = true
        web.navigationDelegate = self
        web.isOpaque = true
        pdf.autoScales = true
        for viewer in [web, pdf] {
            pin(viewer, to: content)
            viewer.isHidden = true
        }
        notice.font = .preferredFont(forTextStyle: .body)
        notice.textColor = .secondaryLabel
        notice.backgroundColor = .systemBackground
        notice.textAlignment = .center
        notice.numberOfLines = 0
        pin(notice, to: content)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("PaneView is programmatic") }

    func configure(_ pane: Pane, address: String?, store: StateStore) {
        badge.text = address ?? "Name pending"
        guard entry != pane.entry || notice.text == nil else { return }
        entry = pane.entry
        navigation = nil
        web.stopLoading()
        pdf.document = nil
        failure = nil
        loading = false
        web.isHidden = entry?.kind != .url
        pdf.isHidden = entry?.kind != .pdf
        notice.isHidden = entry != nil
        notice.text = "Empty pane"

        switch entry?.kind {
        case .url:
            loadPage()
        case .pdf:
            guard let entry else { return }
            if let document = PDFDocument(url: store.blob(entry.entryId + ".pdf")), document.pageCount > 0 {
                pdf.document = document
                report(.loaded)
            } else {
                report(.failed, "PDFKit could not open the saved PDF")
            }
        case nil:
            break
        }
    }

    private func loadPage() {
        guard let url = entry?.url else { return }
        notice.isHidden = true
        failure = nil
        loading = true
        navigation = web.load(URLRequest(url: url))
        if navigation == nil { report(.failed, "WebKit could not start navigation") }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard entry?.kind == .url, !web.isHidden else { return }
        if self.navigation == nil {
            self.navigation = navigation
            loading = true
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if navigationResponse.isForMainFrame, let response = navigationResponse.response as? HTTPURLResponse,
           response.statusCode >= 400 {
            decisionHandler(.cancel)
            report(.failed, "Website returned HTTP \(response.statusCode)")
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard self.navigation === navigation else { return }
        self.navigation = nil
        report(.loaded)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail(navigation, error: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail(navigation, error: error)
    }

    private func fail(_ navigation: WKNavigation?, error: Error) {
        guard self.navigation === navigation else { return }
        self.navigation = nil
        report(.failed, error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if entry?.kind == .url { loadPage() }
    }

    private func report(_ outcome: Outcome, _ reason: String? = nil) {
        loading = false
        failure = reason
        if let reason {
            notice.text = reason
            notice.isHidden = false
        }
        if let entry {
            // Configuration can report PDF load synchronously. Defer so the new view
            // is installed before the controller attempts any queued capture.
            DispatchQueue.main.async { [weak self] in
                guard let self, self.entry == entry else { return }
                changed?(entry, outcome, reason)
            }
        }
    }

    func capture(_ finish: @escaping (Swift.Result<UIImage, Error>) -> Void) {
        if let failure {
            finish(.failure(DemoError(failure)))
            return
        }
        guard window != nil, !bounds.isEmpty, !content.bounds.isEmpty else {
            finish(.failure(DemoError("Pane has no visible viewport")))
            return
        }
        let currentBounds = bounds
        let viewport = content.frame
        let imageRect = content.convert(content.bounds, to: self)
        let currentEntry = entry
        let chrome = badge.text
        let finishImage: (UIImage?) -> Void = { [weak self] browserImage in
            guard let self, window != nil, bounds == currentBounds, content.frame == viewport,
                  entry == currentEntry, badge.text == chrome, !loading else {
                finish(.failure(DemoError("Pane presentation changed before capture finished")))
                return
            }
            var rendered = false
            let image = UIGraphicsImageRenderer(bounds: bounds).image { _ in
                rendered = self.drawHierarchy(in: currentBounds, afterScreenUpdates: true)
                browserImage?.draw(in: imageRect)
            }
            if rendered {
                finish(.success(image))
                if let entry { changed?(entry, .displayed, nil) }
            } else {
                finish(.failure(DemoError("UIKit could not capture the visible pane")))
            }
        }
        if entry?.kind == .url {
            let configuration = WKSnapshotConfiguration()
            configuration.rect = web.bounds
            web.takeSnapshot(with: configuration) { image, error in
                if let image { finishImage(image) }
                else { finish(.failure(error ?? DemoError("WebKit returned no snapshot"))) }
            }
        } else {
            finishImage(nil)
        }
    }

    private func pin(_ child: UIView, to parent: UIView) {
        child.translatesAutoresizingMaskIntoConstraints = false
        parent.addSubview(child)
        NSLayoutConstraint.activate([
            child.topAnchor.constraint(equalTo: parent.topAnchor),
            child.bottomAnchor.constraint(equalTo: parent.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: parent.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: parent.trailingAnchor),
        ])
    }
}
