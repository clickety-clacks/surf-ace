import XCTest

final class SurfAceResizeUITests: XCTestCase {
    @MainActor
    func testOutboundRotationBackgroundAndOfflineDone() throws {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let sketch = app.buttons["hand.draw"].firstMatch
        XCTAssertTrue(sketch.waitForExistence(timeout: 15))
        XCUIDevice.shared.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.windows.firstMatch.frame.width > app.windows.firstMatch.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 10), .completed)
        let rotated = XCTAttachment(screenshot: app.screenshot())
        rotated.name = "Rotated production pane"
        rotated.lifetime = .keepAlways
        add(rotated)
        XCUIDevice.shared.orientation = .portrait
        let portrait = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.windows.firstMatch.frame.height > app.windows.firstMatch.frame.width
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [portrait], timeout: 10), .completed)

        sketch.tap()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.57))
        start.press(forDuration: 0.15, thenDragTo: end)
        XCTAssertTrue(app.buttons["Send"].firstMatch.exists, "Done and Send are distinct choices")
        done.tap()
        XCTAssertFalse(done.exists, "Quiet Done exits the drawing surface")
        XCTAssertTrue(app.buttons["Send"].firstMatch.exists, "The saved view remains sendable")
        let saved = app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch
        if saved.waitForExistence(timeout: 15) {
            XCTAssertTrue(saved.label.contains("Saved on device"), saved.debugDescription)
        } else {
            XCTFail("Offline Done status did not appear")
        }
        let committed = XCTAttachment(screenshot: app.screenshot())
        committed.name = "Offline Done"
        committed.lifetime = .keepAlways
        add(committed)

        XCUIDevice.shared.press(.home)
        let background = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.state == .runningBackground || app.state == .runningBackgroundSuspended
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [background], timeout: 10), .completed)
        app.activate()
        XCTAssertTrue(saved.waitForExistence(timeout: 15))
        let restored = XCTAttachment(screenshot: app.screenshot())
        restored.name = "Foreground restored local annotation"
        restored.lifetime = .keepAlways
        add(restored)
        // specs/notes.md Step 2: send the saved view after quiet Done, without
        // reopening Draw. Relaunch retains this work for later fleet transfer.
        let send = app.buttons["Send"].firstMatch
        XCTAssertTrue(send.exists)
        send.tap()
        let pendingSend = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            saved.exists && saved.label.contains("Saved on device") && saved.label.contains("Send pending")
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [pendingSend], timeout: 15), .completed)
        XCTAssertFalse(done.exists)
        let retry = app.buttons["Retry sync"].firstMatch
        XCTAssertTrue(retry.exists)
        retry.tap()
        XCTAssertTrue(saved.label.contains("Send pending"), saved.debugDescription)
        app.terminate()
        app.launch()
        XCTAssertTrue(saved.waitForExistence(timeout: 15))
        XCTAssertTrue(saved.label.contains("Send pending"), saved.debugDescription)
        // Sending the retained saved view again must neither enter Draw nor
        // conceal an unresolved transfer. Original work remains visible.
        XCTAssertFalse(done.exists)
        XCTAssertTrue(send.exists)
        send.tap()
        let retainedSend = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            saved.exists && saved.label.contains("Saved on device") &&
            (saved.label.contains("Send pending") || saved.label.contains("Retry"))
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [retainedSend], timeout: 15), .completed)
        XCTAssertFalse(done.exists)
        XCTAssertTrue(retry.exists)
        attachRecoveryScreenshot("Offline Send survives relaunch with retry")
        XCUIDevice.shared.orientation = .portrait
    }

    // Qualification precondition: preserve a profile containing a saved view
    // whose journal delivery was receipted before upgrade, then stop its isolated
    // service. Do not draw again or erase Notes/outbox data to seed this case.
    @MainActor
    func testOutboundOfflineSendPriorDeliveredSavedView() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let status = app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        XCTAssertTrue(status.label.contains("Delivered to fleet") || status.label.contains("Saved in fleet"),
                      "Requires the prior-delivered saved-view fixture: " + status.debugDescription)
        let done = app.buttons["Done"].firstMatch
        XCTAssertFalse(done.exists)
        let send = app.buttons["Send"].firstMatch
        XCTAssertTrue(send.exists)
        send.tap()
        let retained = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            status.exists && (status.label.contains("Send pending") ||
                (status.label.contains("Saved on device") && status.label.contains("Retry")))
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [retained], timeout: 15), .completed,
                       "Send must queue the saved original or visibly retain its recovery error")
        XCTAssertFalse(done.exists, "Sending a prior saved view never requires a new drawing")
        XCTAssertTrue(app.buttons["Retry sync"].firstMatch.exists)
        attachRecoveryScreenshot("Prior delivered saved view Send retains pending work or recovery error")
        app.terminate()
        app.launch()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        XCTAssertTrue(status.label.contains("Send pending") ||
                      (status.label.contains("Saved on device") && status.label.contains("Retry")), status.debugDescription)
        XCTAssertFalse(done.exists)
    }

    @MainActor
    func testOutboundOfflineNewWindowAndDone() {
        _ = createAndDrawInOfflineWindow()
    }

    @MainActor
    func testOutboundOfflineNewWindowDoneAndClose() {
        let app = createAndDrawInOfflineWindow()
        closeOutboundWindow(app)
    }

    @MainActor
    func testOutboundClosePendingWindow() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch.waitForExistence(timeout: 15))
        closeOutboundWindow(app)
    }

    @MainActor
    func testOutboundOfflineDoneOnOriginalPane() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.57))
        drawOffline(app, sketch: app.buttons["hand.draw"].firstMatch, start: start, end: end)
    }

    @MainActor
    func testOutboundOfflineDoneInSplitPane() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let sketch = app.buttons.matching(identifier: "hand.draw").element(boundBy: 1)
        XCTAssertTrue(sketch.waitForExistence(timeout: 15))
        let toolbar = sketch.frame
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let start = origin.withOffset(CGVector(dx: toolbar.midX - 48, dy: toolbar.minY - 130))
        let end = origin.withOffset(CGVector(dx: toolbar.midX + 45, dy: toolbar.minY - 60))
        drawOffline(app, sketch: sketch, start: start, end: end)
    }

    @MainActor
    func testOutboundBrowserLinkBackToEarlierURL() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let next = app.links["Open next card"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 15))
        next.tap()
        let linkToFirst = app.links["Visit first card as a link"].firstMatch
        XCTAssertTrue(linkToFirst.waitForExistence(timeout: 15))
        linkToFirst.tap()
        XCTAssertTrue(next.waitForExistence(timeout: 15))
        let restoreToolbar = app.buttons["Restore toolbar"].firstMatch
        if restoreToolbar.exists { restoreToolbar.tap() }
        let back = app.buttons["Browser Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        back.tap()
        XCTAssertTrue(linkToFirst.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("Browser Back restored the second visit")
    }

    @MainActor
    func testOutboundBackAndPDFWhileLinkIsLoading() async throws {
        let streamingGate = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_STREAM_GATE"].flatMap(URL.init(string:)))
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let first = app.links["Open streaming card"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 15))
        first.tap()
        let streaming = app.links["Still streaming"].firstMatch
        XCTAssertTrue(streaming.waitForExistence(timeout: 15))
        let toolbar = app.buttons["Restore toolbar"].firstMatch
        if toolbar.exists { toolbar.tap() }
        let back = app.buttons["Browser Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        back.tap()
        XCTAssertTrue(first.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("Browser Back while the response was still streaming")

        first.tap()
        XCTAssertTrue(streaming.waitForExistence(timeout: 15))
        let (_, response) = try await URLSession.shared.data(from: streamingGate)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        let replaced = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: streaming)
        XCTAssertEqual(XCTWaiter.wait(for: [replaced], timeout: 30), .completed)
        attachRecoveryScreenshot("PDF replaced the still-loading browser visit")
    }

    @MainActor
    func testOutboundHealthyLinkAfterFailedStreamAndFragment() async throws {
        let gate = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_BROWSER_GATE"].flatMap(URL.init(string:)))
        _ = try await openHealthyBrowserSection(gate: gate)
        attachRecoveryScreenshot("Healthy browser page after following its in-document link")
    }

    @MainActor
    func testOutboundArticleLinkBackAndForm() async throws {
        let gate = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_BROWSER_GATE"].flatMap(URL.init(string:)))
        let app = try await openHealthyBrowserSection(gate: gate)

        let openArticle = app.links["Open article at section"].firstMatch
        XCTAssertTrue(openArticle.waitForExistence(timeout: 15))
        openArticle.tap()
        let fromTop = app.links["Read the article from the top"].firstMatch
        XCTAssertTrue(fromTop.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-article-section", at: gate)
        fromTop.tap()

        let submit = app.buttons["Submit article response"].firstMatch
        XCTAssertTrue(submit.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-article-top", at: gate)
        submit.tap()
        let posted = app.staticTexts["Article response received"].firstMatch
        XCTAssertTrue(posted.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-article-form", at: gate)

        let restoreToolbar = app.buttons["Restore toolbar"].firstMatch
        if restoreToolbar.exists { restoreToolbar.tap() }
        let back = app.buttons["Browser Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        back.tap()
        XCTAssertTrue(submit.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-article-first-back", at: gate)
        back.tap()
        XCTAssertTrue(fromTop.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-article-second-back", at: gate)
        attachRecoveryScreenshot("Browser Back restored the original article section")

        let saveDraft = app.buttons["Save browsing draft"].firstMatch
        XCTAssertTrue(saveDraft.waitForExistence(timeout: 15))
        saveDraft.tap()
        let draft = app.staticTexts["Browsing draft retained"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 15))
        let submitAtSection = app.buttons["Submit from this section"].firstMatch
        XCTAssertTrue(submitAtSection.waitForExistence(timeout: 15))
        submitAtSection.tap()
        XCTAssertTrue(posted.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-same-url-form", at: gate)

        if !back.exists && restoreToolbar.exists { restoreToolbar.tap() }
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        back.tap()
        XCTAssertTrue(fromTop.waitForExistence(timeout: 15))
        XCTAssertTrue(draft.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-after-same-url-form-back", at: gate)

        let forward = app.buttons["Browser Forward"].firstMatch
        if !forward.exists && restoreToolbar.exists { restoreToolbar.tap() }
        XCTAssertTrue(forward.waitForExistence(timeout: 15))
        forward.tap()
        try await verifyBrowserProof("capture-after-same-url-form-forward", at: gate)
        XCTAssertTrue(posted.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("Browser Forward restored the submitted form response")

        app.terminate()
        app.launch()
        let unavailable = app.staticTexts["Form response unavailable"].firstMatch
        XCTAssertTrue(unavailable.waitForExistence(timeout: 15))
        XCTAssertFalse(posted.exists)
        XCTAssertFalse(fromTop.exists)
        try await verifyBrowserProof("capture-cold-form-response", at: gate)

        if !back.exists && restoreToolbar.exists { restoreToolbar.tap() }
        XCTAssertTrue(back.waitForExistence(timeout: 15))
        back.tap()
        XCTAssertTrue(submitAtSection.waitForExistence(timeout: 15))
        submitAtSection.tap()
        let followUp = app.links["Open article follow-up"].firstMatch
        XCTAssertTrue(followUp.waitForExistence(timeout: 15))
        followUp.tap()
        let pageBack = app.buttons["Back in the page"].firstMatch
        XCTAssertTrue(pageBack.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-before-page-back", at: gate)
        pageBack.tap()
        XCTAssertTrue(unavailable.waitForExistence(timeout: 15))
        XCTAssertTrue(pageBack.exists)
        try await verifyBrowserProof("capture-after-page-back", at: gate)
    }

    @MainActor
    private func openHealthyBrowserSection(gate: URL) async throws -> XCUIApplication {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        if let environment = ProcessInfo.processInfo.environment["SURF_ACE_PROOF_APP_ENVIRONMENT"] {
            app.launchEnvironment = try JSONDecoder().decode([String: String].self, from: Data(environment.utf8))
        }
        app.launch()

        let start = app.links["Open failing stream"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 15))
        start.tap()
        let recover = app.links["Open the healthy page"].firstMatch
        XCTAssertTrue(recover.waitForExistence(timeout: 15))
        try await verifyBrowserProof("break-stream", at: gate)
        recover.tap()

        let anchor = app.links["Jump to the blue section"].firstMatch
        XCTAssertTrue(anchor.waitForExistence(timeout: 15))
        try await verifyBrowserProof("capture-healthy", at: gate)
        anchor.tap()
        let section = app.staticTexts["Blue section proof"].firstMatch
        let visible = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: section)
        XCTAssertEqual(XCTWaiter.wait(for: [visible], timeout: 15), .completed)
        try await verifyBrowserProof("capture-anchor", at: gate)
        return app
    }

    @MainActor
    private func verifyBrowserProof(_ step: String, at gate: URL) async throws {
        let (_, response) = try await URLSession.shared.data(from: gate.appendingPathComponent(step))
        _ = try XCTUnwrap((response as? HTTPURLResponse).flatMap { $0.statusCode == 204 ? $0 : nil }, step)
    }

    @MainActor
    func testOutboundChooseFleetWithConfirmation() throws {
        let destination = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_FLEET"])
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        if app.state == .notRunning { app.launch() } else { app.activate() }
        let restoreToolbar = app.buttons["Restore toolbar"].firstMatch
        if restoreToolbar.exists && restoreToolbar.isHittable { restoreToolbar.tap() }
        let settings = app.buttons.matching(identifier: "surf-ace-registry-settings")
        XCTAssertTrue(settings.firstMatch.waitForExistence(timeout: 15))
        let field = app.textFields["surf-ace-registry-url-field"]
        for button in settings.allElementsBoundByIndex.reversed() where button.isHittable {
            button.tap()
            if field.waitForExistence(timeout: 3) { break }
        }
        guard field.exists else { return XCTFail("Registry settings did not open in the active window") }
        let clear = app.buttons["Clear saved URL"]
        if clear.isEnabled { clear.tap() }
        field.tap()
        field.typeText(destination)
        XCTAssertEqual(field.value as? String, destination)
        let switchFleet = app.buttons["Switch fleet…"].firstMatch
        XCTAssertTrue(switchFleet.isHittable)
        let confirm = app.buttons["Switch fleet"].firstMatch
        switchFleet.coordinate(withNormalizedOffset: CGVector(dx: 0.13, dy: 0.5)).tap()
        if !confirm.waitForExistence(timeout: 3) { switchFleet.tap() }
        guard confirm.waitForExistence(timeout: 15) else {
            return XCTFail("Registry did not present the deliberate fleet confirmation")
        }
        confirm.tap()
        app.buttons["Done"].firstMatch.tap()
        attachRecoveryScreenshot("Deliberate fleet change through Registry settings")
    }

    @MainActor
    func testOutboundStrokeAfterInFlightRecovery() async throws {
        let refRepair = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_DRAFT_GATE"].flatMap(URL.init(string:)))
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let sketch = app.buttons["hand.draw"].firstMatch
        XCTAssertTrue(sketch.waitForExistence(timeout: 15))
        sketch.tap()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        let (_, response) = try await URLSession.shared.data(from: refRepair)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        let toolbar = done.frame
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: toolbar.midX - 70, dy: toolbar.minY - 155))
            .press(forDuration: 0.15, thenDragTo: origin.withOffset(CGVector(dx: toolbar.midX + 55, dy: toolbar.minY - 65)))
        done.tap()
        let status = app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("A stroke saved on the draft after fleet ref repair")
    }

    @MainActor
    func testOutboundLeaveParkedDrawingOpen() async throws {
        let gate = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_DELTA_GATE"].flatMap(URL.init(string:)))
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let sourcePage = app.staticTexts["Restored fleet content"].firstMatch
        XCTAssertTrue(sourcePage.waitForExistence(timeout: 15))
        let sketch = app.buttons["hand.draw"].firstMatch
        XCTAssertTrue(sketch.waitForExistence(timeout: 15))
        sketch.tap()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.35))
        let finish = app.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.56))
        start.press(forDuration: 0.15, thenDragTo: finish)
        let (_, response) = try await URLSession.shared.data(from: gate)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        XCTAssertTrue(done.exists)
        attachRecoveryScreenshot("A drawing with an acknowledged delta before parking its fleet")
    }

    @MainActor
    func testOutboundFinishParkedDrawingAfterRelaunch() {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 15))
        done.tap()
        let status = app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("Done after relaunch with the original fleet selected")
    }

    @MainActor
    private func closeOutboundWindow(_ app: XCUIApplication) {
        let statusBarAppName = app.coordinate(withNormalizedOffset: CGVector(dx: 0.236, dy: 0.013))
        statusBarAppName.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let close = springboard.buttons["Close-button"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        attachRecoveryScreenshot("Native Close control on the offline window")
        close.tap()
        app.activate()
        XCTAssertTrue(app.staticTexts["Restored fleet content"].firstMatch.waitForExistence(timeout: 15))
        attachRecoveryScreenshot("Original window after discarding the offline window")
    }

    @MainActor
    private func createAndDrawInOfflineWindow() -> XCUIApplication {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        XCTAssertTrue(app.windows.firstMatch.waitForExistence(timeout: 15))
        app.typeKey("n", modifierFlags: .command)
        attachRecoveryScreenshot("Local New Window before fleet recovery")

        let sketch = app.buttons["hand.draw"].firstMatch
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.57))
        drawOffline(app, sketch: sketch, start: start, end: end)
        return app
    }

    @MainActor
    private func drawOffline(_ app: XCUIApplication, sketch: XCUIElement, start: XCUICoordinate, end: XCUICoordinate) {
        XCTAssertTrue(sketch.waitForExistence(timeout: 15))
        sketch.tap()
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        start.press(forDuration: 0.15, thenDragTo: end)
        done.tap()
        let saved = app.descendants(matching: .any).matching(identifier: "annotation.delivery.status").firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 15))
        XCTAssertTrue(saved.label.contains("Saved on device"))
        attachRecoveryScreenshot("Offline Done with a saved drawing")
    }

    @MainActor
    private func attachRecoveryScreenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    func testSupported240PaneKeepsChromeHitRegionsInsideItsTile() throws {
        try preparePopoutWithoutVoiceOver()
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"] = "1"
        app.launchEnvironment["SURF_ACE_POPOUT_PROBE"] = "1"
        app.launchEnvironment["SURF_ACE_NARROW_CHROME_PROBE"] = "1"
        app.launch()
        defer {
            XCUIDevice.shared.orientation = .portrait
            app.terminate()
        }
        XCUIDevice.shared.orientation = .landscapeLeft
        let landscape = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.frame.width > app.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 5), .completed)
        let root = app.otherElements["surf-ace-popout-probe-host"]
        XCTAssertTrue(root.waitForExistence(timeout: 10))
        XCTAssertEqual(root.frame.width, 1000, accuracy: 1)
        let tile = CGRect(x: root.frame.minX, y: root.frame.minY,
                          width: 240, height: root.frame.height)
        let toggle = app.buttons["surf-ace-pane-popout-1"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        func nearest(_ identifier: String) throws -> XCUIElement {
            try XCTUnwrap(app.buttons.matching(identifier: identifier).allElementsBoundByIndex.min {
                hypot($0.frame.midX - toggle.frame.midX, $0.frame.midY - toggle.frame.midY)
                    < hypot($1.frame.midX - toggle.frame.midX, $1.frame.midY - toggle.frame.midY)
            })
        }
        let font = try nearest("FontSize")
        let sketch = try nearest("hand.draw")
        let back = app.buttons["surf-ace-pane-history-back-1"]
        let forward = app.buttons["surf-ace-pane-history-forward-1"]
        let controls = [toggle, font, sketch, back, forward]
        for control in controls {
            XCTAssertTrue(control.isHittable, control.debugDescription)
            XCTAssertGreaterThanOrEqual(control.frame.width, 43)
            XCTAssertGreaterThanOrEqual(control.frame.height, 43)
            XCTAssertGreaterThanOrEqual(control.frame.minX, tile.minX - 1)
            XCTAssertLessThanOrEqual(control.frame.maxX, tile.maxX + 1)
            XCTAssertGreaterThanOrEqual(control.frame.minY, tile.minY - 1)
            XCTAssertLessThanOrEqual(control.frame.maxY, tile.maxY + 1)
        }
        for left in controls.indices {
            for right in controls.indices where right > left {
                XCTAssertTrue(controls[left].frame.intersection(controls[right].frame).isEmpty,
                              "required control hit regions must not overlap")
            }
        }
        font.tap()
        XCTAssertTrue(app.buttons["Reset font size"].waitForExistence(timeout: 5),
                      "the narrow font control actually opens its reachable popover")
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "supported-240-narrow-chrome-and-font-popover"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    func testPopoutRestoreKeepsSessionAndOwnsCoveredPaneInput() throws {
        try preparePopoutWithoutVoiceOver()
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"] = "1"
        app.launchEnvironment["SURF_ACE_POPOUT_PROBE"] = "1"
        app.launch()
        defer {
            XCUIDevice.shared.orientation = .portrait
            app.terminate()
        }
        let toggle = app.buttons["surf-ace-pane-popout-3"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "surf-ace-pane-popout-3").count, 1,
                       "the native toolbar toggle is the sole accessibility target")
        let revision = app.staticTexts["surf-ace-popout-topology"].label
        assertSmallBottomToolbarToggle(toggle, in: app)
        let tiled = toggle.frame
        let contentButton = app.buttons["Increment pane 3"]
        XCTAssertTrue(contentButton.waitForExistence(timeout: 10))
        toggle.tap()
        let expanded = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@ AND label == %@", "Expanded", "Restore"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [expanded], timeout: 5), .completed)
        assertSmallBottomToolbarToggle(toggle, in: app)
        XCTAssertTrue(toggle.isHittable, "Restore stays reachable in the bottom toolbar")
        XCTAssertFalse(app.buttons["surf-ace-pane-popout-1"].isHittable)
        XCTAssertFalse(app.buttons["surf-ace-pane-popout-2"].isHittable)
        XCTAssertLessThan(toggle.frame.minY, tiled.minY, "the selected leaf moves out of its lower tile")
        contentButton.tap()
        XCTAssertTrue(app.staticTexts["Pane 3 clicks 1"].waitForExistence(timeout: 5))
        XCTAssertTrue(toggle.isHittable, "expanded toolbar keeps the same Restore action reachable after content input")
        contentButton.tap()
        XCTAssertTrue(app.staticTexts["Pane 3 clicks 2"].waitForExistence(timeout: 5))
        toggle.tap()
        let restored = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@ AND label == %@", "Tiled", "Pop out"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 5), .completed)
        assertSmallBottomToolbarToggle(toggle, in: app)
        XCTAssertEqual(toggle.frame.minX, tiled.minX, accuracy: 1)
        XCTAssertEqual(toggle.frame.minY, tiled.minY, accuracy: 1)
        XCTAssertTrue(app.staticTexts["Pane 3 clicks 2"].exists, "Restore cannot reload the HTML session")
        XCTAssertTrue(app.buttons["surf-ace-pane-popout-1"].isHittable)
        XCTAssertEqual(app.staticTexts["surf-ace-popout-topology"].label, revision)
        toggle.tap()
        let expandedAgain = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Expanded"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [expandedAgain], timeout: 5), .completed)
        XCUIDevice.shared.orientation = .landscapeLeft
        let rotated = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.frame.width > app.frame.height
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [rotated], timeout: 5), .completed)
        XCTAssertTrue(toggle.isHittable)
        XCTAssertEqual(toggle.label, "Restore")
        assertSmallBottomToolbarToggle(toggle, in: app)
        XCTAssertFalse(app.buttons["surf-ace-pane-popout-1"].isHittable)
        contentButton.tap()
        XCTAssertTrue(app.staticTexts["Pane 3 clicks 3"].waitForExistence(timeout: 5))
        toggle.tap()
        let restoredAfterRotation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Tiled"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [restoredAfterRotation], timeout: 5), .completed)
        XCTAssertGreaterThan(toggle.frame.minY, app.frame.midY,
                             "Restore uses the current nested lower tile after rotation")
        XCTAssertEqual(app.staticTexts["surf-ace-popout-topology"].label, revision)
    }

    @MainActor
    private func assertSmallBottomToolbarToggle(
        _ toggle: XCUIElement, in app: XCUIApplication,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let visual = XCTAttachment(image: toggle.screenshot().image)
        visual.name = "popout-control-\(toggle.label)-\(String(describing: toggle.value))"
        visual.lifetime = .keepAlways
        add(visual)
        // Compare actual accessibility frames with the adjacent shipping controls,
        // rather than duplicating the production size constants in the fixture.
        let fonts = app.buttons.matching(identifier: "FontSize").allElementsBoundByIndex
        let sketches = app.buttons.matching(identifier: "hand.draw").allElementsBoundByIndex
        guard let font = fonts.min(by: {
            hypot($0.frame.midX - toggle.frame.midX, $0.frame.midY - toggle.frame.midY)
                < hypot($1.frame.midX - toggle.frame.midX, $1.frame.midY - toggle.frame.midY)
        }), let sketch = sketches.min(by: {
            hypot($0.frame.midX - toggle.frame.midX, $0.frame.midY - toggle.frame.midY)
                < hypot($1.frame.midX - toggle.frame.midX, $1.frame.midY - toggle.frame.midY)
        }) else {
            XCTFail("toggle must share the font-size/annotation toolbar", file: file, line: line)
            return
        }
        XCTAssertEqual(toggle.frame.midY, font.frame.midY, accuracy: 1, file: file, line: line)
        XCTAssertEqual(toggle.frame.midY, sketch.frame.midY, accuracy: 1, file: file, line: line)
        XCTAssertLessThan(toggle.frame.maxX, font.frame.minX + 1, file: file, line: line)
        XCTAssertEqual(toggle.frame.width, font.frame.width, accuracy: 1, file: file, line: line)
        XCTAssertEqual(toggle.frame.height, font.frame.height, accuracy: 1, file: file, line: line)
        XCTAssertGreaterThan(toggle.frame.midY, app.frame.midY, file: file, line: line)
        XCTAssertFalse(toggle.staticTexts["Restore"].exists, "icon-only control", file: file, line: line)
        XCTAssertFalse(toggle.staticTexts["Pop out"].exists, "icon-only control", file: file, line: line)
    }

    @available(iOS 27.0, *)
    @MainActor
    func testPopoutMovesVoiceOverFocusToRestoreAndHidesCoveredLeaves() throws {
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"] = "1"
        app.launchEnvironment["SURF_ACE_POPOUT_PROBE"] = "1"
        let voiceOver = XCUIDevice.shared.voiceOverService
        try preparePopoutWithoutVoiceOver()
        defer {
            do {
                try voiceOver.disable()
                XCTAssertFalse(voiceOver.isEnabled, "VoiceOver must not leak into later UI checks")
            } catch {
                XCTFail("VoiceOver teardown failed: \(error)")
            }
            app.terminate()
        }
        app.launch()
        let toggle = app.buttons["surf-ace-pane-popout-3"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "surf-ace-pane-popout-3").count, 1,
                       "the native toolbar toggle is the sole accessibility target")
        try voiceOver.enable()
        XCTAssertTrue(voiceOver.isEnabled)
        toggle.tap() // Select the toggle before the VoiceOver activation gesture.
        toggle.doubleTap()
        let expanded = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Expanded"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [expanded], timeout: 5), .completed)
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            (try? voiceOver.currentSpeech().utterance.contains("Restore")) == true
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [focused], timeout: 5), .completed,
                       "wait for actual VoiceOver focus, not only the Expanded model value")
        print("popout_post_expansion_hierarchy=\(app.debugDescription)")
        let focusedSpeech = try voiceOver.currentSpeech().utterance
        XCTAssertTrue(focusedSpeech.contains("Restore"),
                      "expected same Restore control focus, actual speech: \(focusedSpeech)")
        for _ in 0..<8 {
            let utterance = try voiceOver.moveForward().utterance
            XCTAssertFalse(utterance.contains("Increment pane 1"))
            XCTAssertFalse(utterance.contains("Increment pane 2"))
            XCTAssertFalse(utterance.contains("Pop out"), "covered leaf chrome is absent from VoiceOver traversal")
        }
        toggle.tap()
        toggle.doubleTap()
        let restored = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Tiled"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 5), .completed)
    }

    @MainActor
    func testKeyboardFocusCanActivateExpandedRestore() throws {
        try preparePopoutWithoutVoiceOver()
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_XCTEST_HOST_NO_AUTOSTART"] = "1"
        app.launchEnvironment["SURF_ACE_POPOUT_PROBE"] = "1"
        app.launch()
        defer { app.terminate() }
        let toggle = app.buttons["surf-ace-pane-popout-3"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "surf-ace-pane-popout-3").count, 1,
                       "the native toolbar toggle is the sole accessibility target")
        toggle.tap()
        let expanded = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Expanded"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [expanded], timeout: 5), .completed)
        // UI focus-engine queries need not report UIKit first-responder
        // ownership. The mounted-host test proves that ownership directly;
        // this check proves real key delivery activates exactly this control.
        print("popout_keyboard_focus=\(toggle.hasFocus) hierarchy=\(app.debugDescription)")
        app.typeKey(" ", modifierFlags: [])
        let restored = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Tiled"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 5), .completed,
                       "keyboard Restore readback: \(toggle.debugDescription)")
    }

    @MainActor
    private func preparePopoutWithoutVoiceOver() throws {
        if #available(iOS 27.0, *) {
            let voiceOver = XCUIDevice.shared.voiceOverService
            if voiceOver.isEnabled { try voiceOver.disable() }
            XCTAssertFalse(voiceOver.isEnabled, "touch/keyboard fixture starts with VoiceOver disabled")
        }
    }

    func testDragAcrossLocalWebContentChangesSplitWeight() {
        checkDrag(probe: "1", weightIdentifier: "surf-ace-resize-probe-weight")
    }

    func testDragInRealPaneTreeChangesSplitWeight() {
        checkDrag(probe: "tree", weightIdentifier: "surf-ace-resize-tree-weight")
    }

    func testHorizontalDragInRealPaneTreeChangesSplitWeight() {
        checkDrag(probe: "tree-horizontal", weightIdentifier: "surf-ace-resize-tree-weight", horizontal: true)
    }

    func testDragInAuthorityBackedPaneTreeCommitsOnlyAtEnd() {
        checkDrag(probe: "tree-authority", weightIdentifier: "surf-ace-resize-tree-weight")
    }

    func testUnsavedResizeStatusStaysAwayFromBottomPaneIdentity() {
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_RESIZE_PROBE"] = "tree-authority-unsaved"
        app.launch()
        let status = app.staticTexts["surf-ace-resize-unsaved-status"]
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        XCTAssertTrue(app.images["surf-ace-split-resize-handle"].exists)
        XCTAssertLessThan(status.frame.maxX, app.frame.midX)
        XCTAssertLessThan(status.frame.maxY, app.frame.midY)
    }

    @available(iOS 26.0, *)
    @MainActor
    func testAuthorityBackedDragCPUAndHitches() {
        let app = XCUIApplication()
        let options = XCTMeasureOptions.default
        options.iterationCount = 3
        options.invocationOptions = [.manuallyStart, .manuallyStop]
        measure(metrics: [XCTCPUMetric(application: app), XCTHitchMetric(application: app)], options: options) {
            app.launchEnvironment["SURF_ACE_RESIZE_PROBE"] = "tree-authority"
            app.launch()
            let handle = app.images["surf-ace-split-resize-handle"]
            let weight = app.staticTexts["surf-ace-resize-tree-weight"]
            let revision = app.staticTexts["surf-ace-resize-tree-revision"]
            let content = app.staticTexts["surf-ace-resize-authority-content"]
            XCTAssertTrue(handle.waitForExistence(timeout: 10))
            XCTAssertEqual(content.label, "authority content retained")
            let before = Int(revision.label.replacingOccurrences(of: "topology revision ", with: "")) ?? -1
            Thread.sleep(forTimeInterval: 0.5) // Warm the two WebKit panes outside the measured interval.

            let start = handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            let end = start.withOffset(CGVector(dx: 100, dy: 0))
            startMeasuring()
            start.press(forDuration: 0.2, thenDragTo: end)
            let changed = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "label != %@", "first weight 1.000"), object: weight
            )
            XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 5), .completed)
            var previousRevision = ""
            var stableReads = 0
            for _ in 0..<20 {
                let current = revision.label
                stableReads = current == previousRevision ? stableReads + 1 : 0
                if stableReads >= 3 { break }
                previousRevision = current
                Thread.sleep(forTimeInterval: 0.1)
            }
            stopMeasuring()
            let after = Int(revision.label.replacingOccurrences(of: "topology revision ", with: "")) ?? -1
            XCTAssertEqual(content.label, "authority content retained")
            print("resize_metric_iteration initial_revision=\(before) final_revision=\(after)")
            app.terminate()
        }
    }

    private func checkDrag(probe: String, weightIdentifier: String, horizontal: Bool = false) {
        let app = XCUIApplication()
        app.launchEnvironment["SURF_ACE_RESIZE_PROBE"] = probe
        app.launch()

        let weight = app.staticTexts[weightIdentifier]
        let handle = app.images["surf-ace-split-resize-handle"]
        XCTAssertTrue(weight.waitForExistence(timeout: 10))
        XCTAssertTrue(handle.waitForExistence(timeout: 10))
        XCTAssertEqual(weight.label, "first weight 1.000")
        let revision = app.staticTexts["surf-ace-resize-tree-revision"]
        let initialRevision = probe.hasPrefix("tree")
            ? Int(revision.label.replacingOccurrences(of: "topology revision ", with: "")) : nil
        if probe.hasPrefix("tree") { XCTAssertNotNil(initialRevision) }
        let authorityContent = app.staticTexts["surf-ace-resize-authority-content"]
        if probe == "tree-authority" {
            XCTAssertEqual(authorityContent.label, "authority content retained")
        }

        let start = handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let end = start.withOffset(CGVector(dx: horizontal ? 0 : 100, dy: horizontal ? 100 : 0))
        let dragBegan = Date()
        start.press(forDuration: 0.2, thenDragTo: end)

        let changed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label != %@", "first weight 1.000"),
            object: weight
        )
        XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 5), .completed)
        let value = Double(weight.label.replacingOccurrences(of: "first weight ", with: ""))
        XCTAssertNotNil(value)
        XCTAssertGreaterThan(value ?? 0, 1.10, "The full drag must persist, not just the first touch movement")
        let visibleElapsed = Date().timeIntervalSince(dragBegan)
        Thread.sleep(forTimeInterval: 0.5)
        if probe == "tree-authority" {
            XCTAssertEqual(authorityContent.label, "authority content retained")
        }
        if let initialRevision {
            let finalRevision = Int(revision.label.replacingOccurrences(of: "topology revision ", with: ""))
            print("resize_authority_result probe=\(probe) initial_revision=\(initialRevision) final_revision=\(finalRevision ?? -1) visible_elapsed_seconds=\(visibleElapsed)")
        }
        if let initialRevision {
            XCTAssertEqual(
                Int(revision.label.replacingOccurrences(of: "topology revision ", with: "")),
                initialRevision + 1,
                "One completed drag must make one committed topology change"
            )
        }
    }
}
