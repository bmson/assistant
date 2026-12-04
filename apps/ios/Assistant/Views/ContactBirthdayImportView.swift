import Contacts
import ContactsUI
import SwiftUI
import UIKit

struct ContactBirthdayDate: Equatable, Sendable {
    let month: Int
    let day: Int
    let year: Int?

    init?(components: DateComponents) {
        guard components.calendar?.identifier ?? .gregorian == .gregorian,
              let month = components.month, let day = components.day,
              (1...12).contains(month), (1...31).contains(day) else { return nil }
        let year = components.year.flatMap { $0 == NSDateComponentUndefined ? nil : $0 }
        let calendar = Calendar(identifier: .gregorian)
        guard let date = calendar.date(from: DateComponents(year: year ?? 2000, month: month, day: day)),
              calendar.component(.month, from: date) == month,
              calendar.component(.day, from: date) == day else { return nil }
        self.month = month
        self.day = day
        self.year = year
    }

    var monthAndDay: String {
        "\(AssistantFormatters.monthSymbols[month - 1]) \(day)"
    }
}

struct ContactBirthdayChoice: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
}

struct SelectedContactBirthday: Equatable, Sendable {
    let contact: ContactBirthdayChoice
    let date: ContactBirthdayDate?
}

@MainActor
protocol BirthdayContactsSource {
    var access: CNAuthorizationStatus { get }
    func requestAccess() async throws
    func choices() async throws -> [ContactBirthdayChoice]
    func birthday(for id: String) async throws -> SelectedContactBirthday
}

extension BirthdayContactsSource {
    var hasAccess: Bool { access == .limited || access == .authorized }

    /// Re-read just the selected contact immediately before submission.
    func stillAllows(_ selected: SelectedContactBirthday) async -> Bool {
        guard hasAccess, let current = try? await birthday(for: selected.contact.id) else { return false }
        return hasAccess && current == selected
    }
}

private struct PhoneBirthdayContactsSource: BirthdayContactsSource {
    var access: CNAuthorizationStatus { CNContactStore.authorizationStatus(for: .contacts) }

    func requestAccess() async throws {
        _ = try await CNContactStore().requestAccess(for: .contacts)
    }

    func choices() async throws -> [ContactBirthdayChoice] {
        try await Task.detached {
            let request = CNContactFetchRequest(keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName)
            ])
            request.sortOrder = .userDefault
            var choices: [ContactBirthdayChoice] = []
            try CNContactStore().enumerateContacts(with: request) { contact, _ in
                choices.append(Self.choice(contact))
            }
            return choices
        }.value
    }

    func birthday(for id: String) async throws -> SelectedContactBirthday {
        try await Task.detached {
            let contact = try CNContactStore().unifiedContact(withIdentifier: id, keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
                CNContactBirthdayKey as CNKeyDescriptor
            ])
            return SelectedContactBirthday(
                contact: Self.choice(contact),
                date: contact.birthday.flatMap(ContactBirthdayDate.init(components:))
            )
        }.value
    }

    nonisolated private static func choice(_ contact: CNContact) -> ContactBirthdayChoice {
        .init(id: contact.identifier, name: CNContactFormatter.string(from: contact, style: .fullName) ?? "Unnamed contact")
    }
}

struct ContactBirthdaySubmission: Encodable, Sendable {
    let operationId: String
    let month: Int
    let day: Int
    let year: Int?

    init(date: ContactBirthdayDate, includeYear: Bool) {
        operationId = UUID().uuidString.lowercased()
        month = date.month
        day = date.day
        year = includeYear ? date.year : nil
    }

    private enum CodingKeys: String, CodingKey { case operationId, month, day, year }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(operationId, forKey: .operationId)
        try fields.encode(month, forKey: .month)
        try fields.encode(day, forKey: .day)
        try fields.encode(year, forKey: .year)
    }
}

struct ContactBirthdayImportResult: Decodable, Sendable {
    enum Outcome: String, Decodable, Sendable {
        case saved
        case alreadySaved = "already_saved"
        case reviewRequired = "review_required"
        case notFound = "not_found"
        case unconfirmed
    }

    struct Birthday: Decodable, Sendable {
        let id: String
        let contactId: String
        let month: Int
        let day: Int
        let year: Int?
    }

    let outcome: Outcome
    let birthday: Birthday?

    func verifies(_ submission: ContactBirthdaySubmission, personId: String) -> Bool {
        guard let birthday, birthday.contactId == personId,
              birthday.month == submission.month, birthday.day == submission.day else { return false }
        switch outcome {
        case .saved:
            return birthday.id == submission.operationId && birthday.year == submission.year
        case .alreadySaved:
            return submission.year == nil || birthday.year == submission.year
        default:
            return false
        }
    }
}

struct ContactBirthdayImportView: View {
    let destination: PersonProfileContact
    let connection: Int
    var source: any BirthdayContactsSource = PhoneBirthdayContactsSource()

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var access: CNAuthorizationStatus = .notDetermined
    @State private var choices: [ContactBirthdayChoice] = []
    @State private var selected: SelectedContactBirthday?
    @State private var includeYear = false
    @State private var showingAccessPicker = false
    @State private var isWorking = false
    @State private var unresolved: ContactBirthdaySubmission?
    @State private var finished = false
    @State private var message: String?
    @State private var search = ""

    var body: some View {
        AssistantForm {
            Section("Save to People") {
                Text(destination.name)
                if !destination.relationship.isEmpty { Text(destination.relationship).foregroundStyle(.secondary) }
                if !destination.aliases.isEmpty { Text(destination.aliases.joined(separator: ", ")).foregroundStyle(.secondary) }
            }
            if let message { Section { Text(message) } }
            if let unresolved {
                Section {
                    Button("Check save result") { Task { await submit(unresolved, checking: true) } }
                }
            } else if !finished {
                importSections
            }
        }
        .disabled(isWorking)
        .navigationTitle("Import birthday")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(finished ? "Done" : "Close") { dismiss() }.disabled(isWorking)
            }
        }
        .interactiveDismissDisabled(isWorking)
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
        .contactAccessPicker(isPresented: $showingAccessPicker) { _ in
            Task { await refresh() }
        }
    }

    @ViewBuilder
    private var importSections: some View {
        switch access {
        case .notDetermined:
            Section {
                Button("Allow Contacts access") { Task {
                    do { try await source.requestAccess() }
                    catch { message = "Contacts access could not be opened." }
                    await refresh()
                } }
            } footer: {
                Text("Choose a contact and review its birthday before saving it to People.")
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
            if let selected {
                Section("Selected contact") {
                    Text(selected.contact.name)
                    if let date = selected.date {
                        LabeledContent("Birthday", value: date.monthAndDay)
                        if let year = date.year {
                            Toggle("Include birth year (\(String(year)))", isOn: $includeYear)
                        } else {
                            LabeledContent("Year", value: "Unknown")
                        }
                        Button("Save birthday to \(destination.name)") {
                            Task { await confirm(selected, date: date) }
                        }
                    } else {
                        Text("This contact has no supported birthday.")
                    }
                    Button("Choose another contact") {
                        self.selected = nil
                        message = nil
                    }
                }
            } else {
                Section("Choose a contact") {
                    TextField("Search contacts", text: $search)
                    ForEach(choices.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }) { contact in
                        Button(contact.name) { Task { await select(contact) } }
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
        guard !finished, unresolved == nil else { return }
        access = source.access
        guard source.hasAccess else {
            choices = []
            selected = nil
            return
        }
        if let selected, !(await source.stillAllows(selected)) {
            self.selected = nil
            message = "The selected contact changed or is no longer available. Choose a contact again."
        }
        do { choices = try await source.choices() }
        catch {
            choices = []
            message = "Contacts could not be loaded."
        }
        access = source.access
    }

    private func select(_ contact: ContactBirthdayChoice) async {
        isWorking = true
        defer { isWorking = false }
        message = nil
        do {
            guard source.hasAccess else { await refresh(); return }
            let choice = try await source.birthday(for: contact.id)
            guard source.hasAccess, choice.contact == contact else { await refresh(); return }
            selected = choice
            includeYear = false
        } catch {
            await refresh()
            message = "This contact is no longer available."
        }
    }

    private func confirm(_ choice: SelectedContactBirthday, date: ContactBirthdayDate) async {
        isWorking = true
        guard await source.stillAllows(choice) else {
            selected = nil
            await refresh()
            message = "The selected contact changed or is no longer available. Choose a contact again."
            isWorking = false
            return
        }
        let submission = ContactBirthdaySubmission(date: date, includeYear: includeYear)
        await submit(submission, checking: false)
    }

    private func submit(_ submission: ContactBirthdaySubmission, checking: Bool) async {
        isWorking = true
        defer { isWorking = false }
        message = nil
        do {
            let result = try await model.importContactBirthday(
                personId: destination.id, connection: connection, submission: submission, checking: checking
            )
            switch result.outcome {
            case .saved, .alreadySaved:
                guard result.verifies(submission, personId: destination.id) else { throw APIError.invalidResponse }
                finished = true
                unresolved = nil
                selected = nil
                message = result.outcome == .saved ? "Birthday saved." : "Birthday already saved."
            case .reviewRequired:
                finished = true
                message = "Review this person’s existing birthdays in Important dates before changing a date."
            case .notFound:
                finished = true
                message = "This person is no longer available. Return to People and choose the destination again."
            case .unconfirmed:
                unresolved = submission
                message = "The save could not be confirmed. Check the existing birthday before starting another import."
            }
        } catch APIError.server(status: 400, message: _) where !checking {
            message = "This birthday could not be saved. Check the date or leave out the birth year."
        } catch {
            unresolved = submission
            message = "The save could not be confirmed. Check its result before importing again."
        }
    }
}
