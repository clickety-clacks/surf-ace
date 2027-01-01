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
        // The pane re-renders after rotation (briefly blank, then the restored page). Sketch
        // captures the current source and refuses if it changes mid-capture, so wait for the
        // restored page and its layout to settle before drawing.
        try waitForRestoredPaneAfterRotation(app, sketch: sketch)
        // Sketch ink is checked on screen: the live pane's own orange pixels are the baseline.
        let liveInk = sketchInkPixelCount(app.windows.firstMatch.frame)

        sketch.tap()
        let done = app.buttons["Done"].firstMatch
        guard done.waitForExistence(timeout: 10) else {
            let refusal = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "drawing source")).firstMatch
            throw stopInput("Sketch did not open drawing" + (refusal.exists ? "; the app refused the capture: " + refusal.label : ""))
        }
        // Sample the interior drag area after Sketch opens so the border cannot count as ink.
        let frame = app.windows.firstMatch.frame
        let strokeRegion = CGRect(x: frame.minX + frame.width * 0.24, y: frame.minY + frame.height * 0.31,
                                  width: frame.width * 0.45, height: frame.height * 0.30)
        let frozenInk = sketchInkPixelCount(strokeRegion)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.57))
        start.press(forDuration: 0.15, thenDragTo: end)
        waitForScreenInk("The stroke is drawn on the frozen captured view", in: { strokeRegion }, matching: isSketchInk) {
            $0 > frozenInk + self.minimumSketchInk
        }
        XCTAssertTrue(app.buttons["Send"].firstMatch.exists, "Done and Send are distinct choices")
        done.tap()
        XCTAssertFalse(done.exists, "Quiet Done exits the drawing surface")
        // The ink belongs to the captured view, so it leaves with it and never floats over
        // the live page, before or after the page scrolls.
        assertNoSketchInkOverLivePane(app, baseline: liveInk, "after quiet Done")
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
        assertNoSketchInkOverLivePane(app, baseline: liveInk, "with Send pending")
        let retry = app.buttons["Retry sync"].firstMatch
        XCTAssertTrue(retry.exists)
        retry.tap()
        XCTAssertTrue(saved.label.contains("Send pending"), saved.debugDescription)
        app.terminate()
        app.launch()
        XCTAssertTrue(saved.waitForExistence(timeout: 15))
        XCTAssertTrue(saved.label.contains("Send pending"), saved.debugDescription)
        assertNoSketchInkOverLivePane(app, baseline: liveInk, "after relaunch with Send pending")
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
        // The pane's Notes marker reopens the saved capture with the ink still on what it marked.
        assertSavedSketchViewKeepsInk(app)
        // specs/notes.md Step 3: the composer extends this offline journey. The
        // Step 1/2 saved view above stays untouched while notes are written.
        try exerciseOfflineNotesComposer(app, legacyStatus: saved)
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

    // Qualification precondition: with the isolated service running, seed one open
    // note through the public Notes protocol before launch (notes.save with uploads,
    // as packages/allocator/exercise-notes.mjs does). Its revision has two views with
    // different context URLs and distinct clean/marked images. Send its first view and
    // answer that request A (notes.send, notes.accept, notes.reply), then send its second
    // view as the newest request B, left unanswered. Pass the seeded text,
    // both URLs and the reply as JSON keys text, firstURL, secondURL and reply in
    // SURF_ACE_PROOF_TWO_VIEW_NOTE. Do not reseed between launches.
    @MainActor
    func testOutboundTwoViewSavedRevisionEditAndSend() throws {
        let encoded = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_PROOF_TWO_VIEW_NOTE"])
        let seed = try JSONDecoder().decode([String: String].self, from: Data(encoded.utf8))
        let noteText = try XCTUnwrap(seed["text"]), reply = try XCTUnwrap(seed["reply"])
        let firstURL = try XCTUnwrap(seed["firstURL"]), secondURL = try XCTUnwrap(seed["secondURL"])
        XCTAssertNotEqual(firstURL, secondURL, "The fixture's views need distinct contexts")
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        openNotes(app)
        let fleetNote = app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH 'notes-saved-' AND label CONTAINS %@", noteText)).firstMatch
        if !fleetNote.waitForExistence(timeout: 15) { app.buttons["Refresh notes"].tap() }
        XCTAssertTrue(fleetNote.waitForExistence(timeout: 30), "Recent notes lists the fleet's two-view revision")
        let parentId = fleetNote.identifier
        let priorSaved = noteIdentifiers(app, prefix: "notes-saved-")
        let status = app.staticTexts.matching(identifier: "notes-status").firstMatch

        // Browsing: each saved view shows its own original, context and replies.
        fleetNote.tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertTwoViewParent(app, status: status, firstURL: firstURL, secondURL: secondURL, reply: reply)

        // Sending the answered first view again reuses request A: its answer and reply stay,
        // and the newer request B on the second view is untouched.
        selectSavedView(app, "View 1")
        let savedViewControls = app.scrollViews.containing(.staticText, identifier: "notes-status").firstMatch
        savedViewControls.buttons["Send"].tap()
        assertRequestAReused(app, status: status, reply: reply)
        savedViewControls.buttons["Retry sync"].tap()
        assertRequestAReused(app, status: status, reply: reply)
        assertTwoViewParent(app, status: status, firstURL: firstURL, secondURL: secondURL, reply: reply)

        // Edit the second view only; Done saves a child that keeps both views.
        selectSavedView(app, "View 2")
        XCTAssertEqual(savedContextURL(app), secondURL)
        app.buttons["Edit saved view"].tap()
        let canvas = app.descendants(matching: .any).matching(identifier: "notes-canvas").firstMatch
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertEqual(app.textViews.matching(identifier: "notes-text").firstMatch.value as? String, noteText)
        let baseline = inkPixelCount(canvas)
        try drawStroke(on: canvas)
        waitForInk(canvas, "Ink on the selected saved view") { $0 > baseline + self.minimumInk }
        app.buttons["notes-done"].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertQuiet(status, "Done on the child never sends")
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "notes-view-picker").firstMatch.exists,
                      "The child revision keeps both saved views")
        XCTAssertEqual(savedContextURL(app), secondURL, "Done returns to the edited view")
        selectSavedView(app, "View 1")
        XCTAssertEqual(savedContextURL(app), firstURL, "The untouched view keeps its context")
        XCTAssertTrue(app.images["Original saved view"].exists, "The untouched view keeps its original image")
        XCTAssertFalse(app.staticTexts[reply].exists, "The parent's reply stays with the parent's request")
        assertQuiet(status, "The child's untouched view has no request")
        attachRecoveryScreenshot("Child revision keeps the untouched first view")

        // Send the edited view: the request belongs to that view only, through retry.
        selectSavedView(app, "View 2")
        let sendButton = app.scrollViews.containing(.staticText, identifier: "notes-status").firstMatch.buttons["Send"]
        sendButton.tap()
        assertSendRequested(status)
        let retry = app.scrollViews.containing(.staticText, identifier: "notes-status").firstMatch.buttons["Retry sync"]
        retry.tap()
        assertSendRequested(status)
        selectSavedView(app, "View 1")
        assertQuiet(status, "Sending one view leaves the other view unrequested")
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        let child = noteIdentifiers(app, prefix: "notes-saved-").subtracting(priorSaved)
        XCTAssertEqual(child.count, 1, "Edit saves one child revision")
        let childId = try XCTUnwrap(child.first)
        app.buttons[parentId].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertTwoViewParent(app, status: status, firstURL: firstURL, secondURL: secondURL, reply: reply)
        attachRecoveryScreenshot("Parent revision unchanged after child Done and Send")

        // Relaunch readback keeps both revisions, both views and the per-view request.
        closeNotes(app)
        app.terminate()
        app.launch()
        openNotes(app)
        XCTAssertTrue(app.buttons[childId].waitForExistence(timeout: 15))
        app.buttons[childId].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        selectSavedView(app, "View 2")
        XCTAssertEqual(savedContextURL(app), secondURL)
        assertSendRequested(status)
        selectSavedView(app, "View 1")
        XCTAssertEqual(savedContextURL(app), firstURL)
        XCTAssertTrue(app.images["Original saved view"].exists)
        assertQuiet(status, "The untouched view stays unrequested after relaunch")
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons[parentId].waitForExistence(timeout: 15))
        app.buttons[parentId].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertTwoViewParent(app, status: status, firstURL: firstURL, secondURL: secondURL, reply: reply)
        closeNotes(app)
    }

    @MainActor
    private func assertTwoViewParent(_ app: XCUIApplication, status: XCUIElement,
                                     firstURL: String, secondURL: String, reply: String) {
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "notes-view-picker").firstMatch.exists,
                      "A two-view revision offers both views")
        selectSavedView(app, "View 1")
        XCTAssertEqual(savedContextURL(app), firstURL)
        XCTAssertTrue(app.images["Original saved view"].exists)
        XCTAssertTrue(app.staticTexts[reply].exists, "The answered first view shows its reply")
        XCTAssertTrue(status.label.contains("Answered"), status.label)
        selectSavedView(app, "View 2")
        XCTAssertEqual(savedContextURL(app), secondURL)
        XCTAssertTrue(app.images["Original saved view"].exists)
        XCTAssertFalse(app.staticTexts[reply].exists, "A reply belongs only to its own view's request")
        XCTAssertTrue(status.label.contains("Sent ·") || status.label.contains("Send pending"),
                      "The second view keeps its own unanswered request B: " + status.label)
        XCTAssertFalse(status.label.contains("Answered"), status.label)
    }

    // A repeated Send on an answered view must keep that view's request, not open a new one.
    @MainActor
    private func assertRequestAReused(_ app: XCUIApplication, status: XCUIElement, reply: String) {
        let answered = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            status.exists && status.label.contains("Answered") && app.staticTexts[reply].exists
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [answered], timeout: 15), .completed,
                       "Send on the answered view reuses its request and reply: " + status.label)
        XCTAssertFalse(status.label.contains("Send pending"), status.label)
        XCTAssertFalse(status.label.contains("Sent ·"), status.label)
    }

    @MainActor
    private func selectSavedView(_ app: XCUIApplication, _ label: String) {
        let picker = app.descendants(matching: .any).matching(identifier: "notes-view-picker").firstMatch
        XCTAssertTrue(picker.waitForExistence(timeout: 15))
        picker.tap()
        let choice = app.buttons[label].firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 10), "The view picker offers " + label)
        choice.tap()
    }

    @MainActor
    private func assertSendRequested(_ status: XCUIElement) {
        let requested = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            status.exists && (status.label.contains("Send pending") || status.label.contains("Sent ·") ||
                status.label.contains("Retry"))
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [requested], timeout: 15), .completed,
                       "Send keeps a request for the selected view: " + status.label)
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
    func testOutboundBrowserLinkBackToEarlierURL() throws {
        let app = XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce")
        app.launch()
        let next = app.links["Open next card"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 15))
        // specs/notes.md Step 3: a note captured on the first card keeps that
        // capture while the user follows a link in the same pane.
        let firstCardDraft = try beginPrivateNoteBeforePaneNavigation(app)
        next.tap()
        let linkToFirst = app.links["Visit first card as a link"].firstMatch
        XCTAssertTrue(linkToFirst.waitForExistence(timeout: 15))
        assertDraftKeepsCaptureAfterPaneNavigation(app, draftId: firstCardDraft)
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

    // MARK: Notes composer (specs/notes.md Step 3)

    // Continues the offline journey after its Step 1/2 saved view was sent and
    // relaunched. The fleet stays unavailable, so every save remains on device.
    @MainActor
    private func exerciseOfflineNotesComposer(_ app: XCUIApplication, legacyStatus: XCUIElement) throws {
        openNotes(app)
        // The Step 1/2 saved drawing stays listed in recent saved views.
        let priorSaved = noteIdentifiers(app, prefix: "notes-saved-")
        XCTAssertFalse(priorSaved.isEmpty, "Recent notes must retain the earlier saved drawing")
        let priorDrafts = noteIdentifiers(app, prefix: "notes-resume-")

        // Blank sheet: an empty canvas with no captured pane; Cancel discards it quietly.
        app.buttons["notes-blank"].tap()
        let canvas = app.descendants(matching: .any).matching(identifier: "notes-canvas").firstMatch
        XCTAssertTrue(canvas.waitForExistence(timeout: 15), "Blank sheet opens the composer")
        XCTAssertFalse(app.staticTexts[newPaneViewMessage].exists)
        let blankBaseline = inkPixelCount(canvas)
        try drawStroke(on: canvas)
        waitForInk(canvas, "Blank sheet accepts ink") { $0 > blankBaseline + self.minimumInk }
        attachRecoveryScreenshot("Notes blank sheet with ink")
        composerButton(app, "Cancel").tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-resume-"), priorDrafts, "Cancel removes only that draft")
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-saved-"), priorSaved, "Cancel saves and sends nothing")

        // New note on this view: ink, stroke erase, erase all, undo and typed text.
        app.buttons["notes-new"].tap()
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertFalse(app.staticTexts[newPaneViewMessage].exists, "An unchanged pane offers no separate view")
        let undo = composerButton(app, "Undo")
        XCTAssertFalse(undo.isEnabled, "A fresh note starts empty even on a previously marked view")
        let baseline = inkPixelCount(canvas)
        try drawStroke(on: canvas)
        waitForInk(canvas, "Composer ink is drawn on the captured view") { $0 > baseline + self.minimumInk }
        XCTAssertTrue(undo.isEnabled)
        composerButton(app, "Erase stroke").tap()
        try drag(on: canvas, from: CGVector(dx: 0.45, dy: 0.05), to: CGVector(dx: 0.45, dy: 0.95))
        waitForInk(canvas, "Erase stroke removes the crossed stroke") { $0 <= baseline + self.minimumInk }
        composerButton(app, "Draw").tap()
        undo.tap()
        waitForInk(canvas, "Undo restores the erased stroke") { $0 > baseline + self.minimumInk }
        composerButton(app, "Erase ink").tap()
        waitForInk(canvas, "Erase ink clears every stroke") { $0 <= baseline + self.minimumInk }
        undo.tap()
        waitForInk(canvas, "Undo restores ink after Erase ink") { $0 > baseline + self.minimumInk }
        let text = app.textViews.matching(identifier: "notes-text").firstMatch
        text.tap()
        text.typeText(offlineDraftPrefix)
        XCTAssertEqual(text.value as? String, offlineDraftPrefix)
        try dismissComposerKeyboard(app)
        let firstInk = inkPixelCount(canvas)
        attachRecoveryScreenshot("Notes composer with typed text and ink")

        // Closing the sheet parks the draft. Reopening it straight away and editing
        // further must keep the newest text and ink; an earlier park never overwrites them.
        closeNotes(app)
        openNotes(app)
        let closed = noteIdentifiers(app, prefix: "notes-resume-").subtracting(priorDrafts)
        XCTAssertEqual(closed.count, 1, "Close retains one private draft")
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-saved-"), priorSaved, "Close saves and sends nothing")
        let draft = try XCTUnwrap(closed.first)
        app.buttons[draft].tap()
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertEqual(text.value as? String, offlineDraftPrefix, "Reopen restores the closed draft")
        text.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.9)).tap()
        text.typeText(offlineDraftSuffix)
        XCTAssertEqual(text.value as? String, offlineNoteText)
        try dismissComposerKeyboard(app)
        try drag(on: canvas, from: CGVector(dx: 0.2, dy: 0.8), to: CGVector(dx: 0.7, dy: 0.85))
        waitForInk(canvas, "A second stroke is added after reopening") { $0 > firstInk + self.minimumInk }
        let newestInk = inkPixelCount(canvas)
        closeNotes(app)
        openNotes(app)
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-resume-").subtracting(priorDrafts), [draft],
                       "Close and reopen keep the same single draft")
        app.buttons[draft].tap()
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertEqual(text.value as? String, offlineNoteText, "Reopen shows the newest text, not an earlier park")
        waitForInk(canvas, "Reopen shows the newest ink, not an earlier park") { $0 > newestInk - self.minimumInk }
        attachRecoveryScreenshot("Newest draft text and ink after Close and reopen")

        // Park is private and quiet; the newest draft resumes after relaunch.
        composerButton(app, "Park").tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-resume-").subtracting(priorDrafts), [draft],
                       "Park retains one private draft")
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-saved-"), priorSaved, "Park saves and sends nothing")
        app.terminate()
        app.launch()
        XCTAssertTrue(legacyStatus.waitForExistence(timeout: 15))
        openNotes(app)
        let resume = app.buttons[draft]
        XCTAssertTrue(resume.waitForExistence(timeout: 15), "The parked draft survives relaunch")
        resume.tap()
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertEqual(text.value as? String, offlineNoteText, "Resume restores the newest typed text")
        waitForInk(canvas, "Resume restores the newest ink") { $0 > newestInk - self.minimumInk }

        // Quiet Done saves a revision on the device and creates no request.
        app.buttons["notes-done"].tap()
        let status = app.staticTexts.matching(identifier: "notes-status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        XCTAssertTrue(status.label.contains("Saved on device"), status.label)
        assertQuiet(status, "Done never sends")
        XCTAssertTrue(app.images["Original saved view"].exists, "The saved view shows its original image")
        XCTAssertTrue(app.staticTexts[offlineNoteText].exists)
        let savedContext = savedContextURL(app)
        attachRecoveryScreenshot("Composer Done saved on device without a request")
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons[draft].exists, "Done consumes the private draft")
        let original = noteIdentifiers(app, prefix: "notes-saved-").subtracting(priorSaved)
        XCTAssertEqual(original.count, 1, "Done creates one saved revision")
        let originalId = try XCTUnwrap(original.first)
        closeNotes(app)
        let marker = app.buttons.matching(identifier: "surf-ace-notes").firstMatch
        XCTAssertTrue(marker.waitForExistence(timeout: 15))
        XCTAssertEqual(marker.label, "Saved notes", "The pane marker shows saved notes on this view")

        // The pane marker reopens the saved view for this pane directly.
        marker.tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15), "The pane marker reopens its saved view")
        XCTAssertTrue(app.staticTexts[offlineNoteText].exists)
        XCTAssertTrue(app.staticTexts["Replies to this saved view"].exists, "The saved view shows its replies section")
        assertQuiet(status, "Reopening a saved view never sends")

        // Explicit Edit creates a child of the saved original; Send requests the child only.
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        app.buttons[originalId].tap()
        app.buttons["Edit saved view"].tap()
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        XCTAssertEqual(text.value as? String, offlineNoteText, "Edit starts from the saved text")
        waitForInk(canvas, "Edit starts from the saved ink on its clean view") { $0 > baseline + self.minimumInk }
        XCTAssertFalse(app.staticTexts[newPaneViewMessage].exists)
        text.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.9)).tap()
        text.typeText(revisionSuffix)
        try dismissComposerKeyboard(app)
        app.buttons["notes-send"].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertSendRetained(status)
        XCTAssertTrue(app.staticTexts[offlineNoteText + revisionSuffix].exists)
        XCTAssertEqual(savedContextURL(app), savedContext, "The child keeps the original capture context")
        let retry = app.scrollViews.containing(.staticText, identifier: "notes-status").firstMatch.buttons["Retry sync"]
        XCTAssertTrue(retry.exists)
        retry.tap()
        assertSendRetained(status)
        attachRecoveryScreenshot("Edited child Send pending with retry")
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        let child = noteIdentifiers(app, prefix: "notes-saved-").subtracting(priorSaved).subtracting(original)
        XCTAssertEqual(child.count, 1, "Edit saves a separate child revision")
        let childId = try XCTUnwrap(child.first)
        assertOriginalUnchanged(app, originalId: originalId, status: status)

        // Relaunch readback: same revisions, the child's request retained, the original untouched.
        closeNotes(app)
        app.terminate()
        app.launch()
        XCTAssertTrue(legacyStatus.waitForExistence(timeout: 15))
        XCTAssertTrue(legacyStatus.label.contains("Send pending") || legacyStatus.label.contains("Retry"),
                      "The Step 2 saved view keeps its pending Send: " + legacyStatus.label)
        openNotes(app)
        XCTAssertTrue(noteIdentifiers(app, prefix: "notes-saved-").isSuperset(of: priorSaved.union([originalId, childId])))
        app.buttons[childId].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertSendRetained(status)
        XCTAssertEqual(savedContextURL(app), savedContext)
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        assertOriginalUnchanged(app, originalId: originalId, status: status)
        attachRecoveryScreenshot("Composer revisions after relaunch")
        closeNotes(app)
    }

    // Parks a note captured on the pane's current page and returns its draft identifier.
    @MainActor
    private func beginPrivateNoteBeforePaneNavigation(_ app: XCUIApplication) throws -> String {
        openNotes(app)
        let priorDrafts = noteIdentifiers(app, prefix: "notes-resume-")
        let priorSaved = noteIdentifiers(app, prefix: "notes-saved-")
        app.buttons["notes-new"].tap()
        let canvas = app.descendants(matching: .any).matching(identifier: "notes-canvas").firstMatch
        XCTAssertTrue(canvas.waitForExistence(timeout: 15))
        let baseline = inkPixelCount(canvas)
        try drawStroke(on: canvas)
        waitForInk(canvas, "Ink on the first card capture") { $0 > baseline + self.minimumInk }
        let text = app.textViews.matching(identifier: "notes-text").firstMatch
        text.tap()
        text.typeText(paneNoteText)
        try dismissComposerKeyboard(app)
        composerButton(app, "Park").tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        let parked = noteIdentifiers(app, prefix: "notes-resume-").subtracting(priorDrafts)
        XCTAssertEqual(parked.count, 1)
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-saved-"), priorSaved, "Park saves and sends nothing")
        closeNotes(app)
        return parked.first ?? ""
    }

    // After the pane navigated, the parked note keeps its capture and the new page is offered separately.
    @MainActor
    private func assertDraftKeepsCaptureAfterPaneNavigation(_ app: XCUIApplication, draftId: String) {
        openNotes(app)
        let priorDrafts = noteIdentifiers(app, prefix: "notes-resume-")
        let priorSaved = noteIdentifiers(app, prefix: "notes-saved-")
        XCTAssertTrue(priorDrafts.contains(draftId))
        app.buttons[draftId].tap()
        let banner = app.staticTexts[newPaneViewMessage]
        XCTAssertTrue(banner.waitForExistence(timeout: 15), "The composer reports the pane's new view")
        let text = app.textViews.matching(identifier: "notes-text").firstMatch
        XCTAssertEqual(text.value as? String, paneNoteText, "New pane content does not replace the draft")
        let canvas = app.descendants(matching: .any).matching(identifier: "notes-canvas").firstMatch
        let capturedInk = inkPixelCount(canvas)
        XCTAssertGreaterThan(capturedInk, minimumInk, "The draft keeps its ink on the original capture")
        attachRecoveryScreenshot("Draft keeps the first card after the pane navigated")

        // The current view opens as a separate fresh draft.
        app.buttons["Park and open current view"].tap()
        let fresh = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            text.exists && (text.value as? String ?? "").isEmpty && !banner.exists
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [fresh], timeout: 15), .completed, "Current view starts an empty note")
        attachRecoveryScreenshot("Separate note on the pane's new view")
        composerButton(app, "Cancel").tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-resume-"), priorDrafts, "Cancel keeps the parked original")

        // Quiet Done saves the original capture, not the new page.
        app.buttons[draftId].tap()
        XCTAssertTrue(banner.waitForExistence(timeout: 15))
        XCTAssertEqual(text.value as? String, paneNoteText)
        app.buttons["notes-done"].tap()
        let status = app.staticTexts.matching(identifier: "notes-status").firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertQuiet(status, "Done after pane navigation never sends")
        XCTAssertTrue(app.staticTexts[paneNoteText].exists)
        XCTAssertTrue(app.images["Original saved view"].exists)
        attachRecoveryScreenshot("Saved first card note after pane navigation")
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons[draftId].exists)
        XCTAssertEqual(noteIdentifiers(app, prefix: "notes-saved-").subtracting(priorSaved).count, 1)
        closeNotes(app)
    }

    private let newPaneViewMessage = "The pane has a new view. This note still holds its original capture."
    private let offlineDraftPrefix = "Composer offline"
    private let offlineDraftSuffix = " note"
    private var offlineNoteText: String { offlineDraftPrefix + offlineDraftSuffix }
    private let revisionSuffix = " revised"
    private let paneNoteText = "First card note"
    private let minimumInk = 30
    // A 4pt stroke across a third of the pane covers thousands of pixels; this leaves antialiasing margin.
    private let minimumSketchInk = 200

    @MainActor
    private func openNotes(_ app: XCUIApplication) {
        let marker = app.buttons.matching(identifier: "surf-ace-notes").firstMatch
        if !marker.waitForExistence(timeout: 5) {
            let restore = app.buttons["Restore toolbar"].firstMatch
            if restore.exists { restore.tap() }
        }
        XCTAssertTrue(marker.waitForExistence(timeout: 15), "The pane offers its Notes marker")
        marker.tap()
        // A pane with a saved note opens that saved view first; the list is one step back.
        let library = app.buttons["notes-new"]
        let savedView = app.buttons["Recent notes"]
        let opened = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            library.exists || savedView.exists
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [opened], timeout: 15), .completed, "The Notes sheet opens")
        if !library.exists {
            XCTAssertTrue(app.staticTexts.matching(identifier: "notes-status").firstMatch.exists)
            savedView.tap()
        }
        XCTAssertTrue(library.waitForExistence(timeout: 15))
    }

    @MainActor
    private func closeNotes(_ app: XCUIApplication) {
        let close = app.navigationBars.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        close.tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: close)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 10), .completed)
    }

    @MainActor
    private func noteIdentifiers(_ app: XCUIApplication, prefix: String) -> Set<String> {
        Set(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
            .allElementsBoundByIndex.map(\.identifier))
    }

    // Editor controls are scoped to the composer so pane and keyboard buttons never match.
    @MainActor
    private func composerButton(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.scrollViews.containing(.textView, identifier: "notes-text").firstMatch.buttons[label]
    }

    private enum KeyboardPresence: Equatable {
        case absent, offScreen, onScreen, unknown
        var clear: Bool { self == .absent || self == .offScreen }
    }

    private func usable(_ rect: CGRect) -> Bool {
        !rect.isNull && !rect.isInfinite && rect.width.isFinite && rect.height.isFinite &&
            rect.minX.isFinite && rect.minY.isFinite && rect.width >= 1 && rect.height >= 1
    }

    // Classifies the software keyboard against the current app window. A keyboard element
    // can stay in the hierarchy with its frame below the window (off screen), or collapsed to
    // zero height on the window's bottom edge: after a dismissal on an iPad Pro 13-inch in
    // portrait it reported {0, 1376, 1032, 0} in window {0, 0, 1032, 1376}, and the screen
    // showed no keyboard. Only that collapsed shape (finite, at least as wide as the window,
    // no height, lying on or below the bottom edge) counts as off screen. Any other missing
    // or unusable geometry is unknown, never treated as hidden.
    @MainActor
    private func keyboardPresence(_ app: XCUIApplication) -> KeyboardPresence {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return .absent }
        let window = app.windows.firstMatch
        guard window.exists, usable(window.frame) else { return .unknown }
        let board = keyboard.frame, screen = window.frame
        if !board.isNull, !board.isInfinite, board.minX.isFinite, board.minY.isFinite,
           board.width.isFinite, board.height == 0, board.minY >= screen.maxY,
           board.minX <= screen.minX, board.maxX >= screen.maxX {
            return .offScreen
        }
        guard usable(board) else { return .unknown }
        return usable(board.intersection(screen)) ? .onScreen : .offScreen
    }

    // A tap target in screen coordinates, anchored at the app frame's origin.
    @MainActor
    private func screenCoordinate(_ app: XCUIApplication, _ point: CGPoint) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: point.x - app.frame.minX, dy: point.y - app.frame.minY))
    }

    // Where to tap the docked iPad keyboard's Hide keyboard key, or nil when its drawn position
    // is not established. A key whose centre lies inside the current keyboard is tapped at that
    // centre: a run on an iPad Pro 13-inch in portrait reported the key at {881, 1290, 151.5, 68}
    // with the keyboard at {0, 1028, 1032, 345}, so its right edge overhangs the keyboard by 0.5 pt
    // while its centre (956.75, 1324) is on the bottom-right key. The one
    // reconstruction accepted is inferred across two runs on an iPad Pro 13-inch in portrait,
    // not measured within one: an earlier run reported the key at {881, 1638, 151.5, 68}, and a
    // later run had the keyboard at y 1028-1373 (height 345) with the key drawn at x 884-1028,
    // y 1291-1352 (that run did not log the key's frame). Moving the earlier key frame up by
    // one keyboard height lands it on the drawn key. Here that mapping is only applied to
    // geometry sampled live: the key frame is moved up by the sampled keyboard's height and
    // accepted only if it then sits in the keyboard's bottom-right corner. Any other placement,
    // orientation or keyboard shape returns nil, and the caller stops.
    @MainActor
    private func hideKeyTapPoint(_ app: XCUIApplication) -> CGPoint? {
        let keyboard = app.keyboards.firstMatch
        let window = app.windows.firstMatch
        let hide = keyboard.buttons.matching(NSPredicate(format: "label IN %@",
            ["Hide keyboard", "Dismiss keyboard", "dismiss"])).firstMatch
        guard keyboard.exists, window.exists, hide.exists else { return nil }
        let board = keyboard.frame, screen = window.frame, key = hide.frame
        guard usable(board), usable(screen), usable(key), screen.contains(board) else { return nil }
        let centre = CGPoint(x: key.midX, y: key.midY)
        if board.contains(centre) { return centre }
        // Portrait window with a docked, full-width keyboard at its bottom edge.
        guard screen.height > screen.width, abs(board.maxY - screen.maxY) <= 8,
              abs(board.width - screen.width) <= 1 else { return nil }
        // A key-sized frame flush with the keyboard's right edge, lying exactly one keyboard
        // height below a bottom-row position.
        let drawn = key.offsetBy(dx: 0, dy: -board.height)
        guard key.minY >= board.maxY, abs(key.maxX - board.maxX) <= 2,
              (60...76).contains(key.height), (120...200).contains(key.width),
              drawn.minX >= board.minX, drawn.minY >= board.minY, drawn.maxY <= board.maxY,
              board.maxY - drawn.maxY <= 24 else { return nil }
        return CGPoint(x: drawn.midX, y: drawn.midY)
    }

    // Hides the software keyboard and waits until it is absent or wholly off screen, so
    // later canvas gestures cannot land on keys. A hardware-keyboard simulator shows none.
    @MainActor
    private func dismissComposerKeyboard(_ app: XCUIApplication) throws {
        // Let the keyboard settle: absent, off screen, or with a placeable hide key.
        let settled = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let presence = self.keyboardPresence(app)
            return presence.clear || (presence == .onScreen && self.hideKeyTapPoint(app) != nil)
        }, object: nil)
        _ = XCTWaiter.wait(for: [settled], timeout: 3)
        let presence = keyboardPresence(app)
        if presence.clear { return }
        if presence == .onScreen {
            // A user dismisses the iPad keyboard with its Hide keyboard key; tap where it is drawn.
            // XCUIElement.tap() would first ask accessibility to scroll the key into view, which
            // fails for keyboard keys. A drag on the composer caption was shown not to dismiss it.
            guard let point = hideKeyTapPoint(app) else {
                throw stopInput("The on-screen keyboard offers no placeable Hide keyboard key: keyboard " +
                    "\(app.keyboards.firstMatch.frame) in window \(app.windows.firstMatch.frame)")
            }
            screenCoordinate(app, point).tap()
        }
        // Unknown geometry gets no input; it must resolve to absent or off screen like any other state.
        let hidden = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            self.keyboardPresence(app).clear
        }, object: nil)
        guard XCTWaiter.wait(for: [hidden], timeout: 10) == .completed else {
            throw stopInput("The software keyboard must be absent or off screen before drawing: \(keyboardPresence(app))")
        }
    }

    @MainActor private var surfAce: XCUIApplication { XCUIApplication(bundleIdentifier: "co.clicketyclacks.SurfAce") }

    // The part of the canvas actually visible inside the composer sheet, above any keyboard.
    // Gestures and ink counts use only this region; the canvas can extend past the sheet.
    @MainActor
    private func visibleCanvasRect(_ canvas: XCUIElement) -> CGRect {
        let app = surfAce
        var rect = canvas.frame
        let composer = app.scrollViews.containing(.textView, identifier: "notes-text").firstMatch
        if composer.exists { rect = rect.intersection(composer.frame) }
        rect = rect.intersection(app.windows.firstMatch.frame)
        switch keyboardPresence(app) {
        case .unknown:
            // Unknown keyboard geometry yields no region, so drawing and ink capture fail visibly.
            return .zero
        case .onScreen:
            let keyboard = app.keyboards.firstMatch.frame
            rect = rect.intersection(CGRect(x: rect.minX, y: rect.minY,
                                            width: rect.width, height: max(0, keyboard.minY - rect.minY)))
        case .absent, .offScreen:
            break
        }
        return usable(rect) ? rect : .zero
    }

    // Thrown after a recorded failure so no further input reaches the app. XCTest keeps
    // running after a failed assertion by default, so a bare assertion would not stop a gesture.
    private struct NotesInputStopped: Error, CustomStringConvertible {
        let description: String
    }

    @MainActor
    private func stopInput(_ reason: String) -> NotesInputStopped {
        XCTFail(reason)
        return NotesInputStopped(description: reason)
    }

    // Waits until the restored page is visibly back in the pane and the window, page heading
    // and Sketch control keep the same frames over consecutive samples, then attaches the screen.
    @MainActor
    private func waitForRestoredPaneAfterRotation(_ app: XCUIApplication, sketch: XCUIElement) throws {
        let heading = app.staticTexts["Restored fleet content"].firstMatch
        var previous: [CGRect]?
        var stableSamples = 0
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if heading.exists, heading.isHittable, sketch.exists, sketch.isHittable {
                let frames = [app.windows.firstMatch.frame, heading.frame, sketch.frame]
                stableSamples = frames == previous ? stableSamples + 1 : 0
                previous = frames
                if stableSamples >= 2 {
                    attachRecoveryScreenshot("Restored pane settled after rotation")
                    return
                }
            } else {
                previous = nil
                stableSamples = 0
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        throw stopInput("The restored page did not settle in the pane after rotation")
    }

    @MainActor
    private func drag(on canvas: XCUIElement, from start: CGVector, to end: CGVector) throws {
        let keyboard = keyboardPresence(surfAce)
        guard keyboard.clear else {
            throw stopInput("Draw only when the keyboard is absent or off screen: \(keyboard)")
        }
        let rect = visibleCanvasRect(canvas)
        guard rect.height >= 120, rect.width >= 120 else {
            throw stopInput("The composer must show enough canvas to draw: \(rect)")
        }
        let app = surfAce
        func point(_ v: CGVector) -> XCUICoordinate {
            screenCoordinate(app, CGPoint(x: rect.minX + v.dx * rect.width, y: rect.minY + v.dy * rect.height))
        }
        point(start).press(forDuration: 0.15, thenDragTo: point(end))
    }

    @MainActor
    private func drawStroke(on canvas: XCUIElement) throws {
        try drag(on: canvas, from: CGVector(dx: 0.2, dy: 0.3), to: CGVector(dx: 0.7, dy: 0.6))
    }

    @MainActor
    private func assertQuiet(_ status: XCUIElement, _ message: String) {
        for word in ["Send pending", "Accepted by agent", "Answered"] {
            XCTAssertFalse(status.label.contains(word), message + ": " + status.label)
        }
    }

    @MainActor
    private func assertSendRetained(_ status: XCUIElement) {
        let retained = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            status.exists && status.label.contains("Saved on device") &&
            (status.label.contains("Send pending") || status.label.contains("Retry"))
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [retained], timeout: 15), .completed,
                       "Offline Send keeps its request pending or a visible retry: " + status.label)
    }

    @MainActor
    private func assertOriginalUnchanged(_ app: XCUIApplication, originalId: String, status: XCUIElement) {
        app.buttons[originalId].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 15))
        assertQuiet(status, "Sending the child leaves the original revision unsent")
        XCTAssertTrue(app.staticTexts[offlineNoteText].exists, "A later edit never rewrites the original")
        XCTAssertFalse(app.staticTexts[offlineNoteText + revisionSuffix].exists)
        app.buttons["Recent notes"].tap()
        XCTAssertTrue(app.buttons["notes-new"].waitForExistence(timeout: 15))
    }

    @MainActor
    private func savedContextURL(_ app: XCUIApplication) -> String? {
        let url = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'http'")).firstMatch
        return url.exists ? url.label : nil
    }

    // Scrolls the live page both ways and requires no pane Sketch ink on screen at each step.
    @MainActor
    private func assertNoSketchInkOverLivePane(_ app: XCUIApplication, baseline: Int, _ step: String) {
        let pane = { app.windows.firstMatch.frame }
        waitForScreenInk("No Sketch ink over the live pane " + step, in: pane, matching: isSketchInk) {
            $0 <= baseline + self.minimumInk
        }
        for (from, to, direction) in [(0.7, 0.35, "down"), (0.35, 0.7, "back up")] {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: to)))
            waitForScreenInk("No Sketch ink over the live pane " + step + " after scrolling " + direction,
                             in: pane, matching: isSketchInk) {
                $0 <= baseline + self.minimumInk
            }
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "Live pane " + step + " after scrolling " + direction
            shot.lifetime = .keepAlways
            add(shot)
        }
        let restore = app.buttons["Restore toolbar"].firstMatch
        if restore.exists { restore.tap() }
    }

    @MainActor
    private func assertSavedSketchViewKeepsInk(_ app: XCUIApplication) {
        let marker = app.buttons.matching(identifier: "surf-ace-notes").firstMatch
        if !marker.waitForExistence(timeout: 5) {
            let restore = app.buttons["Restore toolbar"].firstMatch
            if restore.exists { restore.tap() }
        }
        XCTAssertTrue(marker.waitForExistence(timeout: 15), "The pane offers its Notes marker")
        marker.tap()
        let image = app.images["Original saved view"].firstMatch
        XCTAssertTrue(image.waitForExistence(timeout: 15), "The pane marker reopens the saved Sketch capture")
        let shown = { image.frame.intersection(app.windows.firstMatch.frame) }
        waitForScreenInk("The saved capture shows the Sketch ink", in: shown, matching: isNoteInk) {
            $0 > self.minimumInk
        }
        attachRecoveryScreenshot("Saved Sketch view reopened with its ink")
        closeNotes(app)
    }

    @MainActor
    private func waitForScreenInk(_ message: String, in region: @escaping () -> CGRect,
                                  matching color: @escaping (UInt8, UInt8, UInt8) -> Bool,
                                  _ condition: @escaping (Int) -> Bool) {
        let observed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard let count = self.screenPixels(in: region(), matching: color) else { return false }
            return condition(count)
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [observed], timeout: 10), .completed, message)
    }

    @MainActor
    private func sketchInkPixelCount(_ rect: CGRect) -> Int {
        guard let count = screenPixels(in: rect, matching: isSketchInk) else {
            XCTFail("The pane region could not be captured: \(rect)")
            return 0
        }
        return count
    }

    // The pane Sketch pen is systemOrange (#FF9500, #FF9F0A in dark mode); the composer's
    // #F2654C and the proof page's green and white stay outside this range.
    private func isSketchInk(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> Bool {
        r >= 220 && (115...190).contains(Int(g)) && b <= 60
    }

    @MainActor
    private func waitForInk(_ canvas: XCUIElement, _ message: String, _ condition: @escaping (Int) -> Bool) {
        let observed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            // An unreadable capture never satisfies a wait; the wait then fails.
            guard let count = self.inkPixels(canvas) else { return false }
            return condition(count)
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [observed], timeout: 10), .completed, message)
    }

    // Counts pixels in the Notes ink color (#F2654C) in the visible canvas region of a
    // screen capture, so a canvas clipped by the sheet never yields an empty element image.
    @MainActor
    private func inkPixelCount(_ element: XCUIElement) -> Int {
        guard let count = inkPixels(element) else {
            XCTFail("The visible canvas region could not be captured: \(visibleCanvasRect(element))")
            return 0
        }
        return count
    }

    // nil when no visible canvas region or screen capture is available.
    @MainActor
    private func inkPixels(_ element: XCUIElement) -> Int? {
        screenPixels(in: visibleCanvasRect(element), matching: isNoteInk)
    }

    private func isNoteInk(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> Bool {
        abs(Int(r) - 242) <= 28 && abs(Int(g) - 101) <= 28 && abs(Int(b) - 76) <= 28
    }

    // Counts screen-capture pixels in a screen region that match a color test; nil when uncapturable.
    @MainActor
    private func screenPixels(in rect: CGRect, matching test: (UInt8, UInt8, UInt8) -> Bool) -> Int? {
        guard rect.width >= 1, rect.height >= 1 else { return nil }
        let screen = XCUIScreen.main.screenshot().image
        let scale = screen.scale
        let pixelsRect = CGRect(x: rect.minX * scale, y: rect.minY * scale,
                                width: rect.width * scale, height: rect.height * scale).integral
        guard let image = screen.cgImage?.cropping(to: pixelsRect) else { return nil }
        let width = image.width, height = image.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let rendered = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard rendered else { return nil }
        var count = 0
        for index in stride(from: 0, to: pixels.count, by: 4)
        where test(pixels[index], pixels[index + 1], pixels[index + 2]) {
            count += 1
        }
        return count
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
