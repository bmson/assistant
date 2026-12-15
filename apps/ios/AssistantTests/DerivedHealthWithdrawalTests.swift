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
#endif
