import XCTest
import UIKit
import CoreGraphics
@testable import SurfAce

@MainActor
final class SurfAceTVRenderingTests: XCTestCase {
    func testTerminalKeepsBrightColorsAndResetsStylePerPushedLine() throws {
        let result = SurfAceTVPaneView.terminal("\u{001B}[1;31mred\u{001B}[91mbright\nplain", size: 24)
        XCTAssertEqual(result.string, "redbright\nplain")
        let red = try XCTUnwrap(result.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor)
        let bright = try XCTUnwrap(result.attribute(.foregroundColor, at: 3, effectiveRange: nil) as? UIColor)
        let plain = try XCTUnwrap(result.attribute(.font, at: 10, effectiveRange: nil) as? UIFont)
        XCTAssertNotEqual(red, bright)
        XCTAssertFalse(plain.fontDescriptor.symbolicTraits.contains(.traitBold))
    }
    func testInvalidImagesAreRejectedBeforeRendering() {
        XCTAssertThrowsError(try SurfAceTVPaneView.validate(.image(data: "bm90IGFuIGltYWdl", mediaType: "image/png", alt: nil)))
    }
    func testInvalidPDFsAreRejectedBeforeRendering() {
        XCTAssertThrowsError(try SurfAceTVPaneView.validate(.pdf(data: "bm90IGEgcGRm")))
    }
    func testUnsupportedTypesAreNotNativeContent() {
        XCTAssertThrowsError(try SurfAceTVPaneView.validate(.html(html: "<h1>Hello</h1>", baseURL: nil)))
        XCTAssertThrowsError(try SurfAceTVPaneView.validate(.video(url: "https://example.com/video")))
        XCTAssertThrowsError(try SurfAceTVPaneView.validate(.canvas(color: nil, grid: false)))
    }

    func testSupportedContentRendersAndCapturesOnMountedView() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 80, height: 160)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 80, height: 160))
        }
        let payloads: [(SurfAceContentType, SurfAceFramePayload)] = [
            (.image, .image(data: try XCTUnwrap(image.pngData()).base64EncodedString(), mediaType: "image/png", alt: "Portrait")),
            (.terminal, .terminal(lines: ["\u{001B}[31mred\u{001B}[0m", "second line"], scrollback: 200)),
            (.markdown, .markdown(markdown: "# Heading\n\n**Bold** and `code`\n- item\n| A | B |\n|---|---|\n| 1 | 2 |")),
            (.pdf, .pdf(data: try makePDF().base64EncodedString()))
        ]
        let controller = UIViewController()
        let mount = try TVTestMount(controller)
        defer { mount.close() }
        let view = SurfAceTVPaneView(frame: controller.view.bounds)
        controller.view.addSubview(view)
        var captures: Set<String> = []
        var selectedPage: Int?
        view.onPage = { selectedPage = $0; XCTAssertEqual($1, 2) }
        for (type, payload) in payloads {
            try SurfAceTVPaneView.validate(payload)
            let frame = SurfAceFrame(contentId: "ct_12345678", revision: 1, contentType: type,
                                     payload: payload, reloadSource: nil, title: nil,
                                     scrollable: true, interactive: false)
            view.render(entry: SurfAcePaneEntry.from(frame: frame), restoreViewport: nil)
            view.layoutIfNeeded()
            let snapshot = await view.fetchSnapshot()
            let capture = try XCTUnwrap(snapshot?.imageBase64)
            let renderedImage = try XCTUnwrap(UIImage(data: try XCTUnwrap(Data(base64Encoded: capture))))
            let attachment = XCTAttachment(image: renderedImage)
            attachment.name = "TV-native-\(type.rawValue)"
            attachment.lifetime = .keepAlways
            add(attachment)
            captures.insert(capture)
            if type == .image || type == .pdf {
                try assertCenterColor(in: renderedImage, red: true)
            }
            if type == .pdf {
                view.changePage(1)
                let second = await view.fetchSnapshot()
                let secondBytes = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(second?.imageBase64)))
                try assertCenterColor(in: XCTUnwrap(UIImage(data: secondBytes)), red: false)
                XCTAssertNotEqual(second?.imageBase64, capture)
                XCTAssertEqual(selectedPage, 2)
                view.setContentScale(1.5)
                XCTAssertEqual(selectedPage, 2)
            }
        }
        XCTAssertEqual(captures.count, payloads.count)
        let accepted = await view.fetchSnapshot()
        let invalid = SurfAceFrame(contentId: "invalid-pdf", revision: 2, contentType: .pdf,
            payload: .pdf(data: Data("not a PDF".utf8).base64EncodedString()), reloadSource: nil,
            title: nil, scrollable: true, interactive: false)
        var failure: String?
        view.onPresentation = { _, phase, _ in failure = phase }
        view.render(entry: SurfAcePaneEntry.from(frame: invalid), restoreViewport: nil)
        let afterRejection = await view.fetchSnapshot()
        XCTAssertEqual(failure, "failed")
        XCTAssertEqual(afterRejection?.imageBase64, try XCTUnwrap(accepted?.imageBase64))
    }

    private func assertCenterColor(in image: UIImage, red: Bool) throws {
        let source = try XCTUnwrap(image.cgImage)
        let center = CGRect(x: source.width / 2, y: source.height / 2, width: 1, height: 1)
        let pixel = try XCTUnwrap(source.cropping(to: center))
        let context = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let channels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        XCTAssertGreaterThan(channels[red ? 0 : 2], 180)
        XCTAssertLessThan(channels[red ? 2 : 0], 80)
    }

    private func makePDF() throws -> Data {
        let data = NSMutableData()
        let consumer = try XCTUnwrap(CGDataConsumer(data: data))
        var bounds = CGRect(x: 0, y: 0, width: 300, height: 400)
        let context = try XCTUnwrap(CGContext(consumer: consumer, mediaBox: &bounds, nil))
        for color in [UIColor.red, UIColor.blue] {
            context.beginPDFPage(nil)
            context.setFillColor(color.cgColor)
            context.fill(bounds)
            context.endPDFPage()
        }
        context.closePDF()
        return data as Data
    }
}


/// Capture uses the app host's real foreground scene, even when the host's
/// automatic runtime startup is disabled by the test scheme.
@MainActor
final class TVTestMount {
    let window: UIWindow
    private weak var previousKeyWindow: UIWindow?

    init(_ controller: UIViewController) throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }, "The tvOS application test host needs a foreground scene")
        previousKeyWindow = scene.windows.first { $0.isKeyWindow }
        window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        window.rootViewController = controller
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        controller.view.layoutIfNeeded()
    }

    func close() {
        window.isHidden = true
        window.rootViewController = nil
        previousKeyWindow?.makeKey()
    }
}
