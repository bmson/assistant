import Contacts
import XCTest
@testable import Assistant

@MainActor
final class ContactPhoneImportTests: XCTestCase {
    func testLimitedSelectionRechecksTheExactPropertyAndSameNameContactID() async {
        let other = PhoneContactChoice(id: "fictional-first", name: "Sam Vale")
        let chosen = PhoneContactChoice(id: "fictional-second", name: "Sam Vale")
        let otherNumber = ContactPhoneOption(id: "second-field", label: "Work", number: "+1 (202) 555-0109")
        let selected = ContactPhoneOption(id: "first-field", label: "Mobile", number: "+1 (202) 555-0104")
        let source = Fixture(allowed: [.init(contact: other, phones: [selected]), .init(contact: chosen, phones: [selected, otherNumber])])

        let allowed = await source.stillAllows(chosen, phone: selected)
        XCTAssertTrue(allowed)
        XCTAssertEqual(source.reads, [chosen.id])

        source.allowed = [.init(contact: other, phones: [selected]), .init(contact: chosen, phones: [otherNumber])]
        let removedField = await source.stillAllows(chosen, phone: selected)
        XCTAssertFalse(removedField)
        source.allowed = [.init(contact: other, phones: [selected])]
        let removedContact = await source.stillAllows(chosen, phone: selected)
        XCTAssertFalse(removedContact)
        source.access = .denied
        let denied = await source.stillAllows(other, phone: selected)
        XCTAssertFalse(denied)
        XCTAssertEqual(source.reads, [chosen.id, chosen.id, chosen.id])
        source.access = .limited
        source.revokeOnRead = true
        let revoked = await source.stillAllows(other, phone: selected)
        XCTAssertFalse(revoked)
    }

    func testOnlyInternationalNumbersCanBeSubmittedAndReadbackMatchesTheOperation() throws {
        let number = ContactPhoneOption(id: "field", label: "Mobile", number: "+1 (202) 555-0104")
        XCTAssertEqual(number.canonicalNumber, "+12025550104")
        for invalid in ["202 555 0104", "+1 202 555 0104 x3", "+1 202 555 0104,123", "1-800-EXAMPLE"] {
            XCTAssertNil(ContactPhoneOption(id: "field", label: "Other", number: invalid).canonicalNumber)
        }
        let submission = ContactPhoneSubmission(
            phone: try XCTUnwrap(number.canonicalNumber),
            destinationId: "fictional-person",
            expectedContactRevision: "displayed-revision"
        )
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(submission)) as? [String: Any])
        XCTAssertEqual(Set(payload.keys), ["operationId", "phone", "destinationId", "expectedContactRevision"])
        let result = ContactPhoneImportResult(outcome: .saved, operationId: submission.operationId,
            contactId: submission.destinationId, phone: submission.phone)
        XCTAssertTrue(result.verifies(submission))
        let other = ContactPhoneImportResult(outcome: .saved, operationId: submission.operationId,
            contactId: "other-person", phone: submission.phone)
        XCTAssertFalse(other.verifies(submission))
        let unrelatedOperation = ContactPhoneImportResult(outcome: .saved, operationId: UUID().uuidString,
            contactId: submission.destinationId, phone: submission.phone)
        XCTAssertFalse(unrelatedOperation.verifies(submission))
    }

    private final class Fixture: PhoneContactsSource {
        var access: CNAuthorizationStatus = .limited
        var allowed: [ContactPhoneOptions]
        var reads: [String] = []
        var revokeOnRead = false

        init(allowed: [ContactPhoneOptions]) { self.allowed = allowed }
        func requestAccess() async throws { XCTFail("Unexpected permission request") }
        func choices() async throws -> [PhoneContactChoice] { allowed.map(\.contact) }
        func phones(for id: String) async throws -> ContactPhoneOptions {
            reads.append(id)
            if revokeOnRead { access = .denied }
            guard let choice = allowed.first(where: { $0.contact.id == id }) else { throw URLError(.resourceUnavailable) }
            return choice
        }
    }
}
