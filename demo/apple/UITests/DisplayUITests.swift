import XCTest

final class DisplayUITests: XCTestCase {
    @MainActor
    func testSelectWindow() throws {
        continueAfterFailure = false
        let label = try XCTUnwrap(ProcessInfo.processInfo.environment["SURF_ACE_TEST_WINDOW"])
        let app = XCUIApplication(bundleIdentifier: "com.clicketyclacks.surfacedemo.outbound")
        app.activate()

        let windows = app.buttons["Windows"]
        XCTAssertTrue(windows.waitForExistence(timeout: 10))
        windows.tap()
        let item = app.buttons["Window " + label]
        XCTAssertTrue(item.waitForExistence(timeout: 10))
        item.tap()

        let address = NSPredicate(format: "label MATCHES %@", label + "[0-9]+")
        XCTAssertTrue(app.staticTexts.matching(address).firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testJoinDifferentFleet() {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.clicketyclacks.surfacedemo.outbound")
        app.activate()

        let settings = app.buttons["Fleet Settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        settings.tap()
        let join = app.alerts.buttons["Join Different Fleet"]
        XCTAssertTrue(join.waitForExistence(timeout: 10))
        join.tap()
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 10))
    }
}
