import XCTest

final class PhoneHealthUITests: XCTestCase {
    func testEarlyWakeThroughSignedInSettingsAndWithdrawal() {
        checkWake(scene: "phone-health", cutoff: "Known by 07:00")
    }

    func testLateWakeStillDisplaysThroughSignedInSettings() {
        checkWake(scene: "phone-health-late", cutoff: "Missed 07:00")
    }

    private func checkWake(scene: String, cutoff: String) {
        continueAfterFailure = false
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", scene, "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 15))
        let health = app.buttons["phone-health.open"]
        for _ in 0..<4 where !health.isHittable { app.swipeUp() }
        XCTAssertTrue(health.isHittable)
        capture(app, name: "\(scene)-signed-in-settings")
        health.tap()

        let optIn = app.buttons["Turn on Sleep & wake"]
        XCTAssertTrue(optIn.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Turn on Steps"].exists)
        XCTAssertTrue(app.buttons["Turn on Workouts"].exists)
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
        XCTAssertTrue(wake.label.contains("6:42"), wake.label)
        let wakeCutoff = app.staticTexts["fixture.phone-health.cutoff"]
        XCTAssertTrue(wakeCutoff.waitForExistence(timeout: 5))
        XCTAssertEqual(wakeCutoff.label, cutoff)
        capture(app, name: "\(scene)-wake-readback")

        let off = app.buttons["Turn off Sleep & wake"]
        if !off.isHittable { app.swipeUp() }
        off.tap()
        XCTAssertTrue(optIn.waitForExistence(timeout: 5))
        XCTAssertFalse(wake.exists)
        XCTAssertFalse(wakeCutoff.exists)
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
        capture(app, name: "\(scene)-withdrawn")
    }

    private func capture(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
