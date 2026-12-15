import XCTest

@MainActor
final class HouseholdCalendarUITests: XCTestCase {
    func testHouseholdCalendarChoicesReopenAndPreview() throws {
        continueAfterFailure = false
        executionTimeAllowance = 240
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "household-calendar", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 8))
        let household = app.buttons["Household calendar"]
        func openHouseholdCalendar() {
            // XCTest can report a clipped row as hittable even when its center is
            // in the Home gesture area. Scroll it fully into the content area.
            let navigationBar = app.navigationBars["Google Calendar"]
            XCTAssertTrue(navigationBar.waitForExistence(timeout: 5))
            let window = app.windows.firstMatch.frame
            let contentTop = navigationBar.frame.maxY
            let visibleContent = CGRect(x: window.minX, y: contentTop, width: window.width,
                                        height: window.maxY - contentTop - 44)
            func isReadyToTap() -> Bool {
                household.isHittable && visibleContent.contains(household.frame)
            }
            for _ in 0..<5 {
                if isReadyToTap() { break }
                app.swipeUp()
            }
            XCTAssertTrue(isReadyToTap(), "Expected the Household calendar row to be fully visible")
            household.tap()
            XCTAssertTrue(app.navigationBars["Household calendar"].waitForExistence(timeout: 5))
        }
        openHouseholdCalendar()
        let remaining = app.staticTexts["household-calendar-remaining"]
        func expectCount(_ label: String) {
            XCTAssertTrue(remaining.wait(for: \.label, toEqual: label, timeout: 5),
                          "Expected the calendar classification summary to show \(label).")
        }
        func reveal(_ element: XCUIElement, scrollingUp: Bool = true) {
            for _ in 0..<5 {
                if element.isHittable { return }
                if scrollingUp { app.swipeUp() } else { app.swipeDown() }
            }
            XCTAssertTrue(element.waitForExistence(timeout: 5))
            XCTAssertTrue(element.isHittable)
        }
        func choose(_ source: String, _ label: String) {
            let picker = app.buttons["household-calendar-source-" + source]
            reveal(picker)
            picker.tap()
            let option = app.buttons[label].firstMatch
            XCTAssertTrue(option.waitForExistence(timeout: 5))
            option.tap()
        }
        let save = app.buttons["Save choices"]
        let preview = app.buttons["Preview today"]
        let extended = [
            (id: "school", label: "School", title: "Science fair"),
            (id: "activity", label: "Activity", title: "Practice"),
            (id: "holidays", label: "Holidays", title: "Local holiday")
        ]
        func previewEvents(showExtended: Bool) {
            reveal(preview)
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: preview)
            XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 5), .completed)
            preview.tap()
            reveal(app.staticTexts["Family appointment"])
            if showExtended {
                for source in extended { reveal(app.staticTexts[source.title]) }
            }
            reveal(app.staticTexts["Busy"])
            if !showExtended {
                for source in extended { XCTAssertFalse(app.staticTexts[source.title].exists) }
            }
            XCTAssertFalse(app.staticTexts["Private work title"].exists)
        }

        expectCount("6 calendars still need a choice")
        choose("family", "Household")
        choose("work", "Work · Free/busy only")
        choose("other", "Ignore")
        reveal(save)
        save.tap()
        reveal(remaining, scrollingUp: false)
        expectCount("3 calendars still need a choice")
        previewEvents(showExtended: false)

        reveal(remaining, scrollingUp: false)
        for source in extended { choose(source.id, source.label) }
        reveal(save)
        save.tap()
        reveal(remaining, scrollingUp: false)
        expectCount("All calendars classified")
        app.navigationBars["Household calendar"].buttons.firstMatch.tap()
        openHouseholdCalendar()
        expectCount("All calendars classified")
        previewEvents(showExtended: true)

        reveal(remaining, scrollingUp: false)
        for source in extended { choose(source.id, "Ignore") }
        reveal(save)
        save.tap()
        previewEvents(showExtended: false)
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
    }

    func testParticipantSharingRefreshPreservesDraft() {
        continueAfterFailure = false
        executionTimeAllowance = 180
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "household-sharing", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 12))

        func reveal(_ element: XCUIElement, upwards: Bool = true) {
            for _ in 0..<6 {
                if element.isHittable { return }
                if upwards { app.swipeUp() } else { app.swipeDown() }
            }
            XCTAssertTrue(element.isHittable, element.description)
        }
        func returnToPicker() {
            XCUIDevice.shared.press(.home)
            XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5)
                          || app.state == .runningBackgroundSuspended)
            app.activate()
        }

        func expectOffCount(_ count: Int) {
            let off = app.staticTexts.matching(identifier: "Off")
            let expected = XCTNSPredicateExpectation(
                predicate: NSPredicate { _, _ in off.count == count }, object: nil
            )
            XCTAssertEqual(XCTWaiter.wait(for: [expected], timeout: 8), .completed)
        }

        let household = app.buttons["Household calendar"]
        reveal(household)
        household.tap()
        let settings = app.staticTexts["School runs · Busy times only"]
        let agenda = app.staticTexts["Weekend plans · Titles and times"]
        let coverage = app.staticTexts["Care rota · Busy times only"]
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        XCTAssertTrue(agenda.exists)
        XCTAssertTrue(app.staticTexts["Caregiver coverage"].exists)
        XCTAssertTrue(coverage.exists)
        XCTAssertTrue(app.staticTexts["Off"].exists)

        let schoolPicker = app.buttons["household-calendar-source-school"]
        reveal(schoolPicker)
        schoolPicker.tap()
        app.buttons["School"].firstMatch.tap()
        let save = app.buttons["Save choices"]
        reveal(save)
        XCTAssertTrue(save.isEnabled)

        returnToPicker()
        reveal(settings, upwards: false)
        expectOffCount(2)
        XCTAssertFalse(agenda.exists)
        XCTAssertTrue(coverage.exists)
        reveal(save)
        XCTAssertTrue(save.isEnabled, "Refreshing permissions must preserve pending picker edits")

        returnToPicker()
        reveal(app.staticTexts["Couldn’t check sharing"], upwards: false)
        XCTAssertFalse(settings.exists)
        XCTAssertFalse(coverage.exists)
        reveal(save)
        XCTAssertTrue(save.isEnabled)
        save.tap()
        let remaining = app.staticTexts["household-calendar-remaining"]
        reveal(remaining, upwards: false)
        let saved = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "2 calendars still need a choice"),
            object: remaining
        )
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 6), .completed)

        app.navigationBars["Household calendar"].buttons.firstMatch.tap()
        reveal(household)
        household.tap()
        reveal(app.staticTexts["Off"].firstMatch)
        expectOffCount(4)
        XCTAssertFalse(coverage.exists)
        reveal(remaining)
        XCTAssertEqual(remaining.label, "2 calendars still need a choice")
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
    }

    func testOnlyOwnedRotaCanBeDisclosedConfirmedAndCleared() {
        continueAfterFailure = false
        executionTimeAllowance = 180
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "household-rota", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 12))

        func reveal(_ element: XCUIElement) {
            for _ in 0..<8 where !element.isHittable { app.swipeUp() }
            XCTAssertTrue(element.isHittable, element.description)
        }

        let household = app.buttons["Household calendar"]
        reveal(household)
        household.tap()
        let choose = app.buttons["Choose rota calendar"]
        let selected = app.staticTexts["household-on-call-source"]
        let clear = app.buttons["Clear rota access"]

        func selectOwnedSource() {
            reveal(choose)
            choose.tap()
            XCTAssertFalse(app.buttons["Duty rota · rota-copy"].exists)
            app.buttons["Duty rota · rota"].tap()
            XCTAssertTrue(app.staticTexts.containing(
                NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@",
                            "Duty rota (rota)", "personal@example.test")
            ).firstMatch.waitForExistence(timeout: 5))
        }

        selectOwnedSource()
        app.buttons["Cancel"].tap()
        XCTAssertFalse(clear.exists)
        selectOwnedSource()
        app.buttons["Allow rota access"].tap()
        reveal(clear)

        app.navigationBars["Household calendar"].buttons.firstMatch.tap()
        reveal(household)
        household.tap()
        reveal(clear)
        XCTAssertTrue(selected.exists || app.staticTexts["Duty rota · rota"].exists)
        clear.tap()
        reveal(choose)
        XCTAssertFalse(clear.exists)

        app.navigationBars["Household calendar"].buttons.firstMatch.tap()
        reveal(household)
        household.tap()
        reveal(choose)
        XCTAssertFalse(clear.exists)
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
    }

    func testSchoolSettingsSaveReopenAndClear() {
        continueAfterFailure = false
        executionTimeAllowance = 180
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "school-rhythm", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 12))
        func reveal(_ element: XCUIElement, forward: Bool = true) {
            for _ in 0..<7 {
                if element.isHittable { return }
                if forward { app.swipeUp() } else { app.swipeDown() }
            }
            XCTAssertTrue(element.isHittable, element.description)
        }

        let household = app.buttons["Household calendar"]
        reveal(household)
        household.tap()
        let schoolLink = app.buttons["School and care for Fixture Child"]
        reveal(schoolLink)
        schoolLink.tap()
        let name = app.textFields["School name"]
        XCTAssertTrue(name.waitForExistence(timeout: 7))
        XCTAssertEqual(name.value as? String, "Oak School")
        name.tap()
        name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "Oak School".count) + "Oak School Annex")
        let save = app.buttons["Save school settings"]
        reveal(save)
        save.tap()
        reveal(app.staticTexts["School settings saved."])

        app.navigationBars["School and care"].buttons.firstMatch.tap()
        reveal(schoolLink, forward: false)
        schoolLink.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 7))
        XCTAssertEqual(name.value as? String, "Oak School Annex")
        let clear = app.buttons["Clear school settings"]
        reveal(clear)
        clear.tap()
        app.buttons["Clear settings"].tap()
        reveal(app.staticTexts["School settings cleared."])
        XCTAssertFalse(clear.exists)

        app.navigationBars["School and care"].buttons.firstMatch.tap()
        reveal(schoolLink, forward: false)
        schoolLink.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 7))
        XCTAssertEqual(name.value as? String, "School name")
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
    }
}


@MainActor
final class DerivedHealthUITests: XCTestCase {
    func testPairedOwnerConfirmsSendsZeroAndWithdraws() {
        continueAfterFailure = false
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "derived-health", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 12))
        let steps = app.staticTexts["health-status-steps"]
        func expectStatus(_ label: String) {
            let predicate = NSPredicate(format: "exists == true AND label == %@", label)
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: steps)],
                                         timeout: 7), .completed)
        }
        expectStatus("Off")
        let optIn = app.buttons["Share Steps"]
        if !optIn.isHittable { app.swipeUp() }
        optIn.tap()
        let dialog = app.alerts.firstMatch
        XCTAssertTrue(dialog.waitForExistence(timeout: 5))
        dialog.buttons["Cancel"].tap()
        expectStatus("Off")
        optIn.tap()
        dialog.buttons["Share"].tap()
        expectStatus("No summary available")
        let send = app.buttons["Send sample"]
        if !send.isHittable { app.swipeUp() }
        send.tap()
        XCTAssertTrue(app.staticTexts["0 steps"].waitForExistence(timeout: 7))
        let stop = app.buttons["Stop sharing"]
        if !stop.isHittable { app.swipeUp() }
        stop.tap()
        expectStatus("Off")
        XCTAssertFalse(app.staticTexts["0 steps"].exists)
        XCTAssertEqual(app.staticTexts["fixture.transport.violations"].label, "0")
    }
}
