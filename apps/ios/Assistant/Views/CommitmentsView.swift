import SwiftUI

/// Open follow-ups, with one primary action and shared overflow controls.
struct CommitmentsScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    private var rows: [Commitment] { model.cachedCommitments ?? [] }
    @State private var loadFailed = false
    @State private var pendingIDs: Set<String> = []
    @State private var correcting: Commitment?
    @State private var linkingPerson: Commitment?
    @State private var showingGuide = false
    @State private var dismissingLoop: Commitment?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: AssistantTheme.cardStackSpacing) {
                Text("Follow-ups, questions, and promises still waiting to be closed.")
                    .font(.subheadline)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 8)
                if model.cachedCommitments == nil {
                    if loadFailed {
                        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
                            Text("Open loops couldn’t be loaded.").font(.subheadline)
                            Button("Try again") { Task { await load() } }
                                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                        }
                        .assistantPanel(in: colorScheme)
                    } else {
                        AssistantLoadingState(title: "Loading open loops")
                    }
                } else if rows.isEmpty {
                    AssistantEmptyState(
                        "Nothing is waiting for your attention",
                        systemImage: "checkmark.circle",
                        description: "Decisions, questions and follow-ups appear here when the assistant is still holding one open.")
                } else {
                    AssistantGroupedSection(title: "Waiting for a next step", padded: false) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { AssistantDivider() }
                            loopCard(row)
                        }
                    }
                }
                let history = model.cachedClosedCommitments
                if !history.isEmpty {
                    Text("Recently closed")
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(history) { row in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(row.title).font(.headline)
                            if row.rescheduled == true {
                                if let date = appointmentTime(row) {
                                    Text("Rescheduled · Originally \(date)")
                                } else {
                                    Text("Rescheduled")
                                }
                            } else {
                                Text(row.status == "dismissed" ? "Dismissed" : "Resolved")
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .assistantCard(in: colorScheme)
                    }
                }
            }
            .padding(AssistantTheme.compactGutter)
            .padding(.bottom, 28)
        }
        .navigationTitle("Open loops")
        .assistantSubmenuChrome()
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("About open loops", systemImage: "questionmark.circle") { showingGuide = true }
                    .buttonStyle(AssistantToolbarButtonStyle())
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .sheet(isPresented: $showingGuide) {
            NavigationStack {
                ScrollView {
                    loopGuide.padding(AssistantTheme.compactGutter)
                }
                .navigationTitle("About open loops")
                .assistantEditorChrome()
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button { showingGuide = false } label: { Image(systemName: "checkmark") }.buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Done")
                    }.sharedBackgroundVisibility(.hidden)
                }
            }
        }
        .confirmationDialog(
            "Dismiss this loop?",
            isPresented: Binding(
                get: { dismissingLoop != nil },
                set: { if !$0 { dismissingLoop = nil } }
            ),
            titleVisibility: .visible,
            presenting: dismissingLoop
        ) { row in
            Button("Not relevant", role: .destructive) { act(row, action: "dismiss") }
        } message: { row in
            Text("This removes “\(row.title)” from your open loops.")
        }
        .refreshable { await load() }
        .task { await load() }
        .sheet(item: $linkingPerson) { row in
            NavigationStack {
                CommitmentPersonPicker(commitment: row, connectionVersion: model.activityConnectionVersion)
            }
        }
        .sheet(item: $correcting) { row in
            NavigationStack { CommitmentEditor(commitment: row, onSaved: {}) }
        }
    }

    /// Detailed guidance stays available without preceding every follow-up.
    private var loopGuide: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Loops are the threads the assistant is still holding from your conversations — something you decided, asked, promised, or are waiting on. They stay here until you close them: **Done** resolves a loop, **Later** hides it for a day, **Correct** fixes what the assistant misheard, and **Not relevant** drops it for good. A loop you never touch retires itself eventually, and how long that takes depends on the kind.")
                .font(.subheadline)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            DisclosureGroup("What the labels mean") {
                VStack(alignment: .leading, spacing: 10) {
                    legendRow(
                        title: "Decision",
                        description: "a choice you settled that is worth remembering.",
                        retires: "90 days")
                    legendRow(
                        title: "Question",
                        description: "something left unanswered.",
                        retires: "30 days")
                    legendRow(
                        title: "Promise",
                        description: "a concrete follow-up you said you would do.",
                        retires: "45 days")
                    legendRow(
                        title: "Waiting on",
                        description: "a reply, approval, or document you need from someone else.",
                        retires: "30 days")
                    Text("A loop that named a due date retires two weeks after it, whatever kind it is.")
                        .font(.caption)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.subheadline.weight(.semibold))
        }
        .assistantPanel(in: colorScheme)
    }

    /// The retirement window is part of what the label means — a kind the
    /// assistant forgets in a month is a different promise to the owner than
    /// one it holds for a quarter, and this is the only screen that says so.
    private func legendRow(title: String, description: String, retires: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline.weight(.semibold))
            Text(description)
                .font(.caption)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            Text("Retires after \(retires) untouched")
                .font(.caption2)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
        }
    }

    private func loopCard(_ row: Commitment) -> some View {
        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
            AssistantFlowLayout(spacing: AssistantTheme.actionSpacing) {
                Text(kindLabel(row.kind))
                    .font(.caption.weight(.semibold))
                if let due = dueLabel(row) {
                    Label(due, systemImage: "calendar")
                        .font(.caption)
                }
            }
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))

            Text(row.title)
                .assistantTextStyle(.title)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            if !row.nextAction.isEmpty {
                Text("Next: \(row.nextAction)")
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            Divider()
            HStack(spacing: AssistantTheme.actionSpacing) {
                Button("Done", systemImage: "checkmark") { act(row, action: "resolve") }
                    .buttonStyle(AssistantActionButtonStyle(kind: .primary, compact: true))
                Spacer(minLength: 0)
                Menu {
                    Button("Later (1 day)", systemImage: "clock") { act(row, action: "snooze") }
                    Button("Correct", systemImage: "pencil") { correcting = row }
                    Button(row.personContactId == nil ? "Link person" : "Change person", systemImage: "person.crop.circle") {
                        linkingPerson = row
                    }
                    Divider()
                    Button("Not relevant", systemImage: "xmark", role: .destructive) {
                        dismissingLoop = row
                    }
                } label: {
                    AssistantActionMenuLabel(isUpdating: pendingIDs.contains(row.id))
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Actions for \(row.title)")
            }
            .disabled(pendingIDs.contains(row.id))
        }
        .padding(24)
    }

    /// `sentenceCaseIdentifier` title-cases every word of a machine
    /// identifier, which turns `waiting_on` into "Waiting On". Every other
    /// kind here is already one capitalized word, so only this one needs its
    /// own mapping rather than a change to the shared helper.
    private func kindLabel(_ kind: String) -> String {
        kind == "waiting_on" ? "Waiting on" : kind.sentenceCaseIdentifier
    }

    private func appointmentTime(_ row: Commitment) -> String? {
        row.dueAt?.assistantDate?.formatted(
            .dateTime.month(.abbreviated).day().hour().minute().timeZone(.specificName(.short))
        )
    }

    private func dueLabel(_ row: Commitment) -> String? {
        if row.appointment == true { return appointmentTime(row) }
        guard let date = row.dueAt?.assistantDate else { return nil }
        return "Due \(AssistantFormatters.mediumDate.string(from: date))"
    }

    private func act(_ row: Commitment, action: String) {
        Task { await perform(row, action: action) }
    }

    private func perform(_ row: Commitment, action: String) async {
        guard pendingIDs.insert(row.id).inserted else { return }
        defer { pendingIDs.remove(row.id) }
        _ = await model.updateCommitment(CommitmentMutation(action: action, id: row.id))
    }

    private func load() async {
        loadFailed = false
        loadFailed = await model.commitments() == nil
    }
}

private struct CommitmentPersonPicker: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let commitment: Commitment
    let connectionVersion: Int
    @State private var loading = true
    @State private var saving = false
    @State private var saveUnconfirmed = false

    private var people: [PersonSummary] {
        model.people.filter { $0.trust != "owner" && UUID(uuidString: $0.id) != nil }
    }

    var body: some View {
        List {
            if model.activityConnectionVersion != connectionVersion {
                Text("Open this commitment again to change its person.")
            } else {
                Section {
                    Text(commitment.title).font(.headline)
                    if saveUnconfirmed {
                        Text("The link change couldn’t be confirmed. Reopen this commitment to check its current link.")
                            .foregroundStyle(.secondary)
                    }
                }
                Section("People") {
                    if loading {
                        ProgressView("Loading people")
                    } else if !model.peopleLoaded {
                        Text("People are unavailable.")
                        Button("Try again") { Task { await load() } }
                    } else if people.isEmpty {
                        Text("There are no saved people to link.")
                    }
                    ForEach(loading ? [] : people) { person in
                        Button {
                            Task { await save(person.id) }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(person.name)
                                    let details = [person.relationship, person.location ?? ""]
                                        .filter { !$0.isEmpty }.joined(separator: " · ")
                                    if !details.isEmpty {
                                        Text(details).font(.subheadline).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if person.id == commitment.personContactId {
                                    Image(systemName: "checkmark").accessibilityLabel("Currently linked")
                                }
                            }
                            .frame(minHeight: 44)
                        }
                    }
                    if !loading, model.peoplePagination?.hasMore == true {
                        Button("Load more people") { Task { await model.loadMorePeople() } }
                            .disabled(model.peoplePageLoading)
                    }
                    if !loading, let error = model.peoplePageError {
                        Text(error).font(.subheadline)
                    }
                }
                if commitment.personContactId != nil {
                    Button("Unlink person", role: .destructive) { Task { await save(nil) } }
                }
            }
        }
        .disabled(saving)
        .navigationTitle("Link a person")
        .assistantEditorChrome()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        }
        .task { await load() }
    }

    private func load() async {
        loading = true
        await model.loadPeople()
        loading = false
    }

    private func save(_ personId: String?) async {
        guard !saving, model.activityConnectionVersion == connectionVersion else { return }
        saving = true
        defer { saving = false }
        if personId == commitment.personContactId {
            dismiss()
            return
        }
        if await model.setCommitmentPerson(commitment, personId: personId) {
            dismiss()
        } else {
            saveUnconfirmed = true
        }
    }
}

/// Correcting a loop rather than closing it: the assistant heard it slightly
/// wrong and the owner is fixing the record. A title is required, matching the
/// web form and the route, since an empty one would blank the loop's only
/// identifying text.
struct CommitmentEditor: View {
    let commitment: Commitment
    let onSaved: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var details: String
    @State private var nextAction: String
    @State private var isSaving = false

    init(commitment: Commitment, onSaved: @escaping () -> Void) {
        self.commitment = commitment
        self.onSaved = onSaved
        _title = State(initialValue: commitment.title)
        _details = State(initialValue: commitment.details)
        _nextAction = State(initialValue: commitment.nextAction)
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: "Correct this loop") {
              VStack(alignment: .leading, spacing: 24) {
                AssistantField("Title") {
                    AssistantTextField("Title", text: $title, axis: .vertical)
                }
                AssistantField("Details") {
                    AssistantTextField("Details", text: $details, axis: .vertical)
                }
                AssistantField("Next action") {
                    AssistantTextField("Next action", text: $nextAction, axis: .vertical)
                }
              }
            }
            .disabled(isSaving)
        }
        .interactiveDismissDisabled(isSaving)
        .navigationTitle("Correct this loop")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel("Cancel")
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: { Image(systemName: "checkmark") }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel(isSaving ? "Saving" : "Save")
                    .disabled(
                        isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func save() {
        isSaving = true
        Task {
            let saved = await model.updateCommitment(
                CommitmentMutation(
                    action: "correct",
                    id: commitment.id,
                    title: title,
                    details: details,
                    nextAction: nextAction
                )
            )
            isSaving = false
            if saved {
                onSaved()
                dismiss()
            }
        }
    }
}

#if DEBUG
extension CommitmentsScreen {
    @MainActor static func visualReviewGuide() -> AnyView {
        var view = CommitmentsScreen()
        view._showingGuide = State(initialValue: true)
        return AnyView(view)
    }
}
#endif
