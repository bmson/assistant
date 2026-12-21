import XCTest
import UIKit

/// Native controls qualification v3: capability plus bounded accessibility matrix.
/// Synthetic component-host capability only; no production account or VoiceOver claim.
@MainActor
final class MobileControlsUITests: XCTestCase {
    private enum CapabilityFailure: Error { case assertion, budget }
    private var deadline = ContinuousClock.now
    private var attachmentCount = 0
    private var retainedPNGBytes = 0
    private var surfaceSwipes: [String: Int] = [:]
    private let maximumPNGBytes = 64 * 1024 * 1024
    private let sourceFact = "The phone calendar was not checked. These synthetic facts are not evidence of live calendar coverage."
    private let actionSummary = "Read both original listings before deciding."

    func testSavedCalendarDetailsExpandBelowProseAndKeepTheEventAction() throws {
        continueAfterFailure = false
        deadline = ContinuousClock.now.advanced(by: .seconds(60))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "calendar-support")

        let collapsed = app.buttons["Calendar details"]
        let event = app.staticTexts["Fictional repeated-hour meeting"]
        XCTAssertTrue(app.staticTexts["One event spans the repeated hour."].exists)
        XCTAssertTrue(collapsed.exists)
        XCTAssertEqual(collapsed.value as? String, "Collapsed")
        XCTAssertFalse(event.exists)
        collapsed.tap()

        let expanded = app.buttons["Hide calendar details"]
        XCTAssertTrue(expanded.waitForExistence(timeout: try waitBudget()))
        XCTAssertEqual(expanded.value as? String, "Expanded")
        XCTAssertTrue(event.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(
            format: "label CONTAINS %@ AND label CONTAINS %@", "GMT-7", "GMT-8"
        )).firstMatch.exists)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@ AND label CONTAINS %@",
            "Overlap ", "GMT-7", "GMT-8"
        )).firstMatch.exists)
        let link = app.descendants(matching: .any)["Open Fictional repeated-hour meeting in calendar"].firstMatch
        try revealTogether([link], surface: app, app: app, fullyVisible: false)
        link.tap()
        let receipt = app.staticTexts["fixture.calendar.destination"]
        XCTAssertTrue(receipt.waitForExistence(timeout: try waitBudget()))
        XCTAssertEqual(receipt.label, "https://calendar.google.com/event?eid=fictional-a13-fold")
        try revealTogether([expanded], surface: app, app: app, fullyVisible: false)
        expanded.tap()
        XCTAssertEqual(collapsed.value as? String, "Collapsed")
        XCTAssertFalse(event.exists)
        try assertTransport(app)
    }

    func testSavedDriveAndMailResultsAreAvailableBelowProse() throws {
        continueAfterFailure = false
        deadline = ContinuousClock.now.advanced(by: .seconds(60))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "calendar-support")

        func result(_ name: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        }
        let names = ["Fictional Drive reference", "Fictional mail result", "Fictional mail thread"]
        let disclosure = app.buttons["Sources and details"]
        XCTAssertTrue(app.staticTexts["One event spans the repeated hour."].exists)
        XCTAssertEqual(disclosure.value as? String, "Collapsed")
        for name in names { XCTAssertFalse(result(name).exists) }

        disclosure.tap()
        let expanded = app.buttons["Hide sources and details"]
        XCTAssertTrue(expanded.waitForExistence(timeout: try waitBudget()))
        XCTAssertEqual(expanded.value as? String, "Expanded")
        for name in names { XCTAssertTrue(result(name).exists, name) }
        XCTAssertEqual(app.buttons["Calendar details"].value as? String, "Collapsed")
        try assertTransport(app)
    }

    func testDictatedEmailWordingChoices() throws {
        continueAfterFailure = false
        executionTimeAllowance = 180
        deadline = ContinuousClock.now.advanced(by: .seconds(180))
        let app = XCUIApplication()
        defer { app.terminate() }
        let runs = [
            ("email-compose", "Send original", "approved"),
            ("email-compose-rewrite", "Send original", "approved This is a test."),
            ("email-talk-rewrite", "Send rewrite", "approved This is a quick check."),
            ("email-talk", "Deny", "denied")
        ]
        for (scene, choice, outcome) in runs {
            try launch(app, fixture: scene)
            if scene.hasPrefix("email-compose") {
                app.buttons["Send message"].tap()
            }
            try waitForEmailReceipt("pending", count: 1, in: app)
            let entry = scene.hasPrefix("email-talk") ? "Review decision" : "Open approvals"
            let open = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", entry)).firstMatch
            XCTAssertTrue(open.waitForExistence(timeout: try waitBudget()))
            open.tap()
            let message = app.staticTexts["Message, This is a test."].firstMatch
            XCTAssertTrue(message.waitForExistence(timeout: try waitBudget()))
            if scene.hasSuffix("-rewrite") {
                XCTAssertTrue(app.staticTexts["Proposed rewrite, This is a quick check."].firstMatch.exists)
                XCTAssertTrue(app.staticTexts["Removed, test"].firstMatch.exists)
                XCTAssertTrue(app.staticTexts["Added, quick·check"].firstMatch.exists)
            }
            XCTAssertFalse(app.buttons["Edit request"].exists)
            XCTAssertFalse(app.staticTexts["_emailBodyReview"].exists)
            try capture(app, scene + "-approval")
            let action = app.buttons.matching(NSPredicate(format: "label == %@", choice)).firstMatch
            try revealTogether([action], surface: app, app: app, fullyVisible: false)
            action.tap()
            let confirm = app.buttons.matching(NSPredicate(format: "label == %@", choice + "?")).firstMatch
            XCTAssertTrue(confirm.waitForExistence(timeout: try waitBudget()))
            XCTAssertEqual(app.staticTexts["fixture.email.receipt"].label, "Chat requests 1 · Email pending")
            confirm.tap()
            try waitForEmailReceipt(outcome, count: 1, in: app)
            app.terminate()
        }
    }

    func testDictatedEmailCancellationDoesNotSubmit() throws {
        executionTimeAllowance = 60
        deadline = ContinuousClock.now.advanced(by: .seconds(60))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "email-ambiguous-rewrite")
        let send = app.buttons["Send message"]
        send.tap()
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: try waitBudget()))
        XCTAssertTrue(app.buttons["Review rewrite"].exists)
        try capture(app, "email-before-cancel")
        cancel.tap()
        try waitForEmailReceipt("unsubmitted", count: 0, in: app)
        XCTAssertFalse(app.buttons["Send original"].exists)
    }

    private func waitForEmailReceipt(_ state: String, count: Int, in app: XCUIApplication) throws {
        let receipt = app.staticTexts["fixture.email.receipt"]
        let predicate = NSPredicate(format: "label == %@", "Chat requests \(count) · Email \(state)")
        let reached = XCTNSPredicateExpectation(predicate: predicate, object: receipt)
        try require(XCTWaiter.wait(for: [reached], timeout: waitBudget()) == .completed,
                    "Email fixture did not reach \(state)", app)
    }

    func testNoticingShowsOverallHealthFromTheServer() throws {
        executionTimeAllowance = 120
        deadline = ContinuousClock.now.advanced(by: .seconds(120))
        let app = XCUIApplication()
        defer { app.terminate() }
        let cases = [
            ("noticing-healthy", "Checks are healthy"),
            ("noticing-attention", "Checks need attention"),
            ("noticing-unavailable", "Overall status unavailable")
        ]
        for (scene, status) in cases {
            try launch(app, fixture: scene)
            try require(app.switches["Quiet hours"].waitForExistence(timeout: waitBudget()),
                        "Noticing did not load the quiet hours setting", app)
            try require(app.staticTexts[status].waitForExistence(timeout: waitBudget()),
                        "Noticing did not show the reported health state", app)
            try assertTransport(app)
            try capture(app, scene)
            app.terminate()
        }
    }

    func testNoticingSavesAndReopensTheDailyAlertLimit() throws {
        continueAfterFailure = false
        // Three verified reads, a rejected save, a retry and removal all
        // share this deadline. Each UI condition still has its own short wait.
        executionTimeAllowance = 180
        deadline = ContinuousClock.now.advanced(by: .seconds(180))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "noticing-cap")

        let noticing = app.buttons["Noticing"]
        let field = app.textFields["assistant.noticing.dailyAlertLimit"]
        let save = app.buttons["Save daily alert limit"]
        let remove = app.buttons["Remove limit"]
        let reads = app.staticTexts["fixture.daily-cap.reads"]
        func expectRead(_ count: String) throws {
            let predicate = NSPredicate(format: "exists == true AND label == %@", count)
            let expectation = XCTNSPredicateExpectation(predicate: predicate, object: reads)
            try require(XCTWaiter.wait(for: [expectation], timeout: waitBudget()) == .completed,
                        "Opening Noticing did not fetch the saved limit", app)
        }
        func reveal(_ item: XCUIElement, scrollingBack: Bool = false) throws {
            for _ in 0..<4 {
                if item.isHittable { return }
                if scrollingBack {
                    app.swipeDown(velocity: .slow)
                } else {
                    app.swipeUp(velocity: .slow)
                }
            }
            try require(item.isHittable, "Daily alert limit control is unavailable", app)
        }
        func open() throws {
            try require(noticing.waitForExistence(timeout: waitBudget()), "Noticing link unavailable", app)
            noticing.tap()
            try require(field.waitForExistence(timeout: waitBudget()), "Daily alert limit did not load", app)
            try reveal(field)
        }
        func close() { app.navigationBars["Noticing"].buttons.firstMatch.tap() }
        func text(_ label: String) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
        }
        func expectFeedback(_ label: String) throws {
            let feedback = text(label)
            try require(feedback.waitForExistence(timeout: waitBudget()),
                        "Daily alert limit did not report \(label)", app)
            try reveal(feedback)
        }

        try open()
        try expectRead("1")
        try require(text("Routine alerts paused").exists, "The saved legacy zero must display as paused", app)
        field.tap()
        field.typeText("4")
        let done = app.buttons["Done"].firstMatch
        if done.isHittable { done.tap() }
        try reveal(save)
        save.tap()
        try expectFeedback("The server rejected the change")
        try require(field.value as? String == "4", "Rejection must keep the draft", app)
        try require(text("Routine alerts paused").exists, "Rejection must preserve the saved legacy limit", app)
        try capture(app, "daily-cap-rejected-draft")
        try reveal(save, scrollingBack: true)
        save.tap()
        try expectFeedback("Daily alert limit saved.")

        close()
        try open()
        try expectRead("2")
        try require(field.value as? String == "4" && text("Saved limit, 4").exists,
                    "Reopening must show the saved cap", app)
        try capture(app, "daily-cap-saved-and-reopened")
        try reveal(remove)
        remove.tap()
        try expectFeedback("Daily alert limit removed.")
        close()
        try open()
        try expectRead("3")
        try require(text("No custom limit").exists && !remove.exists,
                    "Reopening must show that the cap was removed", app)
        try assertTransport(app)
        try capture(app, "daily-cap-removed-and-reopened")
    }

    func testOpenLoopsRefreshesOnReentry() throws {
        deadline = ContinuousClock.now.advanced(by: .seconds(60))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "commitments")

        let target = app.staticTexts["Appointment RX-314"]
        let control = app.staticTexts["Appointment RX-315"]
        app.buttons["Open loops"].tap()
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        XCTAssertTrue(control.exists)

        app.navigationBars.buttons["Fixture"].tap()
        app.buttons["Admit cancellation"].tap()
        app.buttons["Open loops"].tap()

        let removed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            !target.exists && control.exists
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [removed], timeout: 5), .completed)
        try assertTransport(app)
    }

    func testRescheduledAppointmentShowsReplacementAndHistory() throws {
        deadline = ContinuousClock.now.advanced(by: .seconds(90))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "reschedule")

        let camp = app.staticTexts["Camp drop-off"]
        let appointment = app.staticTexts["Appointment RX-314"]
        app.buttons["Open loops"].tap()
        XCTAssertTrue(appointment.waitForExistence(timeout: 8))
        XCTAssertTrue(camp.exists)
        XCTAssertFalse(app.staticTexts["Recently closed"].exists)

        app.navigationBars.buttons["Fixture"].tap()
        app.buttons["Apply reschedule"].tap()
        app.buttons["Open loops"].tap()

        let history = app.staticTexts["Recently closed"]
        let earlier = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Rescheduled · Originally")).firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 8))
        XCTAssertTrue(earlier.exists)
        XCTAssertTrue(camp.exists)
        XCTAssertEqual(app.buttons.matching(identifier: "Actions for Appointment RX-314").count, 1)
        try assertTransport(app)
    }

    func testNativeControlsCapability() throws {
        let totalBudgetSeconds = 180
        continueAfterFailure = true
        executionTimeAllowance = TimeInterval(totalBudgetSeconds)
        deadline = ContinuousClock.now.advanced(by: .seconds(totalBudgetSeconds))
        attachmentCount = 0
        retainedPNGBytes = 0
        surfaceSwipes = [:]
        let app = XCUIApplication()
        defer { app.terminate() }

        try launch(app, fixture: "approvals")
        let approvalSurface = app.descendants(matching: .any)
            .matching(identifier: "fixture.surface.approvals").firstMatch
        try require(approvalSurface.waitForExistence(timeout: waitBudget()), "Approval surface unavailable", app)
        try openPendingApproval(in: approvalSurface, app: app)
        let approveQuery = approvalSurface.buttons.matching(identifier: "assistant.approvals.approval.approved")
        let denyQuery = approvalSurface.buttons.matching(identifier: "assistant.approvals.approval.denied")
        let moreQuery = approvalSurface.buttons.matching(NSPredicate(format: "label == %@", "More"))
        let approve = approveQuery.firstMatch
        let deny = denyQuery.firstMatch
        let more = moreQuery.firstMatch
        try require(approve.waitForExistence(timeout: waitBudget()), "Approve absent from native automation tree", app)
        try require(deny.waitForExistence(timeout: waitBudget()), "Deny absent from native automation tree", app)
        try require(more.waitForExistence(timeout: waitBudget()), "More absent from native automation tree", app)
        try require(approveQuery.count == 1 && denyQuery.count == 1 && moreQuery.count == 1,
                    "Approval action identities must be unique", app)
        // Compare frames only while all actions share this same viewport.
        try revealTogether([approve, deny, more], surface: approvalSurface, app: app)
        try capture(app, "approval-actions-before-assertions")
        for action in [approve, deny, more] {
            let frame = action.frame
            let hittable = action.isHittable
            try require(action.elementType == .button && meetsMinimumTargetHeight(frame),
                        "Native action must be a 44pt button: \(targetMeasurement(action, frame: frame, hittable: hittable))", app)
            try require(hittable && app.frame.intersects(frame),
                        "Every approval action must be visible and hittable", app)
        }
        try require(precedes(approve.frame, deny.frame) && precedes(deny.frame, more.frame),
                    "Default flow layout must preserve Approve, Deny, More visual order in one viewport", app)
        try require(approve.label == "Approve", "Approve must begin unarmed", app)
        approve.tap() // Exactly one tap: arm the real confirmation control, never submit.
        let armed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "Approve?"), object: approve)
        try require(XCTWaiter.wait(for: [armed], timeout: waitBudget()) == .completed,
                    "One tap must arm Approve? without confirming", app)
        try capture(app, "approval-after-one-arm-tap")
        try assertTransport(app)
        let registrations = app.staticTexts["fixture.notifications.registrations"]
        try require(registrations.exists && registrations.label == "1",
                    "Fixture must capture exactly one injected notification registrar call", app)

        // Proactive disclosure assertions run in every matrix configuration
        // below; this method uses one cold launch for the approval journey.
        try checkBudget()
    }

    /// The Approvals list opens each request on its own screen, where
    /// Approve, Deny and More live. Open the fixture's one pending request.
    private func openPendingApproval(in surface: XCUIElement, app: XCUIApplication) throws {
        let row = surface.buttons
            .matching(NSPredicate(format: "identifier BEGINSWITH %@", "assistant.approvals.pending.")).firstMatch
        try require(row.waitForExistence(timeout: waitBudget()), "Pending approval row absent from native automation tree", app)
        row.tap()
    }

    /// Real simulator orientations and XCUI automation replace in-process
    /// UIView accessibility enumeration. No production account or writes.
    func testAccessibleControlsMatrix() throws {
        continueAfterFailure = false
        executionTimeAllowance = 900
        deadline = ContinuousClock.now.advanced(by: .seconds(900))
        attachmentCount = 0
        retainedPNGBytes = 0
        let app = XCUIApplication()
        defer { app.terminate(); XCUIDevice.shared.orientation = .portrait }
        let layouts: [(String, UIDeviceOrientation, String)] = [
            ("portrait-default", .portrait, "default"),
            ("portrait-AX5", .portrait, "AX5"),
            ("landscape-default", .landscapeLeft, "default"),
            ("landscape-AX1", .landscapeLeft, "AX1"),
            ("landscape-AX5", .landscapeLeft, "AX5"),
        ]
        for theme in ["light", "dark"] {
            for (layout, orientation, textSize) in layouts {
                for fixture in ["approvals", "proactive"] {
                    try checkBudget()
                    app.terminate()
                    surfaceSwipes = [:]
                    XCUIDevice.shared.orientation = orientation
                    try launch(app, fixture: fixture, theme: theme, textSize: textSize)
                    let key = "\(fixture)-\(layout)-\(theme)"
                    let surface = app.descendants(matching: .any)
                        .matching(identifier: "fixture.surface.\(fixture)").firstMatch
                    try require(surface.waitForExistence(timeout: waitBudget()), "Missing native surface: \(key)", app)
                    let landscape = orientation == .landscapeLeft
                    try require(landscape ? app.frame.width > app.frame.height : app.frame.height > app.frame.width,
                                "Native orientation did not settle: \(key)", app)
                    if !landscape && textSize == "AX5" {
                        try require(surface.frame.width <= 320, "Narrow AX5 fixture must remain 320pt wide: \(key)", app)
                    }
                    if fixture == "approvals" {
                        try openPendingApproval(in: surface, app: app)
                        let actions = [surface.buttons["assistant.approvals.approval.approved"],
                                       surface.buttons["assistant.approvals.approval.denied"],
                                       surface.buttons.matching(NSPredicate(format: "label == %@", "More")).firstMatch]
                        for action in actions {
                            try require(action.waitForExistence(timeout: waitBudget()), "Approval action missing: \(key)", app)
                        }
                        // All native frames share a common viewport before any scroll.
                        // Offscreen frames preserve their common content origin.
                        let frames = actions.map(\.frame)
                        if textSize != "default" {
                            try require(frames[0].maxY <= frames[1].minY + 1 && frames[1].maxY <= frames[2].minY + 1,
                                        "Accessibility actions must stack Approve, Deny, More: \(key)", app)
                        } else {
                            try require(precedes(frames[0], frames[1]) && precedes(frames[1], frames[2]),
                                        "Actions must preserve visual order: \(key)", app)
                        }
                        for action in actions {
                            try revealTogether([action], surface: surface, app: app)
                            let frame = action.frame
                            let hittable = action.isHittable
                            try require(meetsMinimumTargetHeight(frame) && hittable,
                                        "Hittable 44pt target \(key): \(targetMeasurement(action, frame: frame, hittable: hittable))", app)
                        }
                        try capture(app, key + "-last-action-reached")
                        let geometry = XCTAttachment(string: frames.map { String(describing: $0) }.joined(separator: "\n"))
                        geometry.name = key + "-same-snapshot-action-frames"
                        geometry.lifetime = .keepAlways
                        add(geometry)
                    } else {
                        // Owner refinement (apps/ios/docs/figma-design-contract.md):
                        // conversation card details are shown inline rather than
                        // in a redundant Details dropdown.
                        let facts = surface.staticTexts.matching(NSPredicate(format: "label == %@", sourceFact))
                        let summaries = surface.staticTexts.matching(NSPredicate(format: "label == %@", actionSummary))
                        let details = surface.buttons.matching(NSPredicate(format: "label == %@", "Details"))
                        try require(facts.firstMatch.waitForExistence(timeout: waitBudget()) && facts.count == 1 && summaries.count == 1,
                                    "Inline details must show the exact fact and summary once: \(key)", app)
                        try require(details.count == 0, "Details must not hide behind a dropdown: \(key)", app)
                        if textSize == "default" {
                            try revealTogether([facts.firstMatch, summaries.firstMatch], surface: surface, app: app)
                        } else {
                            try revealTogether([facts.firstMatch], surface: surface, app: app, fullyVisible: false)
                        }
                        try capture(app, key + "-inline-source")
                    }
                    try assertTransport(app)
                }
            }
        }
    }

    func testPulseMailCardReadsWebDoneThenReopensAndSnoozes() throws {
        guard ProcessInfo.processInfo.environment["E4_RUN"] == "1" else {
            throw XCTSkip("Requires the disposable E4 loopback server with a pre-delivered card marked done from web.")
        }
        let app = XCUIApplication()
        defer { app.terminate() }
        app.launchArguments = ["--fixture-case", "pulse-mail", "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["Synthetic E4 mail"].exists)
        XCTAssertTrue(app.staticTexts["Legacy synthetic mail"].exists)
        let reopen = app.buttons["Reopen"]
        XCTAssertTrue(reopen.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Marked done"].exists)
        reopen.tap()
        let snooze = app.buttons["Snooze for 1 day"]
        XCTAssertTrue(snooze.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "Done").count, 1)
        snooze.tap()
        let snoozed = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Snoozed until")).firstMatch
        XCTAssertTrue(snoozed.waitForExistence(timeout: 10))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "Delivered pulse mail card after native snooze"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testSavedInvoiceSnoozeReopensAndExpiresInOwnerZone() throws {
        continueAfterFailure = false
        // Cover launch, snooze, reopen and expiry with two accessibility captures.
        executionTimeAllowance = 180
        deadline = ContinuousClock.now.advanced(by: .seconds(180))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "invoice-snooze")
        let snooze = app.buttons["Snooze for 1 day"]
        let receipt = app.staticTexts["fixture.invoice.receipt"]
        let source = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", "Open bill email")).firstMatch
        let snoozed = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Snoozed until")).firstMatch
        try require(snooze.waitForExistence(timeout: 10), "Expected the exact invoice Snooze button", app)
        try require(!app.buttons["Done"].exists && source.exists,
                    "Invoice allows Snooze and the source email", app)
        snooze.tap()
        try require(snoozed.waitForExistence(timeout: 10) &&
                    snoozed.label.replacingOccurrences(of: "\u{2212}", with: "-").contains("GMT-8"),
                    "Expected the repeated-hour owner-zone receipt", app)
        let savedOnce = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label ENDSWITH %@", "|1|snoozed"), object: receipt)
        try require(XCTWaiter.wait(for: [savedOnce], timeout: 10) == .completed,
                    "Expected successful receipt readback", app)
        let saved = receipt.label.split(separator: "|").map(String.init)
        try require(saved.count == 3 && UUID(uuidString: saved[0]) != nil && saved[1...] == ["1", "snoozed"],
                    "Expected one successful operation", app)
        try require(!snooze.exists && !source.exists,
                    "Snoozed invoice hides its action and source", app)
        try capture(app, "invoice-snoozed-owner-zone")

        app.buttons["Reopen saved invoice"].tap()
        let reopened = app.staticTexts["fixture.invoice.reopens"]
        let hasReopened = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "1"), object: reopened)
        try require(XCTWaiter.wait(for: [hasReopened], timeout: 10) == .completed &&
                    snoozed.waitForExistence(timeout: 10) && receipt.label == saved.joined(separator: "|"),
                    "The reopened invoice should retain the same operation", app)
        app.buttons["Advance fixture clock"].tap()
        let sameActiveReceipt = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "\(saved[0])|1|active"), object: receipt)
        try require(snooze.waitForExistence(timeout: 10) && !snoozed.exists && source.exists &&
                    XCTWaiter.wait(for: [sameActiveReceipt], timeout: 10) == .completed,
                    "Canonical expiry should restore the action and source without another reopen", app)
        try assertTransport(app)
        try capture(app, "invoice-expired-same-operation")
    }

    // A fresh Chat starts at the highlights. Saved controls make their
    // availability reads only when the owner opens the complete message.
    private func openBriefing(_ surface: XCUIElement, app: XCUIApplication) throws {
        try checkBudget()
        let toggle = surface.buttons["assistant.briefing.expand"]
        try require(toggle.waitForExistence(timeout: 6) && toggle.label == "Show full briefing",
                    "Expected a collapsed daily briefing", app)
        try revealTogether([toggle], surface: surface, app: app, fullyVisible: false)
        toggle.tap()
        let expanded = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "Back to highlights"), object: toggle)
        try require(XCTWaiter.wait(for: [expanded], timeout: 6) == .completed,
                    "The saved briefing did not expand", app)
    }

    func testOrdinaryMorningCommitmentSnoozesAndClosesTheSameSavedRow() throws {
        continueAfterFailure = false
        executionTimeAllowance = 90
        deadline = ContinuousClock.now.advanced(by: .seconds(90))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "morning-commitment")

        let receipt = app.staticTexts["fixture.morning-commitment.receipt"]
        let reopens = app.staticTexts["fixture.morning-commitment.reopens"]
        let reopen = app.buttons["Reopen saved briefing"]
        let snooze = app.buttons["Snooze 1 hour"]
        let markDone = app.buttons["Mark done"]
        let done = app.staticTexts["Done"]
        let stale = app.buttons["Review in Memory"]
        let target = app.staticTexts["Return the studio pass"]
        let neighboringRow = app.staticTexts["Bring the library map"]
        let snoozed = app.staticTexts.matching(NSPredicate(
            format: "label BEGINSWITH %@", "Reminder snoozed until "
        )).firstMatch

        func waitForLabel(_ label: String, on element: XCUIElement) throws {
            try checkBudget()
            let condition = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "label == %@", label), object: element
            )
            try require(XCTWaiter.wait(for: [condition], timeout: 6) == .completed,
                        "Expected \(label) from the saved briefing fixture", app)
        }

        try require(!snooze.exists && !markDone.exists, "Saved controls leaked into highlights", app)
        try openBriefing(app, app: app)
        try require(target.exists && neighboringRow.exists && stale.waitForExistence(timeout: 6),
                    "The ordinary row, unrelated sibling and stale review should reopen together", app)
        try waitForLabel("active|1|0|none|none|read", on: receipt)
        try require(snooze.waitForExistence(timeout: 6) && markDone.exists &&
                    app.buttons.matching(NSPredicate(format: "label == %@", "Mark done")).count == 1,
                    "Only the current ordinary commitment should be actionable", app)
        try revealTogether([snooze], surface: app, app: app, fullyVisible: false)
        snooze.tap()
        let savedSnooze = "42420000-0000-8000-8000-000000000055|2037-05-02T20:00:00.000Z"
        try waitForLabel("snoozed|1|1|\(savedSnooze)|pending read", on: receipt)
        try require(snoozed.waitForExistence(timeout: 6) && !snooze.exists && markDone.exists,
                    "The snoozed row should show its wake and still offer Done", app)
        let visibleWake = snoozed.label

        reopen.tap()
        try waitForLabel("1", on: reopens)
        try openBriefing(app, app: app)
        try waitForLabel("snoozed|2|1|\(savedSnooze)|read", on: receipt)
        try require(snoozed.waitForExistence(timeout: 6) && snoozed.label == visibleWake && markDone.exists,
                    "A fresh read should show the original wake and receipt", app)

        try revealTogether([markDone], surface: app, app: app, fullyVisible: false)
        markDone.tap()
        let savedDone = "42420000-0000-8000-8000-000000000056|2037-05-02T19:00:00.002Z"
        try waitForLabel("done|2|2|\(savedDone)|pending read", on: receipt)
        try require(done.waitForExistence(timeout: 6) && !snoozed.exists && !markDone.exists,
                    "Done should replace the selected row’s Snooze controls", app)

        reopen.tap()
        try waitForLabel("2", on: reopens)
        try openBriefing(app, app: app)
        try waitForLabel("done|3|2|\(savedDone)|read", on: receipt)
        try require(done.waitForExistence(timeout: 6) && target.exists && neighboringRow.exists &&
                    stale.waitForExistence(timeout: 6) && !snooze.exists && !markDone.exists,
                    "Fresh Chat should show the same closed row, untouched sibling and stale review", app)
        try assertTransport(app)
        try capture(app, "ordinary-morning-commitment-done-reopened")
    }

    /// The denominator is fixed independently of control visibility. The S08
    /// briefing and shipment are separate cards. Each control counts at most once.
    func testSavedCardActionInventory() throws {
        continueAfterFailure = false
        executionTimeAllowance = 300
        deadline = ContinuousClock.now.advanced(by: .seconds(300))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "saved-card-inventory")

        let sample: [(title: String, action: String)] = [
            ("Thursday practice update", "Not useful"),
            ("Thursday skills session", "Not useful"),
            ("Invoice SYN-104", "Not useful"),
            ("Confirm volunteer roster", "Done"),
            ("Return the library permission slip", "Done"),
            ("Confirm the science fair table", "Done"),
            ("Send the class photo selection", "Done"),
            ("Invoice SYN-PHONE", "Not useful"),
            ("Invoice SYN-TOLL", "Not useful"),
            ("Invoice SYN-TODAY", "Not useful"),
            ("Delivery SYN-DELIVERY-08 expected today", "Done"),
            ("Submit the school activity form", "Mark done"),
            ("Trip plan · 2026-10-09", "Not useful"),
            ("Thanksgiving-week plan (2026)", "Not useful"),
        ]
        let read = app.staticTexts["fixture.inventory.read"]
        func expectRead(_ label: String) throws {
            try checkBudget()
            if read.exists && read.label == label {
                try assertTransport(app)
                return
            }
            let condition = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "label == %@", label), object: read)
            try require(XCTWaiter.wait(for: [condition], timeout: 6) == .completed,
                        "Missing exact availability read for \(label)", app)
            try assertTransport(app)
        }

        func available(_ element: XCUIElement) -> Bool {
            element.exists || element.waitForExistence(timeout: 6)
        }

        var observed = Set<String>()
        var reasonEditors = 0
        var denominator = 0
        for (page, row) in sample.enumerated() {
            let surface = app.scrollViews["fixture.inventory.\(page)"]
            try require(available(surface), "Missing saved message \(page)", app)
            if page == 10 { try openBriefing(surface, app: app) }
            try expectRead("inventory-\(page)")
            let title = surface.staticTexts[row.title]
            try require(available(title), "Missing saved title \(row.title)", app)
            // Static text can be visible without receiving taps. Require the saved
            // title in this page's viewport and reserve hit testing for the controls.
            let titleFrame = title.frame
            let viewport = surface.frame.intersection(app.frame)
            try require(!titleFrame.isEmpty && viewport.contains(CGPoint(x: titleFrame.midX, y: titleFrame.midY)),
                        "Expected visible title for \(row.title), frame=\(titleFrame) viewport=\(viewport)", app)
            denominator += 1
            if page == 10 {
                // Give no credit to the empty briefing that shares this message.
                let lead = surface.staticTexts["Your briefing is ready."]
                try require(lead.exists, "The briefing must stay in the sample", app)
                denominator += 1
            }
            func enabledButton(_ label: String) throws -> XCUIElement {
                let button = surface.buttons[label]
                try require(available(button), "Missing \(label) on \(row.title)", app)
                try revealTogether([button], surface: surface, app: app)
                try require(button.isEnabled && button.isHittable && !button.frame.isEmpty,
                            "Expected an enabled target for \(label) on \(row.title)", app)
                return button
            }
            let action = try enabledButton(row.action)
            if row.action == "Not useful" {
                action.tap()
                let save = surface.buttons["Save feedback"]
                try require(available(save) && !save.isEnabled,
                            "Saving without a reason should be disabled", app)
                try enabledButton("Choose a reason").tap()
                let option = app.buttons["Not relevant"].firstMatch
                try require(available(option) && option.isHittable,
                            "Expected a selectable feedback reason", app)
                option.tap()
                let enabled = XCTNSPredicateExpectation(
                    predicate: NSPredicate(format: "enabled == true"), object: save)
                try require(XCTWaiter.wait(for: [enabled], timeout: 6) == .completed,
                            "The chosen reason did not enable Save", app)
                _ = try enabledButton("Save feedback")
                reasonEditors += 1
            }
            try require(observed.insert(row.title).inserted, "Duplicate card \(row.title)", app)
            try capture(app, "inventory-\(page)-enabled")
            print("E4_NATIVE page=\(page) title=\(row.title) control=\(row.action) enabled=true")
            app.buttons["Next example"].tap()
        }

        // With the same saved shipment but an unavailable route, neither
        // the envelope nor the prior page may supply a phantom action.
        let control = app.scrollViews["fixture.inventory.14"]
        try require(available(control), "Missing unavailable control", app)
        try openBriefing(control, app: app)
        try expectRead("shipment unavailable")
        try require(control.staticTexts[sample[10].title].exists &&
                    !control.buttons["Done"].exists && !control.buttons["Snooze 30 min"].exists,
                    "Unavailable shipment must remain readable without its controls", app)
        try capture(app, "inventory-unavailable-shipment")
        XCTAssertEqual(denominator, 15)
        XCTAssertEqual(reasonEditors, 8)
        XCTAssertEqual(observed.count, 14)
        XCTAssertGreaterThanOrEqual(observed.count * 100, denominator * 80)
        print("E4_NATIVE qualified=\(observed.count) total=\(denominator) reasonEditors=\(reasonEditors)")
        try assertTransport(app)
    }

    func testSavedCardsRenderTimesInOwnerZone() throws {
        continueAfterFailure = false
        deadline = ContinuousClock.now.advanced(by: .seconds(90))
        let app = XCUIApplication()
        defer { app.terminate() }
        try launch(app, fixture: "saved-card-clock")

        func text(containing time: String, and offset: String) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(
                format: "label CONTAINS %@ AND label CONTAINS %@", time, offset
            )).firstMatch
        }

        let beforeMidnight = text(containing: "Nov 25", and: "11:45")
        let afterMidnight = text(containing: "Nov 26", and: "12:15")
        try require(app.staticTexts["fixture.clock.owner"].label == "America/Los_Angeles",
                    "Saved owner zone must be Los Angeles", app)
        try require(app.staticTexts["fixture.clock.device"].label == "Asia/Tokyo",
                    "Fixture system default must differ from the owner zone", app)
        try require(beforeMidnight.exists, "Generated title should fall on the owner's previous civil date", app)
        try require(text(containing: "1:30", and: "GMT-7").exists, "First fold should keep the daylight offset", app)
        try require(text(containing: "1:30", and: "GMT-8").exists, "Second fold should keep the standard offset", app)

        let show = app.buttons["Show private boarding time"]
        try require(show.exists && show.value as? String == "Hidden", "Private timestamp must start hidden", app)
        try require(!afterMidnight.exists, "Private timestamp leaked into visible text", app)
        try revealTogether([show], surface: app, app: app, fullyVisible: false)
        show.tap()
        let hide = app.buttons["Hide private boarding time"]
        try require(hide.waitForExistence(timeout: waitBudget()), "Private timestamp did not reveal", app)
        let privateTime = hide.value as? String ?? ""
        try require(privateTime.contains("Nov 26") && privateTime.contains("12:15") && privateTime.contains("GMT-8"),
                    "Revealed timestamp should use the owner's next civil date and offset", app)
        hide.tap()
        try require(show.waitForExistence(timeout: waitBudget()) && show.value as? String == "Hidden",
                    "Private timestamp should hide again", app)

        let share = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@ AND label CONTAINS %@",
            "Share ", "Nov 25", "11:45"
        )).firstMatch
        try revealTogether([share], surface: app, app: app, fullyVisible: false)
        try capture(app, "saved-generated-card-owner-clock")

        app.buttons["Status"].tap()
        try require(beforeMidnight.waitForExistence(timeout: waitBudget()),
                    "Saved status detail should use the previous owner date", app)
        try require(app.staticTexts["Time unavailable"].exists && !app.staticTexts["07:45 UTC"].exists,
                    "An ambiguous legacy time should not display as an owner clock", app)
        try capture(app, "saved-status-card-owner-clock")

        app.buttons["Resource"].tap()
        try require(afterMidnight.waitForExistence(timeout: waitBudget()),
                    "Saved resource detail should use the next owner date", app)
        try require(app.staticTexts["2026-11-26"].exists, "A civil date should stay unchanged", app)
        try assertTransport(app)
        try capture(app, "saved-resource-card-owner-clock")
    }

    private func launch(_ app: XCUIApplication, fixture: String, theme: String = "light", textSize: String = "default") throws {
        try checkBudget()
        app.launchArguments = ["--fixture-case", fixture, "--fixture-theme", theme,
                               "--fixture-text-size", textSize, "--fixture-nonce", UUID().uuidString]
        app.launch()
        try capture(app, "\(fixture)-launch-before-ready-assertion")
        let ready = app.staticTexts["fixture.ready"]
        try require(ready.waitForExistence(timeout: waitBudget()) && ready.label == "ready",
                    "Synthetic fixture failed to become ready", app)
        try require(!app.descendants(matching: .any).matching(identifier: "fixture.error").firstMatch.exists,
                    "Host reported fixture.error", app)
        try assertTransport(app)
    }

    private func assertTransport(_ app: XCUIApplication) throws {
        let violations = app.staticTexts["fixture.transport.violations"]
        try require(violations.exists && violations.label == "0", "Fixture transport must have zero unknown or mutation requests", app)
    }

    private func revealTogether(_ elements: [XCUIElement], surface: XCUIElement,
                                app: XCUIApplication, fullyVisible: Bool = true) throws {
        let key = surface.identifier
        let nestedScroll = surface.descendants(matching: .scrollView).firstMatch
        let scrolling = surface.elementType == .scrollView ? surface : (nestedScroll.exists ? nestedScroll : surface)
        var previousTarget: (identifier: String, minY: CGFloat)?
        var stalledGestures = 0
        while true {
            try checkBudget()
            let viewport = scrolling.frame.intersection(app.frame)
            guard !viewport.isNull, viewport.width > 0, viewport.height > 24 else { break }
            func visible(_ element: XCUIElement) -> Bool {
                guard element.exists else { return false }
                let frame = element.frame
                return element.isHittable && (fullyVisible ? viewport.contains(frame) : viewport.intersects(frame))
            }
            guard let target = elements.first(where: { !visible($0) }) else { return }
            guard target.exists, surfaceSwipes[key, default: 0] < 24 else { break }
            let frame = target.frame
            guard frame.minY.isFinite, frame.maxY.isFinite else { break }
            let targetIdentity = target.identifier + "|" + target.label
            if let previousTarget, previousTarget.identifier == targetIdentity,
               abs(frame.minY - previousTarget.minY) < 2 {
                stalledGestures += 1
            } else {
                stalledGestures = 0
            }
            guard stalledGestures < 3 else { break }
            previousTarget = (targetIdentity, frame.minY)
            let displacement = scrollDisplacement(target: frame, viewport: viewport, fullyVisible: fullyVisible)
            let upward = displacement > 0
            let startY = upward ? viewport.maxY - 12 : viewport.minY + 12
            let distance = min(abs(displacement), viewport.height - 24)
            let endY = startY + (upward ? -distance : distance)
            let origin = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
            let start = origin.withOffset(CGVector(dx: viewport.midX - app.frame.minX, dy: startY - app.frame.minY))
            let end = origin.withOffset(CGVector(dx: viewport.midX - app.frame.minX, dy: endY - app.frame.minY))
            surfaceSwipes[key, default: 0] += 1
            print("NATIVE_SCROLL surface=\(key) gesture=\(surfaceSwipes[key, default: 0]) target=\(frame) viewport=\(viewport) displacement=\(displacement)")
            // A bounded controlled drag avoids fling overshoot. Re-evaluate the
            // target after every gesture, including when a return overshoots it.
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.15)
        }
        try require(false, "Could not expose required native elements within 24 total controlled drags with measurable progress for this surface", app)
    }

    private func scrollDisplacement(target: CGRect, viewport: CGRect, fullyVisible: Bool) -> CGFloat {
        let desired: CGFloat
        if !fullyVisible || target.height > viewport.height {
            desired = target.midY - viewport.midY
        } else if target.minY < viewport.minY + 24 {
            desired = target.minY - (viewport.minY + 24)
        } else if target.maxY > viewport.maxY - 24 {
            desired = target.maxY - (viewport.maxY - 24)
        } else {
            desired = target.midY - viewport.midY
        }
        // Native scroll recognition consumes about 10pt before content moves.
        // Compensate within the same bounded gesture, leaving a 24pt inset
        // for precise alignment. Distant targets use a longer traversal so
        // long AX5 journeys stay within the bounded traversal budget.
        let distance = max(24, min(abs(desired) + 12, viewport.height * 0.85))
        return desired < 0 ? -distance : distance
    }

    /// Coordinate conversion can subtract fractional screen origins from each
    /// other, returning 44.nextDown for a 44pt frame. Allow only eight ULPs of
    /// those coordinates, never a pixel-sized or point-sized target deficit.
    private func meetsMinimumTargetHeight(_ frame: CGRect) -> Bool {
        guard frame.minY.isFinite, frame.maxY.isFinite, frame.height.isFinite else { return false }
        let tolerance = 8 * max(44, max(abs(frame.minY), abs(frame.maxY))).ulp
        return frame.height + tolerance >= 44
    }

    private func targetMeasurement(_ element: XCUIElement, frame: CGRect, hittable: Bool) -> String {
        "label=\(element.label), type=\(element.elementType.rawValue), height=\(String(format: "%.17g", Double(frame.height))), minY=\(String(format: "%.17g", Double(frame.minY))), maxY=\(String(format: "%.17g", Double(frame.maxY))), hittable=\(hittable)"
    }

    /// Row-major order for the default flow layout, using same-viewport native frames.
    private func precedes(_ first: CGRect, _ second: CGRect) -> Bool {
        if abs(first.midY - second.midY) <= min(first.height, second.height) / 2 {
            return first.maxX <= second.minX + 1
        }
        return first.maxY <= second.minY + 1
    }

    private func waitBudget() throws -> TimeInterval {
        try checkBudget()
        let remaining = ContinuousClock.now.duration(to: deadline)
        let components = remaining.components
        return min(3, Double(components.seconds) + Double(components.attoseconds) / 1e18)
    }

    private func checkBudget() throws {
        guard ContinuousClock.now < deadline else {
            XCTFail("Native capability exceeded its monotonic budget")
            throw CapabilityFailure.budget
        }
    }

    private func require(_ condition: Bool, _ message: String, _ app: XCUIApplication,
                         file: StaticString = #filePath, line: UInt = #line) throws {
        guard condition else {
            try capture(app, "failure-before-assertion")
            XCTFail(message, file: file, line: line)
            throw CapabilityFailure.assertion
        }
    }

    private func capture(_ app: XCUIApplication, _ name: String) throws {
        try checkBudget()
        guard attachmentCount + 2 <= 160 else {
            XCTFail("Native capability attachment count exceeded 160")
            throw CapabilityFailure.budget
        }
        let png = XCUIScreen.main.screenshot().pngRepresentation
        guard png.count <= maximumPNGBytes - retainedPNGBytes else {
            XCTFail("Native capability PNG bytes exceeded 64MiB")
            throw CapabilityFailure.budget
        }
        retainedPNGBytes += png.count
        let image = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        image.name = name
        image.lifetime = .keepAlways
        add(image)
        let tree = XCTAttachment(string: String(app.debugDescription.prefix(32_768)))
        tree.name = name + "-native-tree"
        tree.lifetime = .keepAlways
        add(tree)
        attachmentCount += 2
        try checkBudget()
    }
}

@MainActor
final class PhoneCalendarPublisherRecoveryUITests: XCTestCase {
    func testCancelThenConfirmReplacement() throws {
        let app = try launchCalendar("calendar-recovery")
        defer { app.terminate() }
        try openReplacement(app)
        let cancel = app.buttons["Cancel"]
        if cancel.exists, cancel.isHittable {
            cancel.tap()
        } else {
            // iOS can anchor the confirmation to the replacement row as a popover.
            // Tap above the anchored popover, as in the native acceptance run.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.46)).tap()
        }
        XCTAssertTrue(app.buttons["Replace and upload from this iPhone"].waitForNonExistence(timeout: 5))
        try reveal(app.staticTexts["phone-calendar.coverage"], in: app, directionUp: false)
        assertStale(app)
        XCTAssertFalse(app.buttons["Sync now"].exists)
        try reveal(app.buttons["Review and replace calendar sharing"], in: app)
        app.buttons["Review and replace calendar sharing"].tap()
        app.buttons["Replace and upload from this iPhone"].tap()

        let coverage = app.staticTexts["phone-calendar.coverage"]
        try reveal(coverage, in: app, directionUp: false)
        let current = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@", "within the last 30 minutes"), object: coverage
        )
        XCTAssertEqual(XCTWaiter.wait(for: [current], timeout: 12), .completed)
        XCTAssertTrue(app.buttons["Sync now"].exists)
    }

    func testConcurrentGenerationKeepsWarningAndBlocksPublication() throws {
        let app = try launchCalendar("calendar-race")
        defer { app.terminate() }
        try openReplacement(app)
        app.buttons["Replace and upload from this iPhone"].tap()

        let changed = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "changed on the server")).firstMatch
        try reveal(changed, in: app, directionUp: false)
        assertStale(app)
        XCTAssertFalse(app.buttons["Sync now"].exists)
    }

    private func launchCalendar(_ scenario: String) throws -> XCUIApplication {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["B3_PUBLISHER_UI_FIXTURE"] == "1",
                          "The disposable B3 loopback server is required")
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--fixture-case", scenario, "--fixture-theme", "light",
                               "--fixture-text-size", "default", "--fixture-nonce", UUID().uuidString]
        app.launch()
        XCTAssertTrue(app.staticTexts["fixture.ready"].waitForExistence(timeout: 15))
        let calendarSettings = app.buttons["iPhone calendars"]
        try reveal(calendarSettings, in: app)
        calendarSettings.tap()
        return app
    }

    private func openReplacement(_ app: XCUIApplication) throws {
        let review = app.buttons["Review replacement calendars"]
        try reveal(review, in: app)
        assertStale(app)
        XCTAssertFalse(app.buttons["Sync now"].exists)
        review.tap()
        let wanted = app.switches["phone-calendar.selection.wanted"]
        let withheld = app.switches["phone-calendar.selection.withheld"]
        try reveal(wanted, in: app)
        XCTAssertEqual(wanted.value as? String, "0")
        wanted.tap()
        try reveal(withheld, in: app)
        XCTAssertEqual(withheld.value as? String, "0")
        let replace = app.buttons["Review and replace calendar sharing"]
        try reveal(replace, in: app)
        replace.tap()
        XCTAssertTrue(app.buttons["Replace and upload from this iPhone"].waitForExistence(timeout: 5))
    }

    private func assertStale(_ app: XCUIApplication) {
        let coverage = app.staticTexts["phone-calendar.coverage"]
        XCTAssertTrue(coverage.exists)
        XCTAssertTrue(coverage.label.contains("older than 30 minutes"))
    }

    private func reveal(_ element: XCUIElement, in app: XCUIApplication, directionUp: Bool = true) throws {
        for _ in 0..<10 {
            if element.exists && element.isHittable { return }
            if directionUp { app.swipeUp() } else { app.swipeDown() }
        }
        XCTAssertTrue(element.exists && element.isHittable, "Expected visible element: \(element)")
    }
}
