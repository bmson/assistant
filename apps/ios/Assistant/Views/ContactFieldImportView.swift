import Contacts
import ContactsUI
import SwiftUI
import UIKit

struct ImportContactChoice: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
}

enum ContactImportKind: String, Sendable {
    case phone, email

    var fieldName: String { self == .phone ? "phone number" : "email address" }
    var shortName: String { self == .phone ? "number" : "address" }
    var defaultLabel: String { self == .phone ? "Phone" : "Email" }

    func normalize(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch self {
        case .phone:
            guard raw.utf16.count <= 64, value.range(of: #"^\+[0-9(). \t-]+$"#, options: .regularExpression) != nil else { return nil }
            let normalized = value.filter { "+0123456789".contains($0) }
            return normalized.range(of: #"^\+[1-9][0-9]{6,14}$"#, options: .regularExpression) == nil ? nil : normalized
        case .email:
            let format = #"^(?:[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+\.)*[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#
            guard value.utf16.count <= 254,
                  !raw.unicodeScalars.contains(where: { $0.value < 32 || $0.value > 126 }),
                  let separator = value.firstIndex(of: "@"),
                  value[..<separator].utf16.count <= 64,
                  value.range(of: format, options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
            return value.lowercased()
        }
    }
}

struct ContactFieldOption: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let value: String
}

struct ImportedContactFields: Equatable, Sendable {
    let contact: ImportContactChoice
    let options: [ContactFieldOption]
}

@MainActor
protocol ContactsImportSource {
    var access: CNAuthorizationStatus { get }
    func requestAccess() async throws
    func choices() async throws -> [ImportContactChoice]
    func fields(for id: String, kind: ContactImportKind) async throws -> ImportedContactFields
}

extension ContactsImportSource {
    var hasAccess: Bool { access == .limited || access == .authorized }

    /// Re-check the exact selected property, contact identity and permission before sending.
    func stillAllows(_ contact: ImportContactChoice, field: ContactFieldOption, kind: ContactImportKind) async -> Bool {
        guard hasAccess, let current = try? await fields(for: contact.id, kind: kind) else { return false }
        return hasAccess && current.contact == contact && current.options.contains(field)
    }
}

private struct DeviceContactsImportSource: ContactsImportSource {
    var access: CNAuthorizationStatus { CNContactStore.authorizationStatus(for: .contacts) }

    func requestAccess() async throws {
        _ = try await CNContactStore().requestAccess(for: .contacts)
    }

    func choices() async throws -> [ImportContactChoice] {
        try await Task.detached {
            let request = CNContactFetchRequest(keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName)
            ])
            request.sortOrder = .userDefault
            var choices: [ImportContactChoice] = []
            try CNContactStore().enumerateContacts(with: request) { contact, _ in
                choices.append(Self.choice(contact))
            }
            return choices
        }.value
    }

    nonisolated private static func choice(_ contact: CNContact) -> ImportContactChoice {
        .init(id: contact.identifier, name: CNContactFormatter.string(from: contact, style: .fullName) ?? "Unnamed contact")
    }

    func fields(for id: String, kind: ContactImportKind) async throws -> ImportedContactFields {
        try await Task.detached {
            let key = kind == .phone ? CNContactPhoneNumbersKey : CNContactEmailAddressesKey
            let contact = try CNContactStore().unifiedContact(withIdentifier: id, keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
                key as CNKeyDescriptor
            ])
            let options: [ContactFieldOption]
            switch kind {
            case .phone:
                options = contact.phoneNumbers.map { field in
                    .init(id: field.identifier, label: field.label.map { CNLabeledValue<CNPhoneNumber>.localizedString(forLabel: $0) } ?? kind.defaultLabel,
                          value: field.value.stringValue)
                }
            case .email:
                options = contact.emailAddresses.map { field in
                    .init(id: field.identifier, label: field.label.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) } ?? kind.defaultLabel,
                          value: field.value as String)
                }
            }
            return ImportedContactFields(contact: Self.choice(contact), options: options)
        }.value
    }
}

struct ContactFieldSubmission: Encodable, Sendable {
    let operationId = UUID().uuidString.lowercased()
    let kind: ContactImportKind
    let value: String
    let destinationId: String
    let expectedContactRevision: String

    private enum CodingKeys: String, CodingKey {
        case operationId, phone, email, destinationId, expectedContactRevision
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(operationId, forKey: .operationId)
        try fields.encode(value, forKey: kind == .phone ? .phone : .email)
        try fields.encode(destinationId, forKey: .destinationId)
        try fields.encode(expectedContactRevision, forKey: .expectedContactRevision)
    }
}

struct ContactFieldImportResult: Decodable, Sendable {
    enum Outcome: String, Decodable {
        case saved, unconfirmed
        case alreadySaved = "already_saved"
        case destinationChanged = "destination_changed"
        case phoneConflict = "phone_conflict"
        case emailConflict = "email_conflict"
        case notFound = "not_found"
        case reviewRequired = "review_required"
    }

    let outcome: Outcome
    let operationId: String?
    let contactId: String?
    let phone: String?
    var email: String? = nil

    func verifies(_ submission: ContactFieldSubmission) -> Bool {
        (outcome == .saved || outcome == .alreadySaved)
            && operationId == submission.operationId
            && contactId == submission.destinationId
            && (submission.kind == .phone
                ? phone == submission.value && email == nil
                : email == submission.value && phone == nil)
    }
}

struct ContactFieldImportView: View {
    let kind: ContactImportKind
    let destination: PersonProfileContact
    let connection: Int
    var source: any ContactsImportSource = DeviceContactsImportSource()

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var access: CNAuthorizationStatus = .notDetermined
    @State private var choices: [ImportContactChoice] = []
    @State private var contact: ImportedContactFields?
    @State private var selected: ContactFieldOption?
    @State private var search = ""
    @State private var showingAccessPicker = false
    @State private var working = false
    @State private var finished = false
    @State private var pending: ContactFieldSubmission?
    @State private var message: String?

    var body: some View {
        AssistantForm {
            Section("Save to People") {
                Text(destination.name)
                if !destination.relationship.isEmpty { Text(destination.relationship).foregroundStyle(.secondary) }
                if !destination.aliases.isEmpty { Text(destination.aliases.joined(separator: ", ")).foregroundStyle(.secondary) }
                LabeledContent("People ID", value: String(destination.id.suffix(8)))
                    .font(.caption)
            }
            if let message { Section { Text(message) } }
            if let pending {
                Section { Button("Check save result") { Task { await submit(pending, checking: true) } } }
            } else if !finished {
                contactSections
            }
        }
        .disabled(working)
        .navigationTitle("Import \(kind.fieldName)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(finished ? "Done" : "Close") { dismiss() }.disabled(working)
            }
        }
        .interactiveDismissDisabled(working)
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
        .contactAccessPicker(isPresented: $showingAccessPicker) { _ in Task { await refresh() } }
    }

    @ViewBuilder
    private var contactSections: some View {
        switch access {
        case .notDetermined:
            Section {
                Button("Allow Contacts access") { Task {
                    do { try await source.requestAccess() }
                    catch { message = "Contacts access could not be opened." }
                    await refresh()
                } }
            } footer: {
                Text("Choose a contact, then select one \(kind.fieldName) to review.")
            }
        case .denied, .restricted:
            Section {
                Text("Contacts access is unavailable.")
                if access == .denied {
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                }
            }
        case .limited, .authorized:
            if let contact {
                Section("iPhone contact") {
                    Text(contact.contact.name)
                    if let selected, let value = kind.normalize(selected.value) {
                        fieldDisplay(selected.label, value: value)
                        Button("Choose another \(kind.shortName)") { self.selected = nil }
                    } else {
                        ForEach(contact.options) { field in
                            Button { selected = field } label: {
                                fieldDisplay(field.label, value: field.value)
                            }
                            .disabled(kind.normalize(field.value) == nil)
                        }
                        if !contact.options.contains(where: { kind.normalize($0.value) != nil }) {
                            Text(kind == .phone ? "Choose a number with a + country code." : "This contact has no supported email address.")
                        }
                    }
                    Button("Choose another contact") { self.contact = nil; selected = nil }
                }
                if let selected, kind.normalize(selected.value) != nil {
                    Section {
                        Button("Save \(kind.fieldName) to \(destination.name)") {
                            Task { await confirm(contact.contact, selected) }
                        }
                    } footer: {
                        switch kind {
                        case .phone:
                            Text("Saving makes this a recognized recipient number for Assistant. Other approval rules still apply.")
                        case .email:
                            Text("Assistant can recognize this address as a recipient. Gmail can treat it as a known sender based on this person’s existing trust. Other approval rules still apply.")
                        }
                    }
                }
            } else {
                Section("Choose a contact") {
                    TextField("Search contacts", text: $search)
                    ForEach(choices.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }) { choice in
                        Button(choice.name) { Task { await choose(choice) } }
                    }
                    if access == .limited {
                        Button("Manage allowed contacts") { showingAccessPicker = true }
                    }
                }
            }
        @unknown default:
            Section { Text("Contacts access is unavailable.") }
        }
    }

    @ViewBuilder
    private func fieldDisplay(_ label: String, value: String) -> some View {
        if kind == .phone {
            LabeledContent(label, value: value)
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Text(label).font(.caption).foregroundStyle(.secondary)
                Text(verbatim: value).fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func refresh() async {
        guard !working, !finished, pending == nil else { return }
        working = true
        defer { working = false }
        access = source.access
        if source.hasAccess {
            do { choices = try await source.choices() }
            catch {
                choices = []
                message = "Contacts could not be loaded."
            }
        }
        access = source.access
        if !source.hasAccess { choices = [] }
        if let contact, !choices.contains(contact.contact) {
            self.contact = nil
            selected = nil
        }
    }

    private func choose(_ choice: ImportContactChoice) async {
        working = true
        defer { working = false }
        message = nil
        guard source.hasAccess, let current = try? await source.fields(for: choice.id, kind: kind),
              source.hasAccess, current.contact == choice else {
            message = "This contact is no longer available."
            access = source.access
            return
        }
        contact = current
    }

    private func confirm(_ contact: ImportContactChoice, _ selected: ContactFieldOption) async {
        guard let value = kind.normalize(selected.value), let revision = destination.identityRevision else { return }
        working = true
        guard await source.stillAllows(contact, field: selected, kind: kind) else {
            self.contact = nil
            self.selected = nil
            working = false
            await refresh()
            message = "This contact or \(kind.shortName) changed. Choose it again to review."
            return
        }
        await submit(.init(kind: kind, value: value, destinationId: destination.id, expectedContactRevision: revision), checking: false)
    }

    private func submit(_ submission: ContactFieldSubmission, checking: Bool) async {
        working = true
        defer { working = false }
        do {
            let result = try await model.importContactField(connection: connection, submission: submission, checking: checking)
            switch result.outcome {
            case .saved, .alreadySaved:
                guard result.verifies(submission) else { throw APIError.invalidResponse }
                message = result.outcome == .saved ? "\(submission.value) was saved." : "\(submission.value) was already saved."
            case .destinationChanged, .notFound:
                message = "This People record changed. Open it again to review the destination."
            case .phoneConflict, .emailConflict:
                message = "This \(kind.shortName) is already saved to another person. Review People before importing it."
            case .reviewRequired:
                message = "This \(kind.shortName) needs review before it can be imported."
            case .unconfirmed:
                throw APIError.invalidResponse
            }
            finished = true
            pending = nil
            selected = nil
            contact = nil
        } catch {
            pending = submission
            message = "The save could not be confirmed. Check its result before importing again."
        }
    }
}
