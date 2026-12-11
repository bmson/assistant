import SwiftUI

struct GoalsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var showingGoalCreator = false
    @State private var editingGoal: GoalRecord?
    @State private var stoppingGoal: GoalDashboardItem?
    @State private var deletingGoal: GoalRecord?
    @State private var goalActionInFlight: String?
    @State private var showingArchived = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                goalFilter
                if showingArchived ? model.archivedGoals == nil : model.overview == nil {
                    AssistantLoadingState(title: "Loading goals…")
                } else if goals.isEmpty {
                    AssistantEmptyState(
                        showingArchived ? "No archived goals" : "No goals yet",
                        systemImage: "scope",
                        description: showingArchived
                            ? "Use More goal actions to return to Current goals."
                            : "Tap Add goal to create one here, or give the assistant an outcome in chat and it can keep moving it forward on a schedule."
                    )
                } else {
                    AssistantGroupedSection(title: showingArchived ? "Archived" : "In progress", padded: false) {
                        ForEach(Array(goals.enumerated()), id: \.element.id) { index, item in
                            if index > 0 { AssistantDivider() }
                            NavigationLink {
                                ScrollView {
                                    goalCard(goals.first(where: { $0.id == item.id }) ?? item).padding(16)
                                }
                                .navigationTitle(item.goal.displayTitle)
                                .assistantSubmenuChrome()
                            } label: {
                                AssistantRow(
                                    title: item.goal.displayTitle,
                                    detail: goalSummary(item),
                                    showsChevron: true
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(16)
            .padding(.bottom, 28)
            .frame(maxWidth: isLandscape ? 760 : .infinity, alignment: .leading)
        }
        .navigationTitle("Goals")
        .assistantSubmenuChrome()
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !showingArchived {
                    Button {
                        showingGoalCreator = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel("Add goal")
                }
                Menu {
                    Button(showingArchived ? "Current goals" : "Archived goals", systemImage: "archivebox") {
                        showingArchived.toggle()
                        if showingArchived { Task { await model.refreshArchivedGoals() } }
                    }
                    if !showingArchived {
                        Button("Archive inactive goals", systemImage: "archivebox") {
                            goalActionInFlight = "archive-inactive"
                            Task {
                                _ = await model.archiveInactiveGoals()
                                goalActionInFlight = nil
                            }
                        }
                    }
                } label: {
                    AssistantToolbarMenuLabel(title: "More goal actions")
                }
            }
            .sharedBackgroundVisibility(.hidden)
        }
        // Navigation back returns to chat; the card-level "Continue in chat"
        // button remains the direct route back into the conversation.
        .refreshable {
            if showingArchived { await model.refreshArchivedGoals() }
            else { await model.refreshAll() }
        }
        .task {
            if showingArchived { await model.refreshArchivedGoals() }
            else if model.overview == nil { await model.refreshOverview() }
        }
        .sheet(isPresented: $showingGoalCreator) {
            NavigationStack { GoalEditor(goal: nil) }
        }
        .sheet(item: $editingGoal) { goal in
            NavigationStack { GoalEditor(goal: goal) }
        }
        .confirmationDialog("Stop this goal?", isPresented: Binding(
            get: { stoppingGoal != nil }, set: { if !$0 { stoppingGoal = nil } }
        ), titleVisibility: .visible, presenting: stoppingGoal) { item in
            Button("Stop goal", role: .destructive) { updateLifecycle(item, action: "status", status: "abandoned") }
        } message: { item in
            Text("Stops future work on “\(item.goal.title)”. Its chat and history are kept.")
        }
        .confirmationDialog("Archive this goal?", isPresented: Binding(
            get: { deletingGoal != nil }, set: { if !$0 { deletingGoal = nil } }
        ), titleVisibility: .visible, presenting: deletingGoal) { goal in
            Button("Archive goal", role: .destructive) {
                goalActionInFlight = goal.id
                Task {
                    _ = await model.deleteGoal(goal)
                    goalActionInFlight = nil
                }
            }
        } message: { _ in
            Text("Archives the goal and keeps its work chat and history.")
        }
    }

    private var goals: [GoalDashboardItem] {
        showingArchived ? model.archivedGoals?.items ?? [] : model.overview?.goals.items ?? []
    }

    private var goalFilter: some View {
        AssistantSegments(
            title: "Goals",
            options: [.init(id: "active", title: "Active"), .init(id: "archived", title: "Archived")],
            selection: Binding(
                get: { showingArchived ? "archived" : "active" },
                set: { value in
                    let archived = value == "archived"
                    guard showingArchived != archived else { return }
                    showingArchived = archived
                    if archived { Task { await model.refreshArchivedGoals() } }
                }
            )
        )
    }

    private func goalSummary(_ item: GoalDashboardItem) -> String? {
        if !item.blockedQuestion.isEmpty { return item.blockedQuestion }
        if item.stalled { return "Review needed" }
        let parts = [item.goal.progress, item.goal.nextAction].filter { !$0.isEmpty }
        return parts.isEmpty ? item.cadenceLabel : parts.joined(separator: " · ")
    }

    private var isLandscape: Bool { verticalSizeClass == .compact }

    private func goalCard(_ item: GoalDashboardItem) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            goalHeader(item)

            if !item.blockedQuestion.isEmpty || item.stalled {
                attentionCallout(item)
            } else if !item.goal.progress.isEmpty || !item.goal.nextAction.isEmpty {
                AssistantDirectionView(progress: item.goal.progress, nextAction: item.goal.nextAction)
            }

            goalCadence(item)

            if let conversationId = item.conversationId {
                Button {
                    goalActionInFlight = item.goal.id
                    Task {
                        _ = await model.openConversation(id: conversationId)
                        goalActionInFlight = nil
                    }
                } label: {
                    Label("Continue in chat", systemImage: "bubble.left")
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true))
                .disabled(goalActionInFlight != nil || model.isSending)
                .accessibilityHint(model.isSending ? "Finish or stop the current reply before switching chats" : "Opens this goal’s work chat")
            }

            if showingArchived {
                Button {
                    goalActionInFlight = item.goal.id
                    Task {
                        _ = await model.restoreGoal(item.goal)
                        goalActionInFlight = nil
                    }
                } label: {
                    if goalActionInFlight == item.goal.id {
                        HStack(spacing: 7) {
                            ProgressView().controlSize(.small)
                            Text("Restoring…")
                        }
                    } else {
                        Label("Restore goal", systemImage: "tray.and.arrow.up")
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                .disabled(goalActionInFlight != nil)
            } else {
                AssistantFlowLayout(spacing: 9) {
                    if item.goal.status == "active" {
                        lifecycleButton(item, title: "Pause", action: "status", status: "paused")
                    } else if item.goal.status == "paused" {
                        lifecycleButton(item, title: "Resume", action: "status", status: "active")
                    } else if item.conversationId == nil {
                        lifecycleButton(item, title: "Start work", action: "start")
                    }

                    Button {
                        editingGoal = item.goal
                    } label: {
                        Label("Edit", systemImage: "pencil")
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                    .disabled(goalActionInFlight != nil)

                    Menu {
                        Button(item.goal.autonomy ? "Require approvals" : "Run autonomously") {
                            updateLifecycle(item, action: "autonomy", enabled: !item.goal.autonomy)
                        }
                        .disabled(item.goal.taintedOrigin)

                        if ["active", "paused"].contains(item.goal.status) {
                            Button("Mark done") {
                                updateLifecycle(item, action: "status", status: "done")
                            }
                        } else {
                            Button("Reactivate") {
                                updateLifecycle(item, action: "status", status: "active")
                            }
                        }

                        Divider()
                        if item.goal.status != "abandoned" {
                            Button("Stop goal", systemImage: "stop", role: .destructive) { stoppingGoal = item }
                        }
                        Button("Archive goal", systemImage: "archivebox", role: .destructive) { deletingGoal = item.goal }
                            .disabled(item.workActive)
                    } label: {
                        Label("More", systemImage: "ellipsis.circle")
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                    .disabled(goalActionInFlight != nil)
                }
                .font(.subheadline.weight(.semibold))
            }
        }
        .assistantCard(in: colorScheme)
        .disabled(item.goal.id.hasPrefix("local:"))
    }

    private func attentionCallout(_ item: GoalDashboardItem) -> some View {
        let source = item.blockedQuestion.isEmpty
            ? "The last session needs review."
            : item.blockedQuestion
        let rendered = inlineMarkdown(source)
        let tint = AssistantTheme.warningInk(for: colorScheme)
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        return HStack(alignment: .top, spacing: 11) {
            Image(systemName: "hand.raised.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 32, height: 32)
                .background(
                    AssistantTheme.warning(for: colorScheme).opacity(0.12),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(item.stalled && item.blockedQuestion.isEmpty ? "Review needed" : "Needs you")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                Text(rendered)
                    .font(.subheadline)
                    .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                    .lineLimit(usesAccessibilityLayout ? nil : 4)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AssistantTheme.warningSurface(for: colorScheme), in: shape)
        .overlay {
            shape.strokeBorder(
                AssistantTheme.warning(for: colorScheme).opacity(colorScheme == .dark ? 0.22 : 0.16),
                lineWidth: 0.8
            )
        }
        .accessibilityElement(children: .combine)
    }

    private func inlineMarkdown(_ source: String) -> AttributedString {
        let compactSource = source
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (try? AttributedString(
            markdown: compactSource,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(compactSource)
    }

    @ViewBuilder
    private func goalHeader(_ item: GoalDashboardItem) -> some View {
        let identity = VStack(alignment: .leading, spacing: 5) {
            Text(item.goal.displayTitle)
                .font(.headline)
                .lineLimit(usesAccessibilityLayout ? nil : 2)
                .fixedSize(horizontal: false, vertical: usesAccessibilityLayout)
                .accessibilityAddTraits(.isHeader)
            if !item.goal.description.isEmpty {
                Text(item.goal.description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(usesAccessibilityLayout ? nil : 2)
            }
        }
        .layoutPriority(1)

        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 10) {
                identity
                StatusPill(status: item.goal.status)
            }
        } else {
            HStack(alignment: .top) {
                identity
                Spacer()
                StatusPill(status: item.goal.status)
            }
        }
    }

    @ViewBuilder
    private func goalCadence(_ item: GoalDashboardItem) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 7) {
                Label(item.cadenceLabel, systemImage: "clock.arrow.circlepath")
                if item.workActive {
                    Label("Working", systemImage: "sparkles")
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        } else {
            HStack {
                Label(item.cadenceLabel, systemImage: "clock.arrow.circlepath")
                if item.workActive {
                    Spacer()
                    Label("Working", systemImage: "sparkles")
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func lifecycleButton(
        _ item: GoalDashboardItem,
        title: String,
        action: String,
        status: String? = nil
    ) -> some View {
        Button(title) { updateLifecycle(item, action: action, status: status) }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
            .disabled(goalActionInFlight != nil)
    }

    private func updateLifecycle(
        _ item: GoalDashboardItem,
        action: String,
        status: String? = nil,
        enabled: Bool? = nil
    ) {
        goalActionInFlight = item.goal.id
        Task {
            _ = await model.updateGoalLifecycle(
                item.goal,
                action: action,
                status: status,
                enabled: enabled
            )
            goalActionInFlight = nil
        }
    }

    private var usesAccessibilityLayout: Bool { dynamicTypeSize.isAccessibilitySize }
}

/// The same small goal form handles creation and edits; a new goal starts its
/// first work session on the server, while an edit only changes its settings.
struct GoalEditor: View {
    let goal: GoalRecord?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var title: String
    @State private var description: String
    @State private var priority: Int
    @State private var targetDate: String
    @State private var progress: String
    @State private var nextAction: String
    @State private var mirrorToPrimary: Bool
    @State private var isSaving = false
#if DEBUG
    @State private var pendingCancelAttemptID: UUID?
    @State private var diagnosticFormID = UUID()
#endif

    init(goal: GoalRecord?) {
        self.goal = goal
        _title = State(initialValue: goal?.title ?? "")
        _description = State(initialValue: goal?.description ?? "")
        _priority = State(initialValue: goal?.priority ?? 3)
        _targetDate = State(initialValue: goal?.targetDate?.prefix(10).description ?? "")
        _progress = State(initialValue: goal?.progress ?? "")
        _nextAction = State(initialValue: goal?.nextAction ?? "")
        _mirrorToPrimary = State(initialValue: goal?.mirrorToPrimary ?? false)
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: "Goal details") {
                VStack(alignment: .leading, spacing: 24) {
                AssistantField("Title") {
                    AssistantTextField("What should the assistant work toward?", text: $title, axis: .vertical)
                        .lineLimit(1...3)
                }
                AssistantField("Description") {
                    AssistantTextField("Context, constraints, definition of done", text: $description, axis: .vertical)
                        .lineLimit(2...5)
                }
                Menu {
                    ForEach(1...5, id: \.self) { value in
                        Button {
                            priority = value
                        } label: {
                            if priority == value {
                                Label(priorityName(value), systemImage: "checkmark")
                            } else {
                                Text(priorityName(value))
                            }
                        }
                        .accessibilityAddTraits(priority == value ? .isSelected : [])
                    }
                } label: {
                    AssistantField("Priority") {
                        Text(priorityTitle)
                            .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Priority")
                .accessibilityValue(priorityTitle)
                AssistantField("Target date") {
                    AssistantTextField("Target date (YYYY-MM-DD)", text: $targetDate)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.numbersAndPunctuation)
                }
                Toggle("Show updates in my main chat", isOn: $mirrorToPrimary)
                }
            }

            AssistantGroupedSection(title: "Current direction") {
                VStack(alignment: .leading, spacing: 24) {
                AssistantField("Latest progress") {
                    AssistantTextField("Latest progress", text: $progress, axis: .vertical)
                        .lineLimit(2...5)
                }
                AssistantField("Next action") {
                    AssistantTextField("Next action", text: $nextAction, axis: .vertical)
                        .lineLimit(2...5)
                }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .assistantSubmenuChrome(showsBack: false)
        .navigationTitle(goal == nil ? "New goal" : "Edit goal")
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button {
#if DEBUG
                    let attemptID = UUID()
                    QAInputDiagnostics.emit(QAInputRecord(form: .goalEditor, event: .goalCancelEntered, attemptID: attemptID, formID: diagnosticFormID))
                    pendingCancelAttemptID = attemptID
                    QAInputDiagnostics.emit(QAInputRecord(form: .goalEditor, event: .dismissRequested, attemptID: attemptID, formID: diagnosticFormID))
#endif
                    dismiss()
#if DEBUG
                    QAInputDiagnostics.emit(QAInputRecord(form: .goalEditor, event: .dismissReturned, attemptID: attemptID, formID: diagnosticFormID))
#endif
                } label: { Image(systemName: "xmark") }
                .buttonStyle(AssistantToolbarButtonStyle())
                .accessibilityLabel("Cancel")
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button {
                    save()
                } label: { Image(systemName: "checkmark") }
                .buttonStyle(AssistantToolbarButtonStyle())
                .accessibilityLabel(isSaving ? "Saving" : (goal == nil ? "Start" : "Save"))
                .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.sharedBackgroundVisibility(.hidden)
        }
#if DEBUG
        .qaInputResponsivenessProbe(form: .goalEditor, formID: diagnosticFormID)
        .onDisappear {
            QAInputDiagnostics.emit(QAInputRecord(
                form: .goalEditor,
                event: .viewOnDisappear,
                attemptID: pendingCancelAttemptID,
                formID: diagnosticFormID
            ))
        }
#endif
    }

    private var priorityTitle: String {
        priorityName(priority)
    }

    private func priorityName(_ value: Int) -> String {
        switch value {
        case 1: "Fast"
        case 2: "Focused"
        case 3: "Normal"
        case 4: "Gentle"
        case 5: "Low"
        default: "Priority \(value)"
        }
    }

    private func save() {
        let mutation = GoalMutation(
            title: title,
            description: description,
            priority: priority,
            targetDate: targetDate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : targetDate,
            progress: progress,
            nextAction: nextAction,
            mirrorToPrimary: mirrorToPrimary
        )
        isSaving = true
        Task {
            let saved: Bool
            if let goal {
                saved = await model.updateGoal(id: goal.id, goal: mutation)
            } else {
                saved = await model.createGoal(mutation)
            }
            isSaving = false
            if saved { dismiss() }
        }
    }
}
