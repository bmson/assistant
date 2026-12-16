import XCTest

final class PhoneHealthUITests: XCTestCase {
    func testEarlyWakeThroughSignedInSettingsAndWithdrawal() {
        checkWake(scene: "phone-health", firstAvailable: "6:55:00", cutoff: "Known by 07:00")
    }

    func testLateWakeStillDisplaysThroughSignedInSettings() {
        checkWake(scene: "phone-health-late", firstAvailable: "7:01:00", cutoff: "Known after 07:00")
    }

    func testSleepWindowWithoutWakeEvidence() {
        checkWake(scene: "phone-health-window-only")
    }

    private func checkWake(scene: String, firstAvailable: String? = nil, cutoff: String? = nil) {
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

        let check = app.buttons["phone-health.check-sleepWake"]
        let result = app.staticTexts["phone-health.check-result-sleepWake"]
        let optIn = app.buttons["Turn on Sleep & wake"]
        XCTAssertTrue(optIn.waitForExistence(timeout: 5))
        XCTAssertFalse(check.exists)
        XCTAssertFalse(result.exists)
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
        let wakeCutoff = app.staticTexts["phone-health.cutoff"]
        let firstRead = app.staticTexts["phone-health.first-available"]
        if let firstAvailable, let cutoff {
            XCTAssertTrue(wake.waitForExistence(timeout: 5))
            XCTAssertTrue(wake.label.hasPrefix("Estimated wake "))
            XCTAssertTrue(wake.label.contains("6:42:00"), wake.label)
            XCTAssertTrue(wakeCutoff.waitForExistence(timeout: 5))
            XCTAssertEqual(wakeCutoff.label, cutoff)
            XCTAssertTrue(firstRead.waitForExistence(timeout: 5))
            XCTAssertTrue(firstRead.label.contains(firstAvailable), firstRead.label)
            XCTAssertTrue(firstRead.label.contains("08:00"), firstRead.label)
        } else {
            XCTAssertTrue(app.staticTexts["Wake time unavailable"].waitForExistence(timeout: 5))
            let sleepEnd = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Sleep end ")).firstMatch
            XCTAssertTrue(sleepEnd.exists)
            XCTAssertTrue(sleepEnd.label.contains("7:00"), sleepEnd.label)
            XCTAssertFalse(wake.exists)
            XCTAssertFalse(firstRead.exists)
            XCTAssertFalse(wakeCutoff.exists)
        }
        capture(app, name: "\(scene)-wake-readback")

        let refresh = app.buttons["phone-health.refresh-on-open"]
        if scene == "phone-health" {
            let refreshAlert = app.alerts.firstMatch
            func expectRefreshDisclosure() {
                XCTAssertTrue(refreshAlert.waitForExistence(timeout: 5))
                let title = "Refresh Sleep & wake when Assistant opens?"
                XCTAssertTrue(refreshAlert.label == title || refreshAlert.staticTexts[title].exists)
            }
            XCTAssertTrue(refresh.waitForExistence(timeout: 5))
            for _ in 0..<3 where !refresh.isHittable { app.swipeUp() }
            XCTAssertTrue(refresh.isHittable)
            XCTAssertEqual(refresh.label, "Turn on automatic refresh")
            refresh.tap()
            expectRefreshDisclosure()
            refreshAlert.buttons["Cancel"].tap()
            XCTAssertTrue(refreshAlert.waitForNonExistence(timeout: 5))
            XCTAssertEqual(refresh.label, "Turn on automatic refresh")
            refresh.tap()
            expectRefreshDisclosure()
            refreshAlert.buttons["Turn on"].tap()
            XCTAssertTrue(refreshAlert.waitForNonExistence(timeout: 5))
            XCTAssertTrue(refresh.wait(for: \.label, toEqual: "Turn off automatic refresh", timeout: 5))
            capture(app, name: "phone-health-refresh-enabled")
        }

        for _ in 0..<3 where !check.isHittable { app.swipeUp() }
        XCTAssertTrue(check.isHittable)
        XCTAssertFalse(result.exists)
        check.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        XCTAssertEqual(result.label, "Summary format verified on this iPhone. Nothing was sent.")
        XCTAssertFalse(app.buttons["phone-health.check-steps"].exists)
        XCTAssertFalse(app.buttons["phone-health.check-workouts"].exists)
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
        capture(app, name: "\(scene)-local-check")

        let off = app.buttons["Turn off Sleep & wake"]
        if !off.isHittable { app.swipeDown() }
        off.tap()
        XCTAssertTrue(optIn.waitForExistence(timeout: 5))
        XCTAssertTrue(refresh.waitForNonExistence(timeout: 5))
        XCTAssertFalse(check.exists)
        XCTAssertFalse(result.exists)
        XCTAssertFalse(wake.exists)
        XCTAssertFalse(wakeCutoff.exists)
        XCTAssertFalse(firstRead.exists)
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
