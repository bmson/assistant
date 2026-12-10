import Contacts
import ContactsUI
import SwiftUI
import UIKit

struct PhoneContactChoice: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
}

struct ContactPhoneOption: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let number: String

    var canonicalNumber: String? {
        let value = number.trimmingCharacters(in: .whitespacesAndNewlines)
        guard number.utf16.count <= 64, value.range(of: #"^\+[0-9(). \t-]+$"#, options: .regularExpression) != nil else { return nil }
        let normalized = value.filter { "+0123456789".contains($0) }
        return normalized.range(of: #"^\+[1-9][0-9]{6,14}$"#, options: .regularExpression) == nil ? nil : normalized
    }
}

struct ContactPhoneOptions: Equatable, Sendable {
    let contact: PhoneContactChoice
    let phones: [ContactPhoneOption]
}

@MainActor
protocol PhoneContactsSource {
    var access: CNAuthorizationStatus { get }
    func requestAccess() async throws
    func choices() async throws -> [PhoneContactChoice]
    func phones(for id: String) async throws -> ContactPhoneOptions
}

extension PhoneContactsSource {
    var hasAccess: Bool { access == .limited || access == .authorized }

    /// Re-check the exact selected property, contact identity and permission before sending.
    func stillAllows(_ contact: PhoneContactChoice, phone: ContactPhoneOption) async -> Bool {
        guard hasAccess, let current = try? await phones(for: contact.id) else { return false }
        return hasAccess && current.contact == contact && current.phones.contains(phone)
    }
}

private struct DevicePhoneContactsSource: PhoneContactsSource {
    var access: CNAuthorizationStatus { CNContactStore.authorizationStatus(for: .contacts) }

    func requestAccess() async throws {
        _ = try await CNContactStore().requestAccess(for: .contacts)
    }

    func choices() async throws -> [PhoneContactChoice] {
        try await Task.detached {
            let request = CNContactFetchRequest(keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName)
            ])
            request.sortOrder = .userDefault
            var choices: [PhoneContactChoice] = []
            try CNContactStore().enumerateContacts(with: request) { contact, _ in
                choices.append(Self.choice(contact))
            }
            return choices
        }.value
    }

    nonisolated private static func choice(_ contact: CNContact) -> PhoneContactChoice {
        .init(id: contact.identifier, name: CNContactFormatter.string(from: contact, style: .fullName) ?? "Unnamed contact")
    }

    func phones(for id: String) async throws -> ContactPhoneOptions {
        try await Task.detached {
            let contact = try CNContactStore().unifiedContact(withIdentifier: id, keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
                CNContactPhoneNumbersKey as CNKeyDescriptor
            ])
            return ContactPhoneOptions(contact: Self.choice(contact), phones: contact.phoneNumbers.map { field in
                ContactPhoneOption(
                    id: field.identifier,
                    label: field.label.map { CNLabeledValue<CNPhoneNumber>.localizedString(forLabel: $0) } ?? "Phone",
                    number: field.value.stringValue
                )
            })
        }.value
    }
}

struct ContactPhoneSubmission: Encodable, Sendable {
    let operationId = UUID().uuidString.lowercased()
    let phone: String
    let destinationId: String
    let expectedContactRevision: String
}

struct ContactPhoneImportResult: Decodable, Sendable {
    enum Outcome: String, Decodable {
        case saved, unconfirmed
        case alreadySaved = "already_saved"
        case destinationChanged = "destination_changed"
        case phoneConflict = "phone_conflict"
        case notFound = "not_found"
        case reviewRequired = "review_required"
    }

    let outcome: Outcome
    let operationId: String?
    let contactId: String?
    let phone: String?

    func verifies(_ submission: ContactPhoneSubmission) -> Bool {
        (outcome == .saved || outcome == .alreadySaved)
            && operationId == submission.operationId
            && contactId == submission.destinationId
            && phone == submission.phone
    }
}

struct ContactPhoneImportView: View {
    let destination: PersonProfileContact
    let connection: Int
    var source: any PhoneContactsSource = DevicePhoneContactsSource()

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var access: CNAuthorizationStatus = .notDetermined
    @State private var choices: [PhoneContactChoice] = []
    @State private var contact: ContactPhoneOptions?
    @State private var selected: ContactPhoneOption?
    @State private var search = ""
    @State private var showingAccessPicker = false
    @State private var working = false
    @State private var finished = false
    @State private var pending: ContactPhoneSubmission?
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
        .navigationTitle("Import phone number")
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
                Text("Choose a contact, then select one phone number to review.")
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
                    if let selected, let phone = selected.canonicalNumber {
                        LabeledContent(selected.label, value: phone)
                        Button("Choose another number") { self.selected = nil }
                    } else {
                        ForEach(contact.phones) { phone in
                            Button { selected = phone } label: {
                                LabeledContent(phone.label, value: phone.number)
                            }
                            .disabled(phone.canonicalNumber == nil)
                        }
                        if !contact.phones.contains(where: { $0.canonicalNumber != nil }) {
                            Text("Choose a number with a + country code.")
                        }
                    }
                    Button("Choose another contact") { self.contact = nil; selected = nil }
                }
                if let selected, selected.canonicalNumber != nil {
                    Section {
                        Button("Save phone number to \(destination.name)") {
                            Task { await confirm(contact.contact, selected) }
                        }
                    } footer: {
                        Text("Saving makes this a recognized recipient number for Assistant. Other approval rules still apply.")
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

    private func choose(_ choice: PhoneContactChoice) async {
        working = true
        defer { working = false }
        message = nil
        guard source.hasAccess, let current = try? await source.phones(for: choice.id),
              source.hasAccess, current.contact == choice else {
            message = "This contact is no longer available."
            access = source.access
            return
        }
        contact = current
    }

    private func confirm(_ contact: PhoneContactChoice, _ selected: ContactPhoneOption) async {
        guard let phone = selected.canonicalNumber, let revision = destination.identityRevision else { return }
        working = true
        guard await source.stillAllows(contact, phone: selected) else {
            self.contact = nil
            self.selected = nil
            working = false
            await refresh()
            message = "This contact or number changed. Choose it again to review."
            return
        }
        await submit(.init(phone: phone, destinationId: destination.id, expectedContactRevision: revision), checking: false)
    }

    private func submit(_ submission: ContactPhoneSubmission, checking: Bool) async {
        working = true
        defer { working = false }
        do {
            let result = try await model.importContactPhone(connection: connection, submission: submission, checking: checking)
            switch result.outcome {
            case .saved, .alreadySaved:
                guard result.verifies(submission) else { throw APIError.invalidResponse }
                message = result.outcome == .saved ? "\(submission.phone) was saved." : "\(submission.phone) was already saved."
            case .destinationChanged, .notFound:
                message = "This People record changed. Open it again to review the destination."
            case .phoneConflict:
                message = "This number is already saved to another person. Review People before importing it."
            case .reviewRequired:
                message = "This number needs review before it can be imported."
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
