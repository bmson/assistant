import Contacts
import XCTest
@testable import Assistant

@MainActor
final class ContactFieldImportTests: XCTestCase {
    func testLimitedSelectionRechecksTheExactPropertyAndSameNameContactID() async {
        let other = ImportContactChoice(id: "fictional-first", name: "Sam Vale")
        let chosen = ImportContactChoice(id: "fictional-second", name: "Sam Vale")
        let otherNumber = ContactFieldOption(id: "second-field", label: "Work", value: "+1 (202) 555-0109")
        let selected = ContactFieldOption(id: "first-field", label: "Mobile", value: "+1 (202) 555-0104")
        let source = Fixture(allowed: [.init(contact: other, options: [selected]), .init(contact: chosen, options: [selected, otherNumber])])

        let allowed = await source.stillAllows(chosen, field: selected, kind: .phone)
        XCTAssertTrue(allowed)
        XCTAssertEqual(source.reads, [chosen.id])

        source.allowed = [.init(contact: other, options: [selected]), .init(contact: chosen, options: [otherNumber])]
        let removedField = await source.stillAllows(chosen, field: selected, kind: .phone)
        XCTAssertFalse(removedField)
        source.allowed = [.init(contact: other, options: [selected])]
        let removedContact = await source.stillAllows(chosen, field: selected, kind: .phone)
        XCTAssertFalse(removedContact)
        source.access = .denied
        let denied = await source.stillAllows(other, field: selected, kind: .phone)
        XCTAssertFalse(denied)
        XCTAssertEqual(source.reads, [chosen.id, chosen.id, chosen.id])
        source.access = .limited
        source.revokeOnRead = true
        let revoked = await source.stillAllows(other, field: selected, kind: .phone)
        XCTAssertFalse(revoked)
    }

    func testOnlyInternationalNumbersCanBeSubmittedAndReadbackMatchesTheOperation() throws {
        let number = ContactFieldOption(id: "field", label: "Mobile", value: "+1 (202) 555-0104")
        XCTAssertEqual(ContactImportKind.phone.normalize(number.value), "+12025550104")
        for invalid in ["202 555 0104", "+1 202 555 0104 x3", "+1 202 555 0104,123", "1-800-EXAMPLE"] {
            XCTAssertNil(ContactImportKind.phone.normalize(invalid))
        }
        let submission = ContactFieldSubmission(
            kind: .phone,
            value: try XCTUnwrap(ContactImportKind.phone.normalize(number.value)),
            destinationId: "fictional-person",
            expectedContactRevision: "displayed-revision"
        )
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(submission)) as? [String: Any])
        XCTAssertEqual(Set(payload.keys), ["operationId", "phone", "destinationId", "expectedContactRevision"])
        let result = ContactFieldImportResult(outcome: .saved, operationId: submission.operationId,
            contactId: submission.destinationId, phone: submission.value)
        XCTAssertTrue(result.verifies(submission))
        let other = ContactFieldImportResult(outcome: .saved, operationId: submission.operationId,
            contactId: "other-person", phone: submission.value)
        XCTAssertFalse(other.verifies(submission))
        let unrelatedOperation = ContactFieldImportResult(outcome: .saved, operationId: UUID().uuidString,
            contactId: submission.destinationId, phone: submission.value)
        XCTAssertFalse(unrelatedOperation.verifies(submission))
    }

    func testEmailRechecksTheExactChosenFieldUnderLimitedAccess() async throws {
        let contact = ImportContactChoice(id: "synthetic-source", name: "Sam Vale")
        let personal = ContactFieldOption(id: "personal", label: "Home", value: "Sam+Notes@example.test")
        let work = ContactFieldOption(id: "work", label: "Work", value: "sam.work@example.test")
        let source = Fixture(allowed: [.init(contact: contact, options: [personal, work])])
        let allowed = await source.stillAllows(contact, field: work, kind: .email)
        XCTAssertTrue(allowed)
        XCTAssertEqual(source.requestedKinds, [.email])
        source.allowed = [.init(contact: contact, options: [personal])]
        let removed = await source.stillAllows(contact, field: work, kind: .email)
        XCTAssertFalse(removed)
        source.allowed = [.init(contact: contact, options: [personal, work])]
        source.revokeOnRead = true
        let revoked = await source.stillAllows(contact, field: work, kind: .email)
        XCTAssertFalse(revoked)

        XCTAssertEqual(ContactImportKind.email.normalize(personal.value), "sam+notes@example.test")
        for invalid in ["Sam <sam@example.test>", "sam@example.test, work@example.test", "sam@example.test\n", "sam..test@example.test"] {
            XCTAssertNil(ContactImportKind.email.normalize(invalid))
        }
        let submission = ContactFieldSubmission(kind: .email, value: work.value,
                                                destinationId: "fictional-person", expectedContactRevision: "reviewed")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(submission)) as? [String: Any])
        XCTAssertEqual(Set(body.keys), ["operationId", "email", "destinationId", "expectedContactRevision"])
        XCTAssertEqual(body["email"] as? String, work.value)
        let receipt = ContactFieldImportResult(outcome: .saved, operationId: submission.operationId,
                                               contactId: submission.destinationId, phone: nil, email: work.value)
        XCTAssertTrue(receipt.verifies(submission))
        let wrongField = ContactFieldImportResult(outcome: .saved, operationId: submission.operationId,
                                                  contactId: submission.destinationId, phone: work.value)
        XCTAssertFalse(wrongField.verifies(submission))
    }

    private final class Fixture: ContactsImportSource {
        var access: CNAuthorizationStatus = .limited
        var allowed: [ImportedContactFields]
        var reads: [String] = []
        var requestedKinds: [ContactImportKind] = []
        var revokeOnRead = false

        init(allowed: [ImportedContactFields]) { self.allowed = allowed }
        func requestAccess() async throws { XCTFail("Unexpected permission request") }
        func choices() async throws -> [ImportContactChoice] { allowed.map(\.contact) }
        func fields(for id: String, kind: ContactImportKind) async throws -> ImportedContactFields {
            reads.append(id)
            requestedKinds.append(kind)
            if revokeOnRead { access = .denied }
            guard let choice = allowed.first(where: { $0.contact.id == id }) else { throw URLError(.resourceUnavailable) }
            return choice
        }
    }
}
