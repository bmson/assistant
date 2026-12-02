import XCTest

final class PhoneHealthUITests: XCTestCase {
    func testSleepOptInShowsWakeAndTurningOffClearsIt() {
        continueAfterFailure = false
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "phone-health", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 10))
        let optIn = app.buttons["Turn on Sleep & wake"]
        XCTAssertTrue(optIn.exists)
        XCTAssertTrue(app.buttons["Turn on Steps"].exists)

        optIn.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(optIn.exists)
        XCTAssertFalse(app.staticTexts["phone-health.estimated-wake"].exists)

        optIn.tap()
        alert.buttons["Continue"].tap()
        let wake = app.staticTexts["phone-health.estimated-wake"]
        XCTAssertTrue(wake.waitForExistence(timeout: 5))
        XCTAssertTrue(wake.label.hasPrefix("Estimated wake "))
        let off = app.buttons["Turn off Sleep & wake"]
        if !off.isHittable { app.swipeUp() }
        off.tap()
        XCTAssertFalse(wake.exists)
        XCTAssertTrue(optIn.exists)
    }
}
