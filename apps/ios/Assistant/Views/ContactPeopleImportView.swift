import Contacts
import ContactsUI
import SwiftUI
import UIKit

enum ContactPeopleImportKind: String, Sendable {
    case anniversary, relationship

    var title: String { self == .anniversary ? "Import anniversary" : "Import relationship" }
}

struct ContactPeopleImportOption: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let date: ContactBirthdayDate?
    let predicate: String?

    static func role(for label: String?) -> String? {
        guard let label else { return nil }
        return [
            CNLabelContactRelationMother: "mother_of",
            CNLabelContactRelationFather: "father_of",
            CNLabelContactRelationParent: "parent_of",
            CNLabelContactRelationChild: "child_of",
            CNLabelContactRelationSon: "son_of",
            CNLabelContactRelationDaughter: "daughter_of",
            CNLabelContactRelationBrother: "brother_of",
            CNLabelContactRelationSister: "sister_of",
            CNLabelContactRelationSibling: "sibling_of",
            CNLabelContactRelationSpouse: "spouse_of",
            CNLabelContactRelationPartner: "partner_of",
            CNLabelContactRelationGrandparent: "grandparent_of",
            CNLabelContactRelationGrandmother: "grandmother_of",
            CNLabelContactRelationGrandfather: "grandfather_of",
            CNLabelContactRelationGrandchild: "grandchild_of",
            CNLabelContactRelationGranddaughter: "granddaughter_of",
            CNLabelContactRelationGrandson: "grandson_of",
            CNLabelContactRelationAunt: "aunt_of",
            CNLabelContactRelationUncle: "uncle_of",
            CNLabelContactRelationNiece: "niece_of",
            CNLabelContactRelationNephew: "nephew_of",
            CNLabelContactRelationCousin: "cousin_of",
            CNLabelContactRelationWife: "spouse_of",
            CNLabelContactRelationHusband: "spouse_of",
        ][label]
    }
}

struct ContactAnniversarySubmission: Encodable, Sendable {
    let operationId = UUID().uuidString.lowercased()
    let destinationId: String
    let expectedContactRevision: String
    let month: Int
    let day: Int
    let year: Int?

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(operationId, forKey: .operationId)
        try fields.encode(destinationId, forKey: .destinationId)
        try fields.encode(expectedContactRevision, forKey: .expectedContactRevision)
        try fields.encode(month, forKey: .month)
        try fields.encode(day, forKey: .day)
        try fields.encode(year, forKey: .year)
    }
    private enum CodingKeys: String, CodingKey {
        case operationId, destinationId, expectedContactRevision, month, day, year
    }
}

struct ContactRelationshipSubmission: Encodable, Sendable {
    let destinationId: String
    let peerId: String
    let personRevision: String
    let peerRevision: String
    let predicate: String
}

struct ContactPeopleImportResult: Decodable, Sendable {
    struct Anniversary: Decodable, Sendable {
        let id: String
        let contactId: String
        let month: Int
        let day: Int
        let year: Int?
    }
    let outcome: String
    let anniversary: Anniversary?
    let relationId: String?
    let destinationId: String?
    let peerId: String?
    let predicate: String?

    func verifies(_ draft: ContactAnniversarySubmission) -> Bool {
        guard let anniversary, anniversary.contactId == draft.destinationId,
              anniversary.month == draft.month, anniversary.day == draft.day else { return false }
        if outcome == "saved" { return anniversary.id == draft.operationId && anniversary.year == draft.year }
        return outcome == "already_saved" && (draft.year == nil || anniversary.year == draft.year)
    }

    func verifies(_ draft: ContactRelationshipSubmission) -> Bool {
        (outcome == "saved" || outcome == "unchanged") && relationId != nil &&
            destinationId == draft.destinationId && peerId == draft.peerId && predicate == draft.predicate
    }
}

struct ContactPeopleDestination: Identifiable {
    let contact: PersonProfileContact
    let connection: Int
    var id: String { contact.id }
}

struct ContactPeopleImportView: View {
    let kind: ContactPeopleImportKind
    let destination: PersonProfileContact
    let connection: Int

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var choices: [ImportContactChoice] = []
    @State private var access = CNAuthorizationStatus.notDetermined
    @State private var picker = false
    @State private var source: ImportContactChoice?
    @State private var options: [ContactPeopleImportOption] = []
    @State private var selection: ContactPeopleImportOption?
    @State private var peer: PersonProfileContact?
    @State private var search = ""
    @State private var peerSearch = ""
    @State private var includeYear = false
    @State private var working = false
    @State private var finished = false
    @State private var message: String?
    @State private var uncertainDate: ContactAnniversarySubmission?

    private let contacts = DeviceContactsImportSource()

    var body: some View {
        AssistantForm {
            Section("Save to People") { identity(destination) }
            if let message { Section { Text(message) } }
            if let uncertainDate {
                Section { Button("Check save result") { Task { await saveDate(uncertainDate, checking: true) } } }
            } else if !finished {
                selectionSections
            }
        }
        .disabled(working)
        .interactiveDismissDisabled(working)
        .navigationTitle(kind.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(finished ? "Done" : "Close") { dismiss() }
            }
        }
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
        .contactAccessPicker(isPresented: $picker) { _ in Task { await refresh() } }
    }

    @ViewBuilder
    private var selectionSections: some View {
        if access == .notDetermined {
            Section {
                Button("Allow Contacts access") { Task {
                    do { try await contacts.requestAccess() }
                    catch { message = "Contacts access could not be opened." }
                    await refresh()
                } }
            }
        } else if access != .authorized && access != .limited {
            Section {
                Text("Contacts access is unavailable.")
                if access == .denied {
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                }
            }
        } else if let source {
            Section("iPhone contact") {
                Text(source.name)
                if let selection {
                    Text(selection.label)
                    if let year = selection.date?.year {
                        Toggle("Include year (\(String(year)))", isOn: $includeYear)
                    }
                    Button("Choose another field") { selectionReset() }
                } else {
                    ForEach(options) { option in
                        Button { selection = option } label: {
                            LabeledContent(option.label, value: option.date?.year.map(String.init) ?? "")
                        }
                    }
                    if options.isEmpty {
                        Text("This contact has no supported \(kind.rawValue) fields.")
                    }
                }
                Button("Choose another contact") { self.source = nil; selectionReset() }
            }
            if let selection {
                if kind == .relationship { peerSection(selection) }
                if kind == .anniversary || peer != nil {
                    Section {
                        Button("Save \(kind.rawValue) to \(destination.name)") {
                            Task { await confirm(source: source, selection: selection) }
                        }
                    }
                }
            }
        } else {
            Section("Choose a contact") {
                TextField("Search contacts", text: $search)
                ForEach(choices.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }) { choice in
                    Button(choice.name) { Task { await select(choice) } }
                }
                if access == .limited { Button("Manage allowed contacts") { picker = true } }
            }
        }
    }

    @ViewBuilder private func peerSection(_ selection: ContactPeopleImportOption) -> some View {
        Section("Related person in People") {
            if let peer {
                identity(peer)
                if let role = selection.predicate {
                    Text("\(peer.name) is the \(role.replacingOccurrences(of: "_of", with: "")) of \(destination.name).")
                }
                Button("Choose another person") { self.peer = nil }
            } else {
                TextField("Search People", text: $peerSearch)
                ForEach(model.people.filter {
                    $0.id != destination.id && UUID(uuidString: $0.id) != nil &&
                    (peerSearch.isEmpty || $0.name.localizedCaseInsensitiveContains(peerSearch))
                }) { person in
                    Button {
                        Task { await selectPeer(person.id) }
                    } label: {
                        VStack(alignment: .leading) {
                            Text(person.name)
                            Text([person.relationship, String(person.id.suffix(8))].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption)
                        }
                    }
                }
                if model.peoplePagination?.hasMore == true {
                    Button("Load more People") { Task { await model.loadMorePeople() } }
                }
            }
        }
    }

    private func identity(_ person: PersonProfileContact) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(person.name)
            if !person.relationship.isEmpty { Text(person.relationship).foregroundStyle(.secondary) }
            Text("People ID \(String(person.id.suffix(8)))").font(.caption)
        }
    }

    private func selectionReset() {
        selection = nil
        peer = nil
        includeYear = false
    }

    private func refresh() async {
        guard !working, !finished, uncertainDate == nil else { return }
        working = true
        defer { working = false }
        access = contacts.access
        choices = contacts.hasAccess ? (try? await contacts.choices()) ?? [] : []
        access = contacts.access
        if !contacts.hasAccess { choices = [] }
        if let source, !choices.contains(source) { self.source = nil; selectionReset() }
    }

    private func select(_ choice: ImportContactChoice) async {
        working = true
        defer { working = false }
        guard contacts.hasAccess,
              let fields = try? await read(choice),
              contacts.hasAccess else {
            message = "This contact is no longer available."
            return
        }
        source = choice
        options = fields
        selectionReset()
        message = nil
        if kind == .relationship { await model.loadPeople() }
    }

    private func selectPeer(_ id: String) async {
        working = true
        defer { working = false }
        do { peer = try await model.contactImportPerson(id: id, connection: connection) }
        catch { message = "Reopen People to review this person." }
    }

    private func read(_ choice: ImportContactChoice) async throws -> [ContactPeopleImportOption] {
        let kind = kind
        return try await Task.detached {
            let key = kind == .anniversary ? CNContactDatesKey : CNContactRelationsKey
            let contact = try CNContactStore().unifiedContact(withIdentifier: choice.id, keysToFetch: [
                CNContactFormatter.descriptorForRequiredKeys(for: .fullName), key as CNKeyDescriptor
            ])
            guard (CNContactFormatter.string(from: contact, style: .fullName) ?? "Unnamed contact") == choice.name else {
                throw CancellationError()
            }
            switch kind {
            case .anniversary:
                return contact.dates.compactMap { item in
                    guard item.label == CNLabelDateAnniversary,
                          let date = ContactBirthdayDate(components: item.value as DateComponents)
                    else { return nil }
                    return .init(id: item.identifier, label: date.monthAndDay, date: date, predicate: nil)
                }
            case .relationship:
                return contact.contactRelations.compactMap { item in
                    guard let predicate = ContactPeopleImportOption.role(for: item.label),
                          let label = item.label,
                          !item.value.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    else { return nil }
                    let role = CNLabeledValue<CNContactRelation>.localizedString(forLabel: label)
                    return .init(id: item.identifier, label: "\(role) · \(item.value.name)", date: nil, predicate: predicate)
                }
            }
        }.value
    }

    private func confirm(source: ImportContactChoice, selection: ContactPeopleImportOption) async {
        guard let revision = destination.identityRevision else { return }
        working = true
        defer { working = false }
        guard contacts.hasAccess, let current = try? await read(source),
              contacts.hasAccess, current.contains(selection) else {
            self.source = nil
            selectionReset()
            message = "This contact or field changed. Choose it again to review."
            return
        }
        if let date = selection.date {
            await saveDate(.init(destinationId: destination.id, expectedContactRevision: revision,
                                 month: date.month, day: date.day, year: includeYear ? date.year : nil), checking: false)
        } else if let peer, let peerRevision = peer.identityRevision, let predicate = selection.predicate {
            let draft = ContactRelationshipSubmission(destinationId: destination.id, peerId: peer.id,
                personRevision: revision, peerRevision: peerRevision, predicate: predicate)
            do {
                let result = try await model.importContactRelationship(draft, connection: connection)
                if result.verifies(draft) {
                    message = result.outcome == "saved" ? "Relationship saved." : "Relationship already saved."
                } else if result.outcome == "review_required" {
                    message = "Review both People records and their saved relationships."
                } else {
                    message = "The save could not be confirmed. Check the relationship in People."
                }
            } catch {
                message = "The save could not be confirmed. Check the relationship in People."
            }
            finished = true
        }
    }

    private func saveDate(_ draft: ContactAnniversarySubmission, checking: Bool) async {
        working = true
        defer { working = false }
        do {
            let result = try await model.importContactAnniversary(draft, connection: connection, checking: checking)
            if result.verifies(draft) {
                message = result.outcome == "saved" ? "Anniversary saved." : "Anniversary already saved."
            } else if result.outcome == "not_found" || result.outcome == "review_required" {
                message = "Review this person and their saved anniversaries in People."
            } else {
                throw APIError.invalidResponse
            }
            uncertainDate = nil
            finished = true
        } catch {
            uncertainDate = draft
            message = "The save could not be confirmed. Check its result before importing again."
        }
    }
}
