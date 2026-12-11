import SwiftUI
import UniformTypeIdentifiers
#if DEBUG
import OSLog

enum QAInputForm: String {
    case memoryEditor
    case issueReport
    case goalEditor
}

enum QAInputEvent: String {
    case formAppeared
    case mainActorPulse
    case probeCompleted
    case topicSelectionChanged
    case relatedActivitySelectionChanged
    case memorySaveEntered
    case memoryCancelEntered
    case issueCancelEntered
    case goalCancelEntered
    case enqueueAccepted
    case enqueueNotAccepted
    case dismissRequested
    case dismissReturned
    case viewOnDisappear
}

struct QAInputRecord {
    let form: QAInputForm
    let event: QAInputEvent
    let attemptID: UUID?
    let formID: UUID?
    let elapsedMilliseconds: Int?

    init(
        form: QAInputForm,
        event: QAInputEvent,
        attemptID: UUID?,
        formID: UUID? = nil,
        elapsedMilliseconds: Int? = nil
    ) {
        self.form = form
        self.event = event
        self.attemptID = attemptID
        self.formID = formID
        self.elapsedMilliseconds = elapsedMilliseconds
    }
}

enum QAInputDiagnostics {
    private static let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Assistant", category: "QAInputDiagnostics")

    static func emit(_ record: QAInputRecord) {
        let elapsedMilliseconds = record.elapsedMilliseconds.map(String.init) ?? "none"
        logger.info("form=\(record.form.rawValue, privacy: .public) event=\(record.event.rawValue, privacy: .public) formID=\(record.formID?.uuidString ?? "nil", privacy: .public) attemptID=\(record.attemptID?.uuidString ?? "nil", privacy: .public) elapsedMs=\(elapsedMilliseconds, privacy: .public)")
    }
}

private struct QAInputResponsivenessProbe: ViewModifier {
    let form: QAInputForm
    let formID: UUID

    func body(content: Content) -> some View {
        content.task { await monitorMainActor() }
    }

    @MainActor
    private func monitorMainActor() async {
        QAInputDiagnostics.emit(QAInputRecord(form: form, event: .formAppeared, attemptID: nil, formID: formID))
        let startedAt = ProcessInfo.processInfo.systemUptime
        for _ in 0..<10 {
            do { try await Task.sleep(for: .seconds(1)) }
            catch { return }
            guard !Task.isCancelled else { return }
            let elapsedMilliseconds = Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1_000)
            QAInputDiagnostics.emit(QAInputRecord(
                form: form,
                event: .mainActorPulse,
                attemptID: nil,
                formID: formID,
                elapsedMilliseconds: elapsedMilliseconds
            ))
        }
        let elapsedMilliseconds = Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1_000)
        QAInputDiagnostics.emit(QAInputRecord(
            form: form,
            event: .probeCompleted,
            attemptID: nil,
            formID: formID,
            elapsedMilliseconds: elapsedMilliseconds
        ))
    }
}

extension View {
    func qaInputResponsivenessProbe(form: QAInputForm, formID: UUID) -> some View {
        modifier(QAInputResponsivenessProbe(form: form, formID: formID))
    }
}
#endif

/// The memory home.
///
/// One screen, read top to bottom: the map of who and what the assistant
/// knows, anything waiting on the owner, a handful of the facts it holds, and
/// a short list of places to go for the rest. Each fact is one row — tap to
/// read and act on it, swipe for the common moves — rather than a card
/// carrying three buttons, which is what made the old page a wall of controls.
private enum MemoryDestination: Hashable {
    case library, profile, loops, voice, cleanup, data
}

struct MemoryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showingCreateMemory = false
    @State private var openFact: WorkspaceMemoryFact?
    @State private var reviewInFlightID: String?
    @State private var reviewInFlightAction: String?
    @State private var reviewErrorID: String?
    @State private var forgetting: WorkspaceMemoryFact?
    @State private var graph: RelationshipGraphSnapshot?
    @State private var graphFailed = false
    /// The map's own settings, so the preview looks like the map it opens.
    @AppStorage(GraphSettings.defaultsKey) private var graphSettingsData = Data()
    @State private var showsMap = false
    @State private var memoryDestination: MemoryDestination?

    /// Enough to recognise the memory, not so many that the page becomes the
    /// library. The library is one tap away.
    private let factPreviewCount = 5

    var body: some View {
        AssistantSettingsList {
            if model.workspace?.isSectionAvailable("memory") == false {
                Section {
                    WorkspaceAvailabilityNotice(title: "Memory")
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            } else if let memory = model.workspace?.memory {
                content(memory)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 220)
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .navigationTitle("Memory")
        .assistantSubmenuChrome()
        .navigationDestination(item: $memoryDestination) { destination in
            switch destination {
            case .library: MemoryLibraryScreen()
            case .profile: MemoryProfileScreen()
            case .loops: CommitmentsScreen()
            case .voice: WritingVoiceScreen()
            case .cleanup: KnowledgeCleanupScreen()
            case .data: MemoryDataScreen()
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add memory", systemImage: "plus") { showingCreateMemory = true }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .disabled(model.workspace?.isSectionAvailable("memory") == false || model.workspace?.memory.ownerContactId == nil)
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .refreshable {
            await model.refreshWorkspace()
            await loadGraph()
        }
        .task {
            if model.workspace == nil { await model.refreshWorkspace() }
            if graph == nil { await loadGraph() }
        }
        .fullScreenCover(isPresented: $showsMap, onDismiss: { Task { await loadGraph() } }) {
            NavigationStack { RelationshipGraphScreen(initialGraph: graph) }
        }
        .sheet(isPresented: $showingCreateMemory) {
            if model.workspace?.isSectionAvailable("memory") != false,
               let ownerContactId = model.workspace?.memory.ownerContactId {
                NavigationStack { MemoryEditor(ownerContactId: ownerContactId, fact: nil) }
            }
        }
        .sheet(item: $openFact, onDismiss: { Task { await model.refreshWorkspace(reportFailure: false) } }) { fact in
            NavigationStack { MemoryFactSheet(fact: fact, onReviewCompleted: { openFact = nil }) }
                .presentationDetents([.medium, .large])
        }
        .confirmationDialog(
            "Forget this?",
            isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }),
            titleVisibility: .visible,
            presenting: forgetting
        ) { fact in
            Button("Forget", role: .destructive) { perform(fact, action: "forget") }
        } message: { _ in
            Text("It is removed, and the assistant won’t learn it again from the same source.")
        }
    }

    @ViewBuilder
    private func content(_ memory: WorkspaceMemory) -> some View {
        Section {
            VStack(spacing: 16) {
                AssistantGroupedSection(title: "Your knowledge", padded: false) {
                    memoryDestinationRow("Memory library", detail: "Browse and review saved notes", destination: .library)
                    AssistantDivider()
                    memoryDestinationRow("Profile summary", detail: "A compact view of what matters", destination: .profile)
                    AssistantDivider()
                    memoryDestinationRow("Open loops", detail: "Requests waiting for a next step", destination: .loops)
                    AssistantDivider()
                    memoryDestinationRow("Writing voice", detail: "How the assistant writes for you", destination: .voice)
                }
                AssistantGroupedSection(title: "Keep it useful", padded: false) {
                    memoryDestinationRow("Tidy up", detail: "Review duplicates and old sources", destination: .cleanup)
                    AssistantDivider()
                    memoryDestinationRow("Your data", detail: "Export and manage saved memory", destination: .data)
                }
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
        Section {
            mapCard
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        }

        let toReview = memory.awaitingReview
        if !toReview.isEmpty {
            Section {
                ForEach(toReview) { fact in
                    reviewRow(fact)
                }
            } header: {
                Text("Review memories")
            } footer: {
                Text("Choose what the assistant should remember. These aren’t used until you decide.")
            }
        }

        Section {
            if memory.facts.isEmpty {
                Text("Nothing saved yet. Tap + to add something the assistant should always know.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .listRowBackground(rowBackground)
            } else {
                ForEach(previewFacts(memory)) { fact in
                    factRow(fact, review: false)
                }
            }
            NavigationLink {
                MemoryLibraryScreen()
            } label: {
                Text(memory.health.totalUsable > 0 ? "See all \(memory.health.totalUsable)" : "Open the library")
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
            }
            .listRowBackground(rowBackground)
        } header: {
            Text(memory.ownerName.map { "About \($0)" } ?? "About you")
        } footer: {
            if memory.health.totalUsable > 0 {
                Text("\(memory.health.totalUsable) in use · \(memory.health.ownerConfirmed) confirmed by you")
            }
        }

    }

    private func memoryDestinationRow(
        _ title: String, detail: String, destination: MemoryDestination
    ) -> some View {
        Button {
            memoryDestination = destination
        } label: {
            AssistantRow(title: title, detail: detail, showsChevron: true)
        }
        .buttonStyle(.plain)
    }

    private var rowBackground: Color { AssistantTheme.raised(for: colorScheme) }

    /// Facts the owner pinned lead, then the newest — the order the assistant
    /// itself weighs them in.
    private func previewFacts(_ memory: WorkspaceMemory) -> [WorkspaceMemoryFact] {
        let pinned = memory.facts.filter(\.pinned)
        let rest = memory.facts.filter { !$0.pinned }
        return Array((pinned + rest).prefix(factPreviewCount))
    }

    private func destination<Destination: View>(
        _ title: String, systemImage: String, @ViewBuilder _ destination: @escaping () -> Destination
    ) -> some View {
        NavigationLink {
            destination()
        } label: {
            Label(title, systemImage: systemImage)
        }
        .listRowBackground(rowBackground)
    }

    // MARK: - Map card

    private var mapCard: some View {
        Button { showsMap = true } label: {
            VStack(spacing: 0) {
                ZStack {
                    if let graph, !graph.nodes.isEmpty {
                        let settings = GraphSettings(data: graphSettingsData)
                        let shown = graph.filtered(by: settings)
                        RelationshipGraphCanvas(snapshot: shown.nodes.isEmpty ? graph : shown, selectedID: nil, interactive: false,
                                                insets: UIEdgeInsets(top: 8, left: 0, bottom: 8, right: 0),
                                                settings: settings)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    } else {
                        AssistantTheme.sunken(for: colorScheme)
                        Image(systemName: "point.3.connected.trianglepath.dotted")
                            .font(.system(size: 44, weight: .light))
                            .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                            .accessibilityHidden(true)
                    }
                }
                .frame(height: 170)
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Your map").font(.headline).foregroundStyle(AssistantTheme.ink(for: colorScheme))
                        Text(mapSubtitle).font(.footnote).foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                        .frame(width: 36, height: 36)
                        .background(AssistantTheme.sunken(for: colorScheme), in: Circle())
                        .accessibilityHidden(true)
                }
                .padding(16)
            }
            .background(AssistantTheme.raised(for: colorScheme))
            .clipShape(RoundedRectangle(cornerRadius: AssistantTheme.cardCornerRadius, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: AssistantTheme.cardCornerRadius, style: .continuous)
                    .stroke(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.07), lineWidth: 1)
            }
            .contentShape(RoundedRectangle(cornerRadius: AssistantTheme.cardCornerRadius, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Your map. \(mapSubtitle)")
        .accessibilityHint("Opens the relationship map full screen")
        .accessibilityIdentifier("assistant.memory.map")
    }

    private var mapSubtitle: String {
        guard let graph else { return graphFailed ? "Tap to open" : "Loading…" }
        guard !graph.nodes.isEmpty else { return "Fills in as the assistant learns who knows whom" }
        let items = graph.nodes.count, links = graph.links.count
        return "\(items)\(graph.truncated ? "+" : "") \(items == 1 ? "item" : "items") · \(links) \(links == 1 ? "connection" : "connections")"
    }

    private func loadGraph() async {
        if let result = await model.relationshipGraph() {
            graph = result; graphFailed = false
        } else if graph == nil {
            graphFailed = true
        }
    }

    // MARK: - Facts

    /// Decide from the list; reading the full text is optional.
    private func reviewRow(_ fact: WorkspaceMemoryFact) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Button { openFact = fact } label: {
                Text(fact.content)
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the full memory review")

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) { reviewButtons(fact) }
                VStack(spacing: 10) { reviewButtons(fact) }
            }

            if reviewErrorID == fact.id {
                Text("Couldn’t save your choice. Try again.")
                    .font(.footnote)
                    .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
            }
        }
        .padding(.vertical, 6)
        .disabled(reviewInFlightID != nil)
        .listRowBackground(rowBackground)
    }

    @ViewBuilder
    private func reviewButtons(_ fact: WorkspaceMemoryFact) -> some View {
        Button {
            performReview(fact, action: "approve")
        } label: {
            reviewButtonLabel("Remember", fact: fact, action: "approve")
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .primary, compact: false, fillsWidth: true))
        .accessibilityIdentifier("assistant.memory.remember.\(fact.id)")

        Button {
            performReview(fact, action: "reject")
        } label: {
            reviewButtonLabel("Don’t remember", fact: fact, action: "reject")
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: false, fillsWidth: true))
        .accessibilityIdentifier("assistant.memory.dontRemember.\(fact.id)")
    }

    private func reviewButtonLabel(_ title: String, fact: WorkspaceMemoryFact, action: String) -> some View {
        HStack(spacing: 8) {
            if reviewInFlightID == fact.id && reviewInFlightAction == action {
                ProgressView().tint(action == "approve" ? .white : AssistantTheme.ink(for: colorScheme))
            }
            Text(title).fixedSize(horizontal: true, vertical: false)
        }
    }

    private func performReview(_ fact: WorkspaceMemoryFact, action: String) {
        guard reviewInFlightID == nil else { return }
        reviewInFlightID = fact.id
        reviewInFlightAction = action
        reviewErrorID = nil
        Task {
            let saved = await model.updateMemory(id: fact.id, action: action, refreshAfterSave: false)
            reviewErrorID = saved ? nil : fact.id
            reviewInFlightID = nil
            reviewInFlightAction = nil
        }
    }

    private func factRow(_ fact: WorkspaceMemoryFact, review: Bool) -> some View {
        Button { openFact = fact } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if fact.pinned && !review {
                    Image(systemName: "pin.fill")
                        .font(.caption)
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                        .accessibilityLabel("Always used")
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(fact.content)
                        .foregroundStyle(.primary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 3)
                        .multilineTextAlignment(.leading)
                    Text(factMeta(fact, review: review))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(review ? AssistantTheme.warningSurface(for: colorScheme) : rowBackground)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if review {
                Button("Remember", systemImage: "checkmark") { perform(fact, action: "approve") }
                    .tint(AssistantTheme.accent(for: colorScheme))
            } else if !fact.ownerConfirmed {
                Button("Confirm", systemImage: "checkmark.seal") { perform(fact, action: "confirm") }
                    .tint(AssistantTheme.accent(for: colorScheme))
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if review {
                Button("Don’t remember", systemImage: "xmark", role: .destructive) { perform(fact, action: "reject") }
            } else {
                Button("Forget", systemImage: "trash", role: .destructive) { forgetting = fact }
            }
        }
        .contextMenu {
            if review {
                Button("Remember", systemImage: "checkmark") { perform(fact, action: "approve") }
                Button("Don’t remember", systemImage: "xmark", role: .destructive) { perform(fact, action: "reject") }
            } else {
                if !fact.ownerConfirmed {
                    Button("Confirm it’s right", systemImage: "checkmark.seal") { perform(fact, action: "confirm") }
                }
                Button(fact.pinned ? "Use only when relevant" : "Always use", systemImage: fact.pinned ? "pin.slash" : "pin") {
                    perform(fact, action: "prominence", prominence: fact.pinned ? "auto" : "always")
                }
                Button("Forget", systemImage: "trash", role: .destructive) { forgetting = fact }
            }
        }
    }

    private func factMeta(_ fact: WorkspaceMemoryFact, review: Bool) -> String {
        var parts = [fact.domain?.sentenceCaseIdentifier ?? "General"]
        if !review && !fact.ownerConfirmed { parts.append("Not confirmed") }
        parts.append(relative(fact.createdAt))
        return parts.joined(separator: " · ")
    }

    private func perform(_ fact: WorkspaceMemoryFact, action: String, prominence: String? = nil) {
        Task { _ = await model.updateMemory(id: fact.id, action: action, prominence: prominence) }
    }
}

/// One fact, read in full, with everything that can be done to it.
struct MemoryFactSheet: View {
    let fact: WorkspaceMemoryFact
    var onReviewCompleted: (() -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var working = false
    @State private var correcting = false
    @State private var reviewAction: String?
    @State private var reviewFailed = false

    /// The live copy, so a change made here shows here.
    private var current: WorkspaceMemoryFact {
        let memory = model.workspace?.memory
        return (memory?.facts ?? []).first { $0.id == fact.id }
            ?? (memory?.awaitingReview ?? []).first { $0.id == fact.id }
            ?? fact
    }

    private var inReview: Bool {
        (model.workspace?.memory.awaitingReview ?? []).contains { $0.id == fact.id }
            || reviewAction != nil
    }

    private var prominence: Binding<String> {
        Binding(
            get: { current.pinned ? "always" : current.importance <= 1 ? "minor" : "auto" },
            set: { value in run(action: "prominence", prominence: value, closes: false) }
        )
    }

    var body: some View {
        Group {
            if inReview {
                reviewContent
            } else {
                AssistantEditor {
                    AssistantGroupedSection(title: "Saved note") {
                        Text(current.content)
                            .font(.body)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                        LabeledContent("Topic", value: current.domain?.sentenceCaseIdentifier ?? "General")
                        LabeledContent("Saved", value: relative(current.createdAt))
                        LabeledContent("Confirmed by you", value: current.ownerConfirmed ? "Yes" : "Not yet")
                    }
                    AssistantGroupedSection(title: "Manage") {
                        if !current.ownerConfirmed {
                            Button("Yes, this is right", systemImage: "checkmark.seal") { run(action: "confirm", closes: false) }
                        }
                        Picker("Use it", selection: prominence) {
                            Text("Always").tag("always")
                            Text("When relevant").tag("auto")
                            Text("Rarely").tag("minor")
                        }
                        Button("Correct it", systemImage: "pencil") { correcting = true }
                    }
                    AssistantGroupedSection {
                        AssistantConfirmationButton(
                            "Forget this", confirmationTitle: "Forget for good",
                            hint: "Removes it and stops the assistant learning it again from the same source.",
                            fillsWidth: true
                        ) {
                            working = true
                            if await model.updateMemory(id: fact.id, action: "forget") { dismiss() }
                            working = false
                        }
                    }
                }
            }
        }
        .disabled(working)
        .navigationTitle(inReview ? "Remember this?" : "Memory")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel(inReview ? "Later" : "Done")
            }.sharedBackgroundVisibility(.hidden)
        }
        .interactiveDismissDisabled(working)
        .sheet(isPresented: $correcting) {
            NavigationStack {
                MemoryEditor(ownerContactId: model.workspace?.memory.ownerContactId ?? "", fact: current)
            }
        }
    }

    private var reviewContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Text(current.content)
                    .font(.title3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .assistantCard(in: colorScheme)

                Text("The assistant won’t use this unless you choose Remember.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(spacing: 12) {
                    Button(reviewAction == "approve" && working ? "Remembering…" : "Remember") {
                        run(action: "approve")
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .primary, compact: false, fillsWidth: true))
                    .accessibilityIdentifier("assistant.memory.remember")
                    .accessibilityHint("Adds this memory for the assistant to use")

                    Button(reviewAction == "reject" && working ? "Removing…" : "Don’t remember") {
                        run(action: "reject")
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: false, fillsWidth: true))
                    .accessibilityIdentifier("assistant.memory.dontRemember")
                    .accessibilityHint("Removes this suggestion from review")
                }

                if reviewFailed {
                    Text("Couldn’t save your choice. Try again.")
                        .font(.subheadline)
                        .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
                        .accessibilityIdentifier("assistant.memory.reviewError")
                }
            }
            .padding(24)
        }
        .background(AssistantTheme.canvas(for: colorScheme))
    }

    private func run(action: String, prominence: String? = nil, closes: Bool = true) {
        guard !working else { return }
        reviewAction = inReview ? action : nil
        reviewFailed = false
        working = true
        Task {
            // Close on the saved decision; the presenting view refreshes afterward.
            let isReviewDecision = action == "approve" || action == "reject"
            let done = await model.updateMemory(
                id: fact.id, action: action, prominence: prominence,
                refreshAfterSave: !isReviewDecision
            )
            if done && closes {
                if isReviewDecision, let onReviewCompleted { onReviewCompleted() }
                else { dismiss() }
            }
            reviewFailed = !done && reviewAction != nil
            working = false
        }
    }
}

/// The short summary that rides along in every conversation, and the
/// organizer that keeps the memory behind it tidy.
struct MemoryProfileScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var inFlight: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("The assistant reads this summary at the start of every conversation, so it knows the basics without searching.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let card = model.workspace?.memory.card {
                    AssistantGroupedSection(title: "At a glance") {
                        Text(card.content)
                            .font(.subheadline)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                        Text("Updated \(relative(card.compiledAt))").font(.caption).foregroundStyle(.secondary)
                    }
                } else {
                    AssistantEmptyState("No summary yet", systemImage: "person.text.rectangle",
                                        description: "One is written once there are a few things to summarise.")
                }
                Button {
                    run("recompile")
                } label: {
                    HStack(spacing: 7) {
                        if inFlight == "recompile" { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.clockwise") }
                        Text(inFlight == "recompile" ? "Rewriting…" : "Rewrite summary")
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                .disabled(inFlight != nil)

                if let memory = model.workspace?.memory {
                    MemoryOrganizerPanel(
                        pendingCount: memory.health.notYetOrganized,
                        latest: memory.latestOrganizer,
                        requestInFlight: inFlight == "organize"
                    ) { run("organize") }
                }
            }
            .padding(16)
            .padding(.bottom, 28)
        }
        .navigationTitle("Profile summary")
        .assistantSubmenuChrome()
        .refreshable { await model.refreshWorkspace() }
    }

    private func run(_ action: String) {
        inFlight = action
        Task {
            _ = await model.updateMemoryProfile(action: action)
            inFlight = nil
        }
    }
}

/// How the assistant writes when it drafts for the owner, and the samples it
/// learned that from.
struct WritingVoiceScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var register = "email_casual"
    @State private var importing = false
    @State private var editing = false
    @State private var inFlight = false
    @State private var importTask: Task<Void, Never>?
    @State private var importID: UUID?
    @State private var importStage: String?
    @State private var confirmingClear = false
    @State private var response: VoiceProfileResponse?
    @State private var loaded = false

    private var stats: WorkspaceVoiceStats? {
        response?.voiceStats ?? model.workspace?.memory.voiceStats
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: AssistantTheme.cardStackSpacing) {
                Text("Help the assistant draft in your own words.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
                if importStage == "reading" {
                    ProgressView("Checking and reading sample…")
                        .accessibilityIdentifier("voice-import-reading")
                } else if importStage == "uploading" {
                    ProgressView("Uploading sample…")
                        .accessibilityIdentifier("voice-import-uploading")
                }

                if let stats {
                    voiceCard
                    samplesCard(stats)
                } else if !loaded {
                    AssistantLoadingState(title: "Loading writing voice…")
                } else {
                    AssistantEmptyState("Writing voice unavailable", systemImage: "text.quote",
                        description: "This server doesn’t report writing samples yet.")
                }
            }
            .padding(AssistantTheme.compactGutter)
            .padding(.bottom, 28)
        }
        .navigationTitle("Writing voice")
        .assistantSubmenuChrome()
        .toolbarBackground(.visible, for: .navigationBar)
        .onDisappear { cancelImport() }
        .toolbar {
            if let stats, stats.total > 0 {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Clear all samples", systemImage: "trash", role: .destructive) {
                            confirmingClear = true
                        }
                    } label: {
                        AssistantToolbarMenuLabel(title: "Writing voice actions")
                    }
                    .disabled(inFlight)
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .confirmationDialog("Clear all writing samples?", isPresented: $confirmingClear, titleVisibility: .visible) {
            Button("Clear all samples", role: .destructive) {
                inFlight = true
                Task {
                    if await model.updateMemoryProfile(action: "purge-voice") {
                        response = nil
                        await refresh()
                    }
                    inFlight = false
                }
            }
        } message: {
            Text("This deletes every writing sample and the learned voice profile.")
        }
        .refreshable { await refresh() }
        .task { if !loaded { await refresh() } }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.plainText, .json, .data], allowsMultipleSelection: false) { result in
            guard case let .success(urls) = result, let url = urls.first else {
                if case let .failure(error) = result { model.reportError(error) }
                return
            }
            upload(url)
        }
        .sheet(isPresented: $editing, onDismiss: { Task { await refresh() } }) {
            NavigationStack { VoiceProfileEditor() }
        }
    }

    private var voiceCard: some View {
        AssistantGroupedSection(title: "Your style") {
            if !loaded && response == nil {
                ProgressView("Loading your voice…")
                    .font(.subheadline)
            } else if let profile = response?.voiceProfile {
                Text(profile.description.isEmpty
                    ? "Describe your tone, or add sent messages to help the assistant learn it."
                    : profile.description)
                    .font(.subheadline)
                    .foregroundStyle(profile.description.isEmpty
                        ? AssistantTheme.inkMuted(for: colorScheme) : AssistantTheme.ink(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
                if !profile.dos.isEmpty || !profile.donts.isEmpty || !profile.signature.isEmpty {
                    DisclosureGroup("Writing preferences") {
                        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
                            voiceGuidelines("Always", lines: profile.dos)
                            voiceGuidelines("Never", lines: profile.donts)
                            if !profile.signature.isEmpty {
                                voiceGuidelines("Sign-off", lines: [profile.signature])
                            }
                        }
                    }
                    .font(.subheadline)
                }
            } else {
                Text("Your voice profile couldn’t be loaded.")
                    .font(.subheadline).foregroundStyle(.secondary)
                Button("Try again") { Task { await refresh() } }
                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                    .disabled(inFlight)
            }
            Divider()
            Button("Edit voice", systemImage: "pencil") { editing = true }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                .disabled(inFlight)
        }
    }

    @ViewBuilder
    private func voiceGuidelines(_ title: String, lines: [String]) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func samplesCard(_ stats: WorkspaceVoiceStats) -> some View {
        AssistantGroupedSection(title: "Writing samples") {
            Text("Add messages you’ve sent. The assistant also learns from drafts you approve.")
                .font(.subheadline).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            AssistantFlowLayout(spacing: 14) {
                Text("\(stats.total) samples")
                Text("\(stats.auto) learned")
                Text("\(stats.uploaded) uploaded")
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            Divider()
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: AssistantTheme.actionSpacing) {
                        Text("Message type").font(.subheadline)
                        sampleTypePicker
                    }
                } else {
                    HStack(spacing: AssistantTheme.actionSpacing) {
                        Text("Message type").font(.subheadline)
                        Spacer(minLength: 0)
                        sampleTypePicker
                    }
                }
            }
            .disabled(inFlight)
            Button { importing = true } label: {
                Label(inFlight ? "Updating…" : "Add sent messages", systemImage: "plus")
            }
            .buttonStyle(AssistantActionButtonStyle(kind: .primary))
            .disabled(inFlight)
            Text("Mbox, text, or JSON files, up to 25 MB. Archives use only your configured email address; plain text is treated as writing you confirm is yours. Quoted and forwarded text is excluded.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private var sampleTypePicker: some View {
        Picker("Message type", selection: $register) {
            Text("Casual email").tag("email_casual")
            Text("Professional email").tag("email_professional")
            Text("Text messages").tag("sms")
            Text("Chat").tag("chat")
        }
        .pickerStyle(.menu)
        .labelsHidden()
    }

    private func refresh() async {
        await model.refreshWorkspace()
        if let updated = await model.voiceProfile() { response = updated }
        loaded = true
    }

    private func upload(_ url: URL) {
        cancelImport(showStatus: false)
        let requestID = UUID()
        let submittedRegister = register
        importID = requestID
        importStage = "reading"
        inFlight = true
        importTask = Task { @MainActor in
            do {
                let data = try await AssistantBoundedFileReader.read(from: url)
                guard !Task.isCancelled, importID == requestID else { return }
                importStage = "uploading"
                let confirmed = await model.uploadImport(
                    data: data,
                    name: url.lastPathComponent,
                    voice: true,
                    register: submittedRegister
                )
                guard importID == requestID else { return }
                if confirmed {
                    await refresh()
                } else {
                    model.errorMessage = "The sample upload status could not be confirmed. Check writing samples before retrying."
                }
                finishImport(requestID)
            } catch {
                guard importID == requestID else { return }
                if !(error is CancellationError) { model.errorMessage = error.localizedDescription }
                finishImport(requestID)
            }
        }
    }

    private func finishImport(_ requestID: UUID) {
        guard importID == requestID else { return }
        importTask = nil
        importID = nil
        importStage = nil
        inFlight = false
    }

    private func cancelImport(showStatus: Bool = true) {
        guard importID != nil else { return }
        let wasUploading = importStage == "uploading"
        importID = nil
        importTask?.cancel()
        importTask = nil
        importStage = nil
        inFlight = false
        if showStatus {
            model.errorMessage = wasUploading
                ? "The screen closed while the sample upload was running. Its status is unknown; check writing samples before retrying."
                : "The sample file read was cancelled before upload. Nothing was sent."
        }
    }
}

/// A maintenance receipt, not a second dashboard. Keep raw run details
/// available without making a completed maintenance log lead the memory page.
struct MemoryOrganizerPanel: View {
    let pendingCount: Int
    let latest: WorkspaceMemoryOrganizer?
    let requestInFlight: Bool
    let organize: () -> Void
    @State var showsDetails = false
    @Environment(\.colorScheme) private var colorScheme

    static func statusLabel(_ status: String?) -> String {
        switch status {
        case "done": "Last run completed"
        case "pending", "running": "Organizing memory"
        case "failed": "Last run failed"
        case "cancelled": "Last run stopped"
        case nil: "Ready to organize"
        default: "Organizer update"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                AssistantGlyph(systemName: "tray.2", tint: AssistantTheme.accent(for: colorScheme), variant: .inline)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Memory organizer").font(.subheadline.weight(.semibold))
                    Text(Self.statusLabel(latest?.status)).font(.caption)
                        .foregroundStyle(latest?.status == "failed"
                            ? AssistantTheme.errorInk(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
                }
            }
            if pendingCount > 0 {
                Text("\(pendingCount) \(pendingCount == 1 ? "fact is" : "facts are") waiting to be organized.")
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            }
            if let latest {
                DisclosureGroup("Run details", isExpanded: $showsDetails) {
                    VStack(alignment: .leading, spacing: 8) {
                        if !latest.progress.isEmpty {
                            Text(latest.progress).font(.subheadline)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Text("Updated \(relative(latest.updatedAt))").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .font(.subheadline)
                .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
            }
            Button(action: organize) {
                HStack(spacing: 7) {
                    if requestInFlight { ProgressView().controlSize(.small) }
                    else { Image(systemName: "sparkles") }
                    Text(requestInFlight ? "Updating…" : "Organize now")
                }
            }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
            .disabled(requestInFlight)
        }
        .assistantPanel(in: colorScheme)
    }
}

/// Everything you can change about one person: relationship, aliases, their
/// dates, merging a duplicate away. Reached from Memory and from the People
/// directory, which is why it takes an id rather than a workspace row — People
/// has a PersonCard in hand, not the same struct Memory does.
struct PersonDetailsView: View {
    let personId: String
    let personName: String

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var showingOccasionEditor = false
    @State private var editingOccasion: PersonOccasion?
    /// Suggestions already saved in this sitting. The profile only reloads on
    /// the next fetch, so without this a just-saved date stays on offer.
    @State private var savedSuggestions: Set<String> = []
    @State private var editingContact: PersonProfileContact?
    @State private var contactFieldImport: ContactFieldDestination?
    @State private var relationshipImport: ContactPeopleDestination?

    private struct ContactFieldDestination: Identifiable {
        let kind: ContactImportKind
        let contact: PersonProfileContact
        let connection: Int
        var id: String { contact.id + kind.rawValue }
    }
    @State private var mergeTarget = ""
    @State private var isWorking = false

    private var profile: PersonProfileResponse? { model.personProfiles[personId] }

    var body: some View {
        AssistantEditor {
            if let profile {
                AssistantGroupedSection(title: "Details") {
                    LabeledContent("Relationship", value: profile.contact.relationship.isEmpty
                        ? "Not set"
                        : profile.contact.relationship)
                    if !profile.contact.aliases.isEmpty {
                        LabeledContent("Aliases", value: profile.contact.aliases.joined(separator: ", "))
                    }
                    if let phones = profile.contact.phones, !phones.isEmpty {
                        LabeledContent("Phone numbers", value: phones.joined(separator: "\n"))
                    }
                    if let emails = profile.contact.emails, !emails.isEmpty {
                        LabeledContent("Email addresses", value: emails.joined(separator: "\n"))
                    }
                    Button("Edit name and relationship", systemImage: "pencil") {
                        editingContact = profile.contact
                    }
                    if profile.contact.id == personId, UUID(uuidString: personId) != nil,
                       profile.contact.identityRevision != nil, profile.contact.trust != "owner" {
                        Button("Import phone number from iPhone Contacts", systemImage: "phone.badge.plus") {
                            contactFieldImport = .init(kind: .phone, contact: profile.contact, connection: model.activityConnectionVersion)
                        }
                        Button("Import email address from iPhone Contacts", systemImage: "envelope.badge") {
                            contactFieldImport = .init(kind: .email, contact: profile.contact, connection: model.activityConnectionVersion)
                        }
                        Button("Import relationship from iPhone Contacts", systemImage: "person.2") {
                            relationshipImport = .init(contact: profile.contact, connection: model.activityConnectionVersion)
                        }
                    }
                }

                AssistantGroupedSection(title: "Important dates") {
                    if profile.occasions.isEmpty {
                        Text("No birthdays or anniversaries saved.")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(profile.occasions) { occasion in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(occasion.label.isEmpty
                                    ? occasion.kind.sentenceCaseIdentifier
                                    : occasion.label)
                                Text(occasionDate(occasion))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                AssistantFlowLayout(spacing: 8) {
                                    if occasion.quarantined {
                                        Button("Approve", systemImage: "checkmark") {
                                            review(occasion, verdict: "approve")
                                        }
                                        .buttonStyle(AssistantActionButtonStyle(kind: .primary, compact: true))
                                        AssistantConfirmationButton("Reject", systemImage: "xmark", compact: true) {
                                            review(occasion, verdict: "reject")
                                        }
                                    }
                                    Button("Edit", systemImage: "pencil") { editingOccasion = occasion }
                                        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                                    AssistantConfirmationButton("Delete", compact: true) {
                                        delete(occasion)
                                    }
                                }
                                .disabled(isWorking)
                            }
                        }
                    }
                    Button("Add occasion", systemImage: "calendar.badge.plus") {
                        showingOccasionEditor = true
                    }
                    // Dates the extractor already found in this person's facts
                    // but that are not recurring reminders yet. The endpoint
                    // has always sent them; web offers the same one-tap save.
                    if !visibleSuggestions(profile).isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Found in saved facts — save any of these as a recurring reminder:")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            AssistantFlowLayout(spacing: 8) {
                                ForEach(visibleSuggestions(profile)) { suggestion in
                                    Button {
                                        save(suggestion)
                                    } label: {
                                        Text("+ \(suggestionLabel(suggestion))")
                                            .font(.caption)
                                    }
                                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
                                    .disabled(isWorking)
                                }
                            }
                        }
                    }
                }

                if !profile.mergeOptions.isEmpty {
                    AssistantGroupedSection(title: "Merge") {
                        if let duplicate = profile.duplicate {
                            Label("Possible duplicate — \(duplicate.reason)", systemImage: "exclamationmark.triangle")
                                .font(.caption).foregroundStyle(AssistantTheme.warning(for: colorScheme))
                        }
                        Picker("Merge into", selection: $mergeTarget) {
                            Text("Choose a person").tag("")
                            ForEach(profile.mergeOptions) { option in
                                Text(option.label).tag(option.id)
                            }
                        }
                        AssistantConfirmationButton("Merge person", systemImage: "person.2", hint: "Moves all saved facts to the selected person and removes this duplicate.") {
                            guard !mergeTarget.isEmpty else { return }
                            isWorking = true
                            Task {
                                let merged = await model.mergePerson(id: personId, targetId: mergeTarget)
                                isWorking = false
                                if merged { dismiss() }
                            }
                        }
                        .id(mergeTarget)
                        .disabled(isWorking || mergeTarget.isEmpty)
                        Text("Moves every saved fact onto the selected person and removes this duplicate.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }

                AssistantGroupedSection(title: "Remove") {
                    AssistantConfirmationButton(
                        "Delete \(personName)",
                        confirmationTitle: "Delete for good",
                        hint: "Removes this person and every fact saved about them.",
                        fillsWidth: true
                    ) {
                        isWorking = true
                        let deleted = await model.deletePerson(id: personId)
                        isWorking = false
                        if deleted { dismiss() }
                    }
                    .disabled(isWorking)
                    Text("This cannot be undone.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle(personName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button { dismiss() } label: { Image(systemName: "checkmark") }.buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Done")
            }.sharedBackgroundVisibility(.hidden)
        }
        .task { await model.loadPersonProfile(id: personId) }
        .sheet(isPresented: $showingOccasionEditor) {
            NavigationStack { OccasionEditor(personId: personId) }
        }
        .sheet(item: $editingOccasion) { occasion in
            NavigationStack { OccasionEditor(personId: personId, occasion: occasion) }
        }
        .sheet(item: $editingContact) { contact in
            NavigationStack { PersonEditor(contact: contact) }
        }
        .sheet(item: $contactFieldImport) { destination in
            NavigationStack {
                ContactFieldImportView(kind: destination.kind, destination: destination.contact, connection: destination.connection)
            }
        }
        .sheet(item: $relationshipImport) { destination in
            NavigationStack {
                ContactPeopleImportView(kind: .relationship, destination: destination.contact, connection: destination.connection)
            }
        }
    }

    private func visibleSuggestions(
        _ profile: PersonProfileResponse
    ) -> [PersonOccasionSuggestion] {
        (profile.occasionSuggestions ?? []).filter { !savedSuggestions.contains($0.id) }
    }

    private func suggestionLabel(_ suggestion: PersonOccasionSuggestion) -> String {
        let date = Calendar.current.date(from: DateComponents(year: 2024, month: suggestion.month, day: suggestion.day))
        let day = date.map(AssistantFormatters.monthAndDay.string(from:))
            ?? "\(suggestion.month)/\(suggestion.day)"
        return "\(day) · \(suggestion.kind)"
    }

    private func save(_ suggestion: PersonOccasionSuggestion) {
        isWorking = true
        Task {
            let saved = await model.addOccasion(
                personId: personId,
                mutation: OccasionMutation(
                    kind: suggestion.kind,
                    label: "",
                    month: String(suggestion.month),
                    day: String(suggestion.day),
                    year: "",
                    leadDays: "7",
                    notes: ""
                )
            )
            isWorking = false
            if saved { savedSuggestions.insert(suggestion.id) }
        }
    }

    private func occasionDate(_ occasion: PersonOccasion) -> String {
        let month = AssistantFormatters.monthSymbols[max(0, min(11, occasion.month - 1))]
        return [month, String(occasion.day), occasion.year.map { String($0) }]
            .compactMap { $0 }
            .joined(separator: " ")
    }

    private func review(_ occasion: PersonOccasion, verdict: String) {
        isWorking = true
        Task {
            _ = await model.reviewOccasion(
                personId: personId,
                occasion: occasion,
                verdict: verdict
            )
            isWorking = false
        }
    }

    private func delete(_ occasion: PersonOccasion) {
        isWorking = true
        Task {
            _ = await model.deleteOccasion(personId: personId, occasion: occasion)
            isWorking = false
        }
    }
}

struct OccasionEditor: View {
    let personId: String
    let occasion: PersonOccasion?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var kind = "birthday"
    @State private var label = ""
    @State private var month = ""
    @State private var day = ""
    @State private var year = ""
    @State private var leadDays = "7"
    @State private var notes = ""
    @State private var isSaving = false
    @State private var failure: String?

    init(personId: String, occasion: PersonOccasion? = nil) {
        self.personId = personId
        self.occasion = occasion
        _kind = State(initialValue: occasion?.kind ?? "birthday")
        _label = State(initialValue: occasion?.label ?? "")
        _month = State(initialValue: occasion.map { String($0.month) } ?? "")
        _day = State(initialValue: occasion.map { String($0.day) } ?? "")
        _year = State(initialValue: occasion?.year.map { String($0) } ?? "")
        _leadDays = State(initialValue: String(occasion?.leadDays ?? 7))
        _notes = State(initialValue: occasion?.notes ?? "")
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: occasion == nil ? "New important date" : "Edit important date") {
              VStack(alignment: .leading, spacing: 24) {
                AssistantField("Type") {
                Picker("Type", selection: $kind) {
                    Text("Birthday").tag("birthday")
                    Text("Anniversary").tag("anniversary")
                    Text("Other").tag("custom")
                }
                .labelsHidden()
                }
                if kind == "custom" { AssistantField("Label") { AssistantTextField("Occasion name", text: $label) } }
                AssistantField("Month") {
                Picker("Month", selection: $month) {
                    Text("Choose month").tag("")
                    ForEach(1...12, id: \.self) { number in
                        Text(AssistantFormatters.monthSymbols[number - 1]).tag(String(number))
                    }
                }
                .labelsHidden()
                }
                AssistantField("Day") { AssistantTextField("Day", text: $day).keyboardType(.numberPad) }
                AssistantField("Year (optional)") { AssistantTextField("Unknown", text: $year).keyboardType(.numberPad) }
                AssistantField("Remind days before") { AssistantTextField("7", text: $leadDays).keyboardType(.numberPad) }
                AssistantField("Notes") { AssistantTextField("Gift ideas", text: $notes, axis: .vertical) }
              }
            }
            .disabled(isSaving)
            if let failure {
                Text(failure).foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
            }
        }
        .interactiveDismissDisabled(isSaving)
        .navigationTitle(occasion == nil ? "Add occasion" : "Edit occasion")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Cancel")
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: { Image(systemName: "checkmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel(isSaving ? "Saving" : "Save")
                    .disabled(isSaving || month.isEmpty || day.isEmpty)
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func save() {
        isSaving = true
        failure = nil
        Task {
            let saved = await model.addOccasion(
                personId: personId,
                mutation: .init(
                    kind: kind,
                    label: label,
                    month: month,
                    day: day,
                    year: year,
                    leadDays: leadDays,
                    notes: notes
                ),
                occasionId: occasion?.id
            )
            isSaving = false
            if saved { dismiss() } else { failure = model.errorMessage ?? "Couldn’t save this date. Try again." }
        }
    }
}

struct PersonEditor: View {
    /// The id being edited; nil creates a new person.
    private let personId: String?
    /// Revision of the identity values displayed when this form opened.
    /// Kept as-is through save; never refreshed behind the owner's draft.
    private let expectedContactRevision: String?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var relationship: String
    @State private var aliases: String
    @State private var isSaving = false
    @State private var saveError: String?
    @State private var requiresFreshReview = false
    @State private var householdSetup: GoogleHouseholdRolesSetup?
    @State private var householdRoleDraft: GoogleHouseholdRole?
    @State private var householdRoleSaving = false
    @State private var householdRoleStatus: String?
    @State private var hasSchoolRhythm = false

    init(person: WorkspacePerson?) {
        personId = person?.id
        expectedContactRevision = nil
        _name = State(initialValue: person?.name ?? "")
        _relationship = State(initialValue: person?.relationship ?? "")
        _aliases = State(initialValue: person?.aliases.joined(separator: ", ") ?? "")
    }

    /// The same editor from a loaded profile, which is what the People
    /// directory has rather than a workspace row.
    init(contact: PersonProfileContact) {
        personId = contact.id
        expectedContactRevision = contact.identityRevision
        _name = State(initialValue: contact.name)
        _relationship = State(initialValue: contact.relationship)
        _aliases = State(initialValue: contact.aliases.joined(separator: ", "))
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: personId == nil ? "New person" : "Edit person") {
              VStack(alignment: .leading, spacing: 24) {
                if personId != nil && !hasDisplayedIdentityRevision {
                    Text(
                        "This server did not provide a revision for the person you opened. Reload the person before editing."
                    )
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let saveError {
                    Text(saveError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
                AssistantField("Name") {
                    AssistantTextField("Name", text: $name)
                }
                AssistantField("Relationship") {
                    AssistantTextField("Relationship", text: $relationship)
                }
                AssistantField("Aliases") {
                    AssistantTextField("Aliases, separated by commas", text: $aliases, axis: .vertical)
                        .lineLimit(2...5)
                }
              }
            }
            if let personId, let householdSetup {
                let saved = householdSetup.roles.first { $0.contactId == personId }?.role
                let eligible = householdSetup.eligible.first { $0.id == personId }
                if saved != nil || eligible != nil {
                    Section("Household role") {
                        Text(householdSetup.accountEmail)
                            .font(.subheadline).foregroundStyle(.secondary)
                        Picker("Role in household planning", selection: $householdRoleDraft) {
                            Text("None").tag(nil as GoogleHouseholdRole?)
                            if let eligible {
                                ForEach(GoogleHouseholdRole.allCases.filter { ($0 == .owner) == eligible.isOwner }, id: \.self) { role in
                                    Text(role.label).tag(Optional(role))
                                }
                            } else if let saved {
                                Text(saved.label).tag(Optional(saved))
                            }
                        }
                        .disabled(householdRoleSaving || isSaving)
                        Text("This role applies to household planning for this Calendar connection. Driving and calendar sharing have separate settings.")
                            .font(.subheadline).foregroundStyle(.secondary)
                        Button(householdRoleDraft == nil ? "Remove household role" : "Save household role") {
                            Task { await saveHouseholdRole(personId, setup: householdSetup) }
                        }
                        .disabled(householdRoleSaving || isSaving || householdRoleDraft == saved)
                    }
                } else {
                    Section("Household role") {
                        Text("Save this person’s identity in People before confirming a household role.")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            if let personId, hasSchoolRhythm || householdSetup?.roles.contains(
                where: { $0.contactId == personId && $0.role == .child }
            ) == true {
                Section {
                    NavigationLink("School and care") { SchoolRhythmEditor(childId: personId) }
                }
            }
            if let householdRoleStatus {
                Section { Text(householdRoleStatus).font(.subheadline) }
            }
        }
        .task(id: model.activityConnectionVersion) { await loadHouseholdRole() }
        .navigationTitle(personId == nil ? "Add person" : "Edit person")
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
                        isSaving ||
                            name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                            (personId != nil && (!hasDisplayedIdentityRevision || requiresFreshReview))
                    )
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func loadHouseholdRole() async {
        householdSetup = nil
        hasSchoolRhythm = false
        guard let personId, let context = model.googleCalendarRequestContext() else { return }
        let setup = try? await context.client.googleHouseholdRoles()
        guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
        householdSetup = setup
        householdRoleDraft = setup?.roles.first { $0.contactId == personId }?.role
        if householdRoleDraft == .child {
            hasSchoolRhythm = true
        } else if let school = try? await context.client.schoolRhythm(childId: personId),
                  !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) {
            hasSchoolRhythm = school.settings != nil
        }
    }

    private func saveHouseholdRole(_ personId: String, setup: GoogleHouseholdRolesSetup) async {
        guard !householdRoleSaving, let context = model.googleCalendarRequestContext() else { return }
        householdRoleSaving = true
        householdRoleStatus = nil
        defer { householdRoleSaving = false }
        let role = householdRoleDraft
        do {
            let saved = try await context.client.saveGoogleHouseholdRole(.init(
                connectionId: setup.connectionId, revision: setup.revision, contactId: personId, role: role
            ))
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            householdSetup = saved
            householdRoleDraft = saved.roles.first { $0.contactId == personId }?.role
            if householdRoleDraft == .child { hasSchoolRhythm = true }
            householdRoleStatus = role == nil ? "Household role removed." : "Household role saved."
        } catch {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            await loadHouseholdRole()
            householdRoleStatus = "The change couldn’t be confirmed. Review the saved role before trying again."
        }
    }

    private func save() {
        guard personId == nil || hasDisplayedIdentityRevision else { return }
        guard !requiresFreshReview else { return }
        saveError = nil
        isSaving = true
        Task {
            let saved = await model.savePerson(
                id: personId,
                mutation: .init(
                    name: name,
                    relationship: relationship,
                    aliases: aliases,
                    expectedContactRevision: expectedContactRevision
                )
            )
            isSaving = false
            if saved {
                dismiss()
            } else {
                saveError = model.errorMessage ?? "The change could not be confirmed. Your draft is still here."
                if personId != nil && model.personIdentityReviewRequired {
                    requiresFreshReview = true
                }
            }
        }
    }

    private var hasDisplayedIdentityRevision: Bool {
        guard let expectedContactRevision else { return false }
        return expectedContactRevision.range(
            of: "^[a-f0-9]{64}$",
            options: .regularExpression
        ) != nil
    }
}

struct MemoryEditor: View {
    private let ownerContactId: String
    /// The fact being corrected; nil creates a new one.
    private let factId: String?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var content: String
    @State private var domain: String
    @State private var importance: Int
    @State private var pinned: Bool
    @State private var isSaving = false
#if DEBUG
    @State private var pendingInputAttemptID: UUID?
    @State private var diagnosticFormID = UUID()
#endif

    init(ownerContactId: String, fact: WorkspaceMemoryFact?) {
        self.ownerContactId = ownerContactId
        factId = fact?.id
        _content = State(initialValue: fact?.content ?? "")
        _domain = State(initialValue: fact?.domain ?? "other")
        _importance = State(initialValue: fact?.importance ?? 3)
        _pinned = State(initialValue: fact?.pinned ?? false)
    }

    /// Correcting a row from the library, which carries the same fields under a
    /// different type. Creation never starts here, so no owner contact is needed.
    init(row: MemoryLibraryRow) {
        ownerContactId = ""
        factId = row.id
        _content = State(initialValue: row.content)
        _domain = State(initialValue: row.domain.isEmpty ? "other" : row.domain)
        _importance = State(initialValue: row.importance)
        _pinned = State(initialValue: row.pinned)
    }

    var body: some View {
        if model.nativeMemoryCorrectionEnabled, let factId {
            NativeMemoryCorrectionHost(memoryID: factId)
        } else {
            existingEditor
        }
    }

    private var existingEditor: some View {
        AssistantEditor {
            AssistantGroupedSection(title: factId == nil ? "New memory" : "Correct memory") {
              VStack(alignment: .leading, spacing: 24) {
                AssistantField(factId == nil ? "Note" : "Correction") {
                AssistantTextField("Something durable the assistant should remember", text: $content, axis: .vertical)
                    .lineLimit(3...8)
                }
                if factId == nil {
                    AssistantField("Kind") {
                    Picker("Topic", selection: $domain) {
                        ForEach(["identity", "work", "home", "relationships", "preferences", "health", "other"], id: \.self) { value in
                            Text(value.sentenceCaseIdentifier).tag(value)
                        }
                    }
                    .labelsHidden()
#if DEBUG
                    .onChange(of: domain) { _, _ in
                        QAInputDiagnostics.emit(QAInputRecord(
                            form: .memoryEditor,
                            event: .topicSelectionChanged,
                            attemptID: nil,
                            formID: diagnosticFormID
                        ))
                    }
#endif
                    }
                    AssistantField("Importance") {
                    Picker("Importance", selection: $importance) {
                        Text("Very high").tag(5)
                        Text("High").tag(4)
                        Text("Normal").tag(3)
                        Text("Low").tag(2)
                        Text("Minor").tag(1)
                    }
                    .labelsHidden()
                    }
                    Toggle("Keep in profile summary", isOn: $pinned)
                }
              }
            }
        }
        .navigationTitle(factId == nil ? "Add memory" : "Correct memory")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button {
#if DEBUG
                    let attemptID = UUID()
                    QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .memoryCancelEntered, attemptID: attemptID, formID: diagnosticFormID))
                    pendingInputAttemptID = attemptID
                    QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .dismissRequested, attemptID: attemptID, formID: diagnosticFormID))
#endif
                    dismiss()
#if DEBUG
                    QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .dismissReturned, attemptID: attemptID, formID: diagnosticFormID))
#endif
                } label: { Image(systemName: "xmark") }
                .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Cancel")
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: { Image(systemName: "checkmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel(isSaving ? "Saving" : "Save")
                    .disabled(isSaving || content.trimmingCharacters(in: .whitespacesAndNewlines).count < 3)
            }.sharedBackgroundVisibility(.hidden)
        }
#if DEBUG
        .qaInputResponsivenessProbe(form: .memoryEditor, formID: diagnosticFormID)
        .onDisappear {
            QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .viewOnDisappear, attemptID: pendingInputAttemptID, formID: diagnosticFormID))
        }
#endif
    }

    private func save() {
#if DEBUG
        let attemptID = UUID()
        QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .memorySaveEntered, attemptID: attemptID, formID: diagnosticFormID))
#endif
        isSaving = true
        Task {
            let succeeded: Bool
            if let factId {
                succeeded = await model.correctMemory(id: factId, content: content)
            } else {
                succeeded = await model.createMemory(MemoryMutation(
                    content: content,
                    domain: domain,
                    importance: importance,
                    pinned: pinned,
                    subjectContactId: ownerContactId
                ))
            }
#if DEBUG
            QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: succeeded ? .enqueueAccepted : .enqueueNotAccepted, attemptID: attemptID, formID: diagnosticFormID))
#endif
            isSaving = false
            if succeeded {
#if DEBUG
                pendingInputAttemptID = attemptID
                QAInputDiagnostics.emit(QAInputRecord(form: .memoryEditor, event: .dismissRequested, attemptID: attemptID, formID: diagnosticFormID))
#endif
                dismiss()
            }
        }
    }
}

/// Dates are editable where people are read, without a detour through Memory.
struct PersonDatesScreen: View {
    let personId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var editing: PersonOccasion?
    @State private var adding = false
    @State private var birthdayImport: ContactPeopleDestination?
    @State private var anniversaryImport: ContactPeopleDestination?

    var body: some View {
        AssistantEditor {
            if let profile = model.personProfiles[personId] {
                AssistantGroupedSection(title: "Coming up", padded: false) {
                    ForEach(Array(profile.occasions.enumerated()), id: \.element.id) { index, occasion in
                        if index > 0 { AssistantDivider() }
                        Button { editing = occasion } label: {
                            AssistantRow(title: occasion.label.isEmpty ? occasion.kind.sentenceCaseIdentifier : occasion.label,
                                detail: "\(AssistantFormatters.monthSymbols[max(0, min(11, occasion.month - 1))]) \(occasion.day)" + (occasion.year.map { ", \($0)" } ?? ""), showsChevron: true)
                        }.buttonStyle(.plain)
                    }
                    if UUID(uuidString: personId) != nil, profile.contact.id == personId {
                        Button("Import birthday from iPhone Contacts", systemImage: "person.crop.circle.badge.plus") {
                            birthdayImport = .init(contact: profile.contact, connection: model.activityConnectionVersion)
                        }
                        if profile.contact.identityRevision != nil, profile.contact.trust != "owner" {
                            Button("Import anniversary from iPhone Contacts", systemImage: "calendar.badge.plus") {
                                anniversaryImport = .init(contact: profile.contact, connection: model.activityConnectionVersion)
                            }
                        }
                    }
                }
                Button("Add birthday or occasion", systemImage: "calendar.badge.plus") { adding = true }
            } else {
                ProgressView("Loading dates…")
                Button("Try again") { Task { await model.loadPersonProfile(id: personId) } }
            }
        }
        .navigationTitle("Important dates")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button { dismiss() } label: { Image(systemName: "checkmark") }.buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Done") }.sharedBackgroundVisibility(.hidden) }
        .task { await model.loadPersonProfile(id: personId) }
        .sheet(item: $editing) { occasion in
            NavigationStack { OccasionEditor(personId: personId, occasion: occasion) }
        }
        .sheet(item: $birthdayImport) { destination in
            NavigationStack {
                ContactBirthdayImportView(destination: destination.contact, connection: destination.connection)
            }
        }
        .sheet(item: $anniversaryImport) { destination in
            NavigationStack {
                ContactPeopleImportView(kind: .anniversary, destination: destination.contact, connection: destination.connection)
            }
        }
        .sheet(isPresented: $adding) { NavigationStack { OccasionEditor(personId: personId) } }
    }
}
