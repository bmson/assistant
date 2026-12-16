#if DEBUG
import XCTest
@testable import Assistant

final class DerivedHealthWithdrawalTests: XCTestCase {
    private let scope = DerivedHealthWithdrawals.Scope(
        owner: "fictional-owner", publisher: "fictional-device", authority: "fixture-scope"
    )

    func testScopeUsesSignedInOwnerAndPairedPublisher() {
        func binding(owner: String?, token: String) -> DerivedHealthWithdrawals.Scope? {
            .signedIn(owner: owner, pairedToken: token, readbackOwner: scope.owner, authority: scope.authority)
        }

        XCTAssertNil(binding(owner: nil, token: "asd1_fictional-device_secret"))
        XCTAssertNil(binding(owner: "other-owner", token: "asd1_fictional-device_secret"))
        XCTAssertNil(binding(owner: scope.owner, token: "installation-token"))
        XCTAssertNil(binding(owner: scope.owner, token: "asd1__secret"))
        XCTAssertEqual(binding(owner: scope.owner, token: "asd1_fictional-device_secret"), scope)
        XCTAssertEqual(binding(owner: scope.owner, token: "asd1_fictional-device_new-secret"), scope)
    }

    func testReopenedStoreKeepsPauseAndRetryOperation() throws {
        try withStore { store in
            let operation = UUID()
            XCTAssertNil(try store.pending(.steps, in: scope))
            XCTAssertEqual(try store.begin(.steps, in: scope, operation: operation), operation)

            let reopened = DerivedHealthWithdrawals(directory: store.directory)
            XCTAssertEqual(try reopened.pending(.steps, in: scope), operation)
            XCTAssertEqual(try reopened.begin(.steps, in: scope, operation: UUID()), operation)
        }
    }

    func testAmbiguousReadbackKeepsPauseUntilExactDisabledOperation() throws {
        try withStore { store in
            let operation = try store.begin(.steps, in: scope, operation: UUID())
            XCTAssertTrue(try store.reconcile(.steps, in: scope, enabled: true, operationId: operation.uuidString))
            XCTAssertTrue(try store.reconcile(.steps, in: scope, enabled: false, operationId: nil))
            XCTAssertTrue(try store.reconcile(.steps, in: scope, enabled: false, operationId: UUID().uuidString))
            XCTAssertEqual(try store.pending(.steps, in: scope), operation)

            XCTAssertFalse(try store.reconcile(.steps, in: scope, enabled: false,
                                               operationId: operation.uuidString.lowercased()))
            XCTAssertNil(try DerivedHealthWithdrawals(directory: store.directory).pending(.steps, in: scope))
        }
    }

    func testAnotherOwnerPublisherAuthorityOrKindCannotReconcilePause() throws {
        try withStore { store in
            let operation = try store.begin(.steps, in: scope, operation: UUID())
            for replacement in [
                DerivedHealthWithdrawals.Scope(owner: "other-owner", publisher: scope.publisher, authority: scope.authority),
                .init(owner: scope.owner, publisher: "replacement-device", authority: scope.authority),
                .init(owner: scope.owner, publisher: scope.publisher, authority: "fresh-after-recovery"),
            ] {
                XCTAssertNil(try store.pending(.steps, in: replacement))
                XCTAssertFalse(try store.reconcile(.steps, in: replacement, enabled: false,
                                                   operationId: operation.uuidString))
            }

            XCTAssertNil(try store.pending(.workouts, in: scope))
            XCTAssertEqual(try store.pending(.steps, in: scope), operation)
        }
    }

    func testFileContainsOnlyOperationAndInvalidMarkerFailsClosed() throws {
        try withStore { store in
            let operation = try store.begin(.sleepWake, in: scope, operation: UUID())
            let contents = try FileManager.default.contentsOfDirectory(at: store.directory, includingPropertiesForKeys: nil)
            let file = try XCTUnwrap(contents.first)
            XCTAssertEqual(contents.count, 1)
            XCTAssertEqual(try Data(contentsOf: file), Data(operation.uuidString.utf8))
            XCTAssertEqual(try store.directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)

            try Data("invalid-operation".utf8).write(to: file)
            XCTAssertThrowsError(try store.pending(.sleepWake, in: scope))
            XCTAssertThrowsError(try store.begin(.sleepWake, in: scope, operation: UUID()))
            XCTAssertThrowsError(try store.reconcile(.sleepWake, in: scope, enabled: false, operationId: operation.uuidString))
        }
    }

    private func withStore(_ test: (DerivedHealthWithdrawals) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        try test(DerivedHealthWithdrawals(directory: root))
    }
}

final class DerivedHealthSummaryExpiryTests: XCTestCase {
    private let expiry = Date(timeIntervalSince1970: 1_797_062_400)
    private let timestamp = "2026-12-12T08:00:00.000Z"

    func testExpiresEachSummaryAtItsDeadlineAndRetainsConsentAfterResume() throws {
        let before = expiry.addingTimeInterval(-0.001)
        var read = try summaries(deadline: timestamp).retainingCurrentSummaries(at: before)
        XCTAssertEqual(read.nextSummaryExpiry, expiry)
        XCTAssertEqual(read.kinds.first?.latest?.summary.count, 0)
        read = read.retainingCurrentSummaries(at: expiry)
        XCTAssertNil(read.kinds.first?.latest)
        XCTAssertEqual(read.kinds.first?.enabled, true)
        XCTAssertEqual(read.kinds.first?.revision, "steps-grant")
        XCTAssertEqual(read.kinds.last?.latest?.summary.minutes, 54)
        XCTAssertEqual(read.nextSummaryExpiry, expiry.addingTimeInterval(86_400))
        XCTAssertNil(read.retainingCurrentSummaries(at: before).kinds.first?.latest)
        let restored = read.retainingCurrentSummaries(at: expiry.addingTimeInterval(86_401))
        XCTAssertTrue(restored.kinds.allSatisfy { $0.latest == nil && $0.enabled })
        XCTAssertNil(restored.nextSummaryExpiry)
    }

    func testBackgroundDropsUnexpiredReadbackAndRejectsEarlierRequests() throws {
        var session = DerivedHealthReadbackSession()
        let old = try XCTUnwrap(session.beginRefresh())
        session.readback = try summaries(deadline: timestamp)
        XCTAssertEqual(session.readback?.kinds.compactMap { $0.latest }.count, 2)

        session.invalidate()
        XCTAssertNil(session.readback)
        XCTAssertNotEqual(old, session.version)
        let resumed = try XCTUnwrap(session.beginRefresh())
        XCTAssertNotEqual(old, resumed)
        XCTAssertNil(session.readback)
        session.readback = try summaries(deadline: timestamp, enabled: false)
        XCTAssertEqual(session.readback?.kinds.first?.enabled, false)
    }

    func testForegroundDuringWithdrawalWaitsForWriteAndCoalescesRefresh() throws {
        var session = DerivedHealthReadbackSession()
        let write = session.beginChange()
        session.invalidate()
        XCTAssertNotEqual(write, session.version)
        XCTAssertTrue(session.changing)
        XCTAssertNil(session.beginRefresh())
        XCTAssertNil(session.beginRefresh())
        XCTAssertTrue(session.finishChange())
        XCTAssertFalse(session.changing)
        XCTAssertNotNil(session.beginRefresh())
        _ = session.beginChange()
        XCTAssertFalse(session.finishChange())
    }

    func testLeavingAgainClearsQueuedRefreshButKeepsWithdrawalMarker() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = DerivedHealthWithdrawals(directory: directory)
        let scope = DerivedHealthWithdrawals.Scope(owner: "owner", publisher: "phone", authority: "scope")
        let operation = try store.begin(.steps, in: scope, operation: UUID())
        var session = DerivedHealthReadbackSession()
        _ = session.beginChange()
        session.invalidate()
        XCTAssertNil(session.beginRefresh())
        session.invalidate()
        XCTAssertFalse(session.finishChange())
        XCTAssertEqual(try store.pending(.steps, in: scope), operation)
        XCTAssertFalse(try store.reconcile(.steps, in: scope, enabled: false, operationId: operation.uuidString))
        XCTAssertNil(try store.pending(.steps, in: scope))
    }

    func testInvalidOrWithdrawnSummaryCannotHideAnotherKind() throws {
        let before = expiry.addingTimeInterval(-1)
        for value in [nil, NSNull(), 0, "invalid", "2027-02-30T08:00:00.000Z"] as [Any?] {
            let read = try summaries(deadline: value).retainingCurrentSummaries(at: before)
            XCTAssertNil(read.kinds.first?.latest)
            XCTAssertEqual(read.kinds.last?.latest?.summary.count, 2)
        }
        let off = try summaries(deadline: timestamp, enabled: false)
        XCTAssertNil(off.retainingCurrentSummaries(at: before).kinds.first?.latest)
        let mismatch = try summaries(deadline: timestamp, summaryKind: "workouts")
        XCTAssertNil(mismatch.retainingCurrentSummaries(at: before).kinds.first?.latest)
    }

    private func summaries(deadline: Any?, enabled: Bool = true, summaryKind: String = "steps") throws -> DerivedHealthRead {
        var first: [String: Any] = [
            "date": "2026-11-12", "summary": ["kind": summaryKind, "count": 0] as [String: Any],
        ]
        if let deadline { first["expiresAt"] = deadline }
        let second: [String: Any] = [
            "date": "2026-11-13", "expiresAt": "2026-12-13T08:00:00.000Z",
            "summary": ["kind": "workouts", "count": 2, "minutes": 54] as [String: Any],
        ]
        let kinds: [[String: Any]] = [
            ["kind": "steps", "enabled": enabled, "revision": "steps-grant", "latest": first],
            ["kind": "workouts", "enabled": true, "revision": "workouts-grant", "latest": second],
        ]
        let data = try JSONSerialization.data(withJSONObject: [
            "ownerId": "fictional-owner", "scope": "fictional-scope",
            "timeZone": "America/Los_Angeles", "kinds": kinds,
        ] as [String: Any])
        return try JSONDecoder().decode(DerivedHealthRead.self, from: data)
    }
}

final class DerivedHealthSuggestionTests: XCTestCase {
    // Midnight in the enrolled owner zone (America/Los_Angeles).
    private let wireDeadline = "2026-12-12T08:00:00.000Z"
    private let deadline = Date(timeIntervalSince1970: 1_797_062_400)

    func testVerifiedSuggestionExpiresAtServerDeadline() throws {
        let previous = try read()
        let fresh = try read(suggestion: true, expiresAt: wireDeadline)
        let before = deadline.addingTimeInterval(-0.001)
        let advice = try XCTUnwrap(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: before))

        XCTAssertEqual(advice, .lighterDay(until: deadline))
        XCTAssertTrue(advice.isCurrent(at: before))
        XCTAssertFalse(advice.isCurrent(at: deadline))
        XCTAssertFalse(advice.isCurrent(at: deadline.addingTimeInterval(1)))
        XCTAssertNil(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: deadline))
    }

    func testReadWithoutVerifiedDeadlineCannotShowPositiveSuggestion() throws {
        let previous = try read()
        let before = deadline.addingTimeInterval(-1)

        for expiresAt in [nil, "", "invalid"] as [String?] {
            let fresh = try read(suggestion: true, expiresAt: expiresAt)
            XCTAssertNil(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: before))
        }
        for value in [nil, false] as [Bool?] {
            let fresh = try read(suggestion: value, expiresAt: wireDeadline)
            XCTAssertEqual(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: before), .unavailable)
        }
    }

    func testChangedAuthorityOrWithdrawnConsentCannotShowSuggestion() throws {
        let previous = try read()
        let before = deadline.addingTimeInterval(-1)

        for (field, replacement) in [
            ("ownerId", "other-fictional-owner"),
            ("scope", "other-fictional-scope"),
            ("timeZone", "Pacific/Auckland"),
            ("revision", "other-fictional-revision"),
        ] {
            let fresh = try read(suggestion: true, expiresAt: wireDeadline, changedIdentity: [field: replacement])
            XCTAssertNil(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: before), field)
        }
        for (enabled, briefingEnabled) in [(false, true), (true, false)] {
            let fresh = try read(suggestion: true, expiresAt: wireDeadline,
                                 enabled: enabled, briefingEnabled: briefingEnabled)
            XCTAssertNil(DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: before))
        }
    }

    private func read(suggestion: Bool? = nil, expiresAt: String? = nil, enabled: Bool = true,
                      briefingEnabled: Bool = true, changedIdentity: [String: String] = [:]) throws -> DerivedHealthRead {
        var fields: [String: Any] = [
            "ownerId": "fictional-owner",
            "scope": "fictional-scope",
            "timeZone": "America/Los_Angeles",
            "revision": "fictional-revision",
            "kinds": [["kind": "sleepWake", "enabled": enabled, "briefingEnabled": briefingEnabled]],
        ]
        if let suggestion { fields["suggestLighterDay"] = suggestion }
        if let expiresAt { fields["suggestionExpiresAt"] = expiresAt }
        for (field, replacement) in changedIdentity { fields[field] = replacement }
        let data = try JSONSerialization.data(withJSONObject: fields)
        return try JSONDecoder().decode(DerivedHealthRead.self, from: data)
    }
}
#endif
