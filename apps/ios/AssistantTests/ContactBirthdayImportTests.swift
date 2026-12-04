import Contacts
import XCTest
@testable import Assistant

@MainActor
final class ContactBirthdayImportTests: XCTestCase {
    private static func birthday(id: String, month: Int, day: Int, year: Int? = nil) -> SelectedContactBirthday {
        .init(contact: .init(id: id, name: "Sam Vale"),
              date: ContactBirthdayDate(components: DateComponents(year: year, month: month, day: day)))
    }

    func testLimitedAccessVerifiesTheSelectedContactByIDEvenWhenNamesMatch() async {
        let first = Self.birthday(id: "source-a", month: 2, day: 29)
        let second = Self.birthday(id: "source-b", month: 5, day: 12, year: 1986)
        let source = Fixture(access: .limited, allowed: [first, second])
        let choices = try? await source.choices()
        XCTAssertEqual(choices, [first.contact, second.contact])
        let allowed = await source.stillAllows(second)
        XCTAssertTrue(allowed)
        XCTAssertEqual(source.reads, ["source-b"])
        source.allowed = [first]
        let removedFromLimitedSet = await source.stillAllows(second)
        XCTAssertFalse(removedFromLimitedSet)
        let stillAllowed = await source.stillAllows(first)
        XCTAssertTrue(stillAllowed)
    }

    func testDeniedRestrictedAndRevokedAccessNeverReadTheSelectedContact() async {
        let selected = Self.birthday(id: "source-a", month: 2, day: 29)
        let source = Fixture(access: .authorized, allowed: [selected])
        let allowed = await source.stillAllows(selected)
        XCTAssertTrue(allowed)
        XCTAssertEqual(source.reads, ["source-a"])
        for access: CNAuthorizationStatus in [.denied, .restricted, .notDetermined] {
            source.access = access
            let allowed = await source.stillAllows(selected)
            XCTAssertFalse(allowed)
        }
        XCTAssertEqual(source.reads, ["source-a"])
    }

    func testChangeOrRevocationDuringReviewRequiresSelectingAgain() async {
        let selected = Self.birthday(id: "source-a", month: 2, day: 29)
        let source = Fixture(access: .limited, allowed: [Self.birthday(id: "source-a", month: 3, day: 1)])
        let changed = await source.stillAllows(selected)
        XCTAssertFalse(changed)
        source.allowed = [selected]
        source.revokeOnRead = true
        let deniedMidRead = await source.stillAllows(selected)
        XCTAssertFalse(deniedMidRead)
    }

    func testUnknownYearAndExcludedYearSerializeAsNullWithNoContactMetadata() throws {
        for date in [
            Self.birthday(id: "source-a", month: 2, day: 29).date,
            Self.birthday(id: "source-a", month: 2, day: 29, year: 1988).date
        ] {
            let submission = ContactBirthdaySubmission(date: try XCTUnwrap(date), includeYear: false)
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(submission)) as? [String: Any])
            XCTAssertEqual(Set(json.keys), ["operationId", "month", "day", "year"])
            XCTAssertEqual(json["month"] as? Int, 2)
            XCTAssertEqual(json["day"] as? Int, 29)
            XCTAssertTrue(json["year"] is NSNull)
        }
        XCTAssertNil(Self.birthday(id: "source-a", month: 2, day: 30).date)
        XCTAssertNil(ContactBirthdayDate(components: DateComponents(calendar: Calendar(identifier: .hebrew), month: 2, day: 1)))
    }

    private final class Fixture: BirthdayContactsSource {
        var access: CNAuthorizationStatus
        var allowed: [SelectedContactBirthday]
        var reads: [String] = []
        var revokeOnRead = false

        init(access: CNAuthorizationStatus, allowed: [SelectedContactBirthday]) {
            self.access = access
            self.allowed = allowed
        }

        func requestAccess() async throws { XCTFail("Unexpected permission request") }
        func choices() async throws -> [ContactBirthdayChoice] { allowed.map(\.contact) }
        func birthday(for id: String) async throws -> SelectedContactBirthday {
            reads.append(id)
            if revokeOnRead { access = .denied }
            guard let choice = allowed.first(where: { $0.contact.id == id }) else { throw URLError(.resourceUnavailable) }
            return choice
        }
    }
}
