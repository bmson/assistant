import Foundation
import SwiftUI

enum AssistantFileImportError: LocalizedError {
    case tooLarge(limit: Int)
    case timedOut

    var errorDescription: String? {
        switch self {
        case let .tooLarge(limit):
            return "This file is larger than the \(limit / (1024 * 1024)) MB import limit. Nothing was uploaded."
        case .timedOut:
            return "The file provider did not finish reading in time. Nothing was uploaded; try a local copy."
        }
    }
}

/// Coordinates file-provider URLs and reads at most `maxBytes + 1` on a
/// background worker. The extra byte detects a changing or missing size
/// value without ever loading an oversized file into memory.
enum AssistantBoundedFileReader {
    static let defaultLimit = 25 * 1024 * 1024
    private static let chunkSize = 64 * 1024

    static func read(
        from url: URL,
        maxBytes: Int = defaultLimit,
        timeout: Duration = .seconds(45)
    ) async throws -> Data {
        precondition(maxBytes > 0)
        let operation = FileReadOperation()
        let completion = FileReadCompletion()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                completion.install(continuation)
                Task.detached(priority: .userInitiated) {
                    let result = Result {
                        try readCoordinated(url, maxBytes: maxBytes, timeout: timeout, operation: operation)
                    }
                    completion.finish(result)
                }
                let timeoutTask = Task.detached(priority: .utility) {
                    try? await Task.sleep(for: timeout)
                    guard !Task.isCancelled else { return }
                    completion.finish(.failure(AssistantFileImportError.timedOut))
                    operation.cancel()
                }
                completion.install(timeoutTask)
            }
        } onCancel: {
            operation.cancel()
            completion.finish(.failure(CancellationError()))
        }
    }

    private static func readCoordinated(
        _ url: URL,
        maxBytes: Int,
        timeout: Duration,
        operation: FileReadOperation
    ) throws -> Data {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        guard url.startAccessingSecurityScopedResource() else {
            // Local URLs do not require a security scope and return false.
            // The actual coordinated read below remains the authority check.
            return try coordinatedRead(url, maxBytes: maxBytes, deadline: deadline, operation: operation)
        }
        defer { url.stopAccessingSecurityScopedResource() }
        return try coordinatedRead(url, maxBytes: maxBytes, deadline: deadline, operation: operation)
    }

    private static func coordinatedRead(
        _ url: URL,
        maxBytes: Int,
        deadline: ContinuousClock.Instant,
        operation: FileReadOperation
    ) throws -> Data {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        operation.install(coordinator)
        var coordinationError: NSError?
        var result: Result<Data, Error>?
        coordinator.coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { coordinatedURL in
            result = Result {
                if operation.isCancelled { throw CancellationError() }
                if let expectedSize = try? coordinatedURL.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                   expectedSize > maxBytes {
                    throw AssistantFileImportError.tooLarge(limit: maxBytes)
                }
                let handle = try FileHandle(forReadingFrom: coordinatedURL)
                operation.install(handle)
                defer {
                    operation.remove(handle)
                    try? handle.close()
                }

                var data = Data()
                while true {
                    if operation.isCancelled { throw CancellationError() }
                    if ContinuousClock.now >= deadline {
                        throw AssistantFileImportError.timedOut
                    }
                    let remaining = maxBytes + 1 - data.count
                    if remaining <= 0 { throw AssistantFileImportError.tooLarge(limit: maxBytes) }
                    let chunk = try handle.read(upToCount: min(chunkSize, remaining))
                    guard let chunk, !chunk.isEmpty else { break }
                    data.append(chunk)
                    if data.count > maxBytes { throw AssistantFileImportError.tooLarge(limit: maxBytes) }
                }
                return data
            }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }
}

private final class FileReadOperation: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var coordinator: NSFileCoordinator?
    private var handle: FileHandle?

    var isCancelled: Bool { lock.withLock { cancelled } }

    func install(_ coordinator: NSFileCoordinator) {
        let cancelNow = lock.withLock { () -> Bool in
            self.coordinator = coordinator
            return cancelled
        }
        if cancelNow { coordinator.cancel() }
    }

    func install(_ handle: FileHandle) {
        let closeNow = lock.withLock { () -> Bool in
            self.handle = handle
            return cancelled
        }
        if closeNow { try? handle.close() }
    }

    func remove(_ handle: FileHandle) {
        lock.withLock { if self.handle === handle { self.handle = nil } }
    }

    func cancel() {
        let resources = lock.withLock { () -> (NSFileCoordinator?, FileHandle?) in
            cancelled = true
            return (coordinator, handle)
        }
        resources.0?.cancel()
        if let handle = resources.1 { try? handle.close() }
    }
}

private final class FileReadCompletion: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Data, Error>?
    private var result: Result<Data, Error>?
    private var timeoutTask: Task<Void, Never>?

    func install(_ continuation: CheckedContinuation<Data, Error>) {
        let pending = lock.withLock { () -> Result<Data, Error>? in
            self.continuation = continuation
            return result
        }
        if let pending { continuation.resume(with: pending) }
    }

    func install(_ timeoutTask: Task<Void, Never>) {
        let cancelNow = lock.withLock { () -> Bool in
            self.timeoutTask = timeoutTask
            return result != nil
        }
        if cancelNow { timeoutTask.cancel() }
    }

    func finish(_ result: Result<Data, Error>) {
        let values = lock.withLock { () -> (CheckedContinuation<Data, Error>?, Task<Void, Never>?) in
            guard self.result == nil else { return (nil, nil) }
            self.result = result
            return (continuation, timeoutTask)
        }
        values.1?.cancel()
        values.0?.resume(with: result)
    }
}
import UniformTypeIdentifiers

enum WorkspaceArea {
    case chats
    case documents
    case skills
    case capabilities
    case costs
    case anomalies
    case improvements

    var title: String {
        switch self {
        case .chats: "All chats"
        case .documents: "Documents"
        case .skills: "Skills"
        case .capabilities: "Capabilities"
        case .costs: "Costs"
        case .anomalies: "Anomalies"
        case .improvements: "Improvements"
        }
    }

    var icon: String {
        switch self {
        case .chats: "bubble.left.and.bubble.right"
        case .documents: "doc.text"
        case .skills: "lightbulb"
        case .capabilities: "puzzlepiece.extension"
        case .costs: "dollarsign.circle"
        case .anomalies: "exclamationmark.triangle"
        case .improvements: "arrow.triangle.2.circlepath"
        }
    }

    var introduction: String {
        switch self {
        case .chats:
            "Your main thread, active conversations, and the history you have kept."
        case .documents:
            "Files the assistant can search and cite when you ask a question in chat."
        case .skills:
            "Procedures the assistant has learned from completed work and reads as advice before planning."
        case .capabilities:
            "Optional tools installed on this assistant, including anything that still needs setup."
        case .costs:
            "This month’s charges, estimated month-end costs, and assistant usage limits."
        case .anomalies:
            "Unusual approval-policy activity that deserves a closer look before it becomes routine."
        case .improvements:
            "Changes the assistant has proposed from its own reliability and cost reviews."
        }
    }

    var availabilityKeys: [String] {
        switch self {
        case .chats: ["chats"]
        case .skills: ["skills"]
        case .capabilities: ["capabilities"]
        case .costs: ["costs"]
        case .anomalies: ["anomalies"]
        case .improvements: ["improvements"]
        case .documents: []
        }
    }
}

struct WorkspaceAvailabilityNotice: View {
    let title: String

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(title) unavailable")
                    .font(.headline)
                Text("This section could not be loaded. Refresh to try again.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: "exclamationmark.arrow.circlepath")
                .foregroundStyle(.orange)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .combine)
    }
}

struct ImportSourceActionConfirmation: Equatable, Identifiable {
    enum Action: String, Equatable {
        case purgeMemories
        case deleteSource

        var command: String {
            switch self {
            case .purgeMemories: "purge"
            case .deleteSource: "delete"
            }
        }

        var title: String {
            switch self {
            case .purgeMemories: "Purge memories"
            case .deleteSource: "Delete source"
            }
        }

        var confirmationTitle: String {
            switch self {
            case .purgeMemories: "Purge memories from this source?"
            case .deleteSource: "Delete this source?"
            }
        }

        func message(source: String) -> String {
            switch self {
            case .purgeMemories:
                "This removes memories learned from \(source). The import record and source archive are kept."
            case .deleteSource:
                "This removes \(source), its imported memories, and its source file."
            }
        }
    }

    struct Command: Equatable {
        let action: String
        let source: String
    }

    let source: String
    let workspacePath: String
    let updatedAt: String
    let action: Action

    var id: String { "\(action.rawValue):\(source)" }
    var command: Command { .init(action: action.command, source: source) }
    var title: String { action.title }
    var confirmationTitle: String { action.confirmationTitle }
    var message: String { action.message(source: source) }
}

struct ImportSourceActionSelection: Equatable {
    private(set) var pending: ImportSourceActionConfirmation?

    mutating func select(
        _ action: ImportSourceActionConfirmation.Action,
        source: String,
        workspacePath: String,
        updatedAt: String,
        actionsAvailable: Bool
    ) {
        guard actionsAvailable else { return }
        pending = .init(source: source, workspacePath: workspacePath, updatedAt: updatedAt, action: action)
    }

    mutating func cancel() {
        pending = nil
    }

    mutating func confirm(
        actionsAvailable: Bool,
        currentWorkspacePath: String?,
        currentUpdatedAt: String?
    ) -> ImportSourceActionConfirmation.Command? {
        guard let pending else { return nil }
        guard currentWorkspacePath == pending.workspacePath, currentUpdatedAt == pending.updatedAt else {
            self.pending = nil
            return nil
        }
        guard actionsAvailable else { return nil }
        self.pending = nil
        return pending.command
    }
}

enum DocumentListPresentation: Equatable {
    case loaded(count: Int)
    case confirmedEmpty
    case loadablePage
    case reportedButNotLoaded
    case incomplete

    init(_ overview: DocumentsOverview) {
        if !overview.documents.isEmpty {
            self = .loaded(count: overview.documents.count)
        } else if let pagination = overview.pagination, !pagination.isSupported {
            self = .incomplete
        } else if overview.stats.total == 0 && overview.stats.ready == 0 &&
                    overview.stats.pending == 0 && overview.stats.chunks == 0 && overview.hasMore != true &&
                    overview.pagination?.hasMore != true && overview.pagination?.complete != false {
            self = .confirmedEmpty
        } else if overview.pagination?.isSupported == true && overview.pagination?.hasMore == true {
            self = .loadablePage
        } else if overview.stats.total > 0 {
            self = .reportedButNotLoaded
        } else {
            self = .incomplete
        }
    }

    var loadedCount: Int? {
        guard case let .loaded(count) = self else { return nil }
        return count
    }
}

struct WorkspaceView: View {
    let area: WorkspaceArea
#if DEBUG
    var documentLayoutObserver: (@MainActor (String, CGRect) -> Void)? = nil
#endif

    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showingDocumentImporter = false
    @State private var showingBackstoryImporter = false
    @State private var showingSkillCreator = false
    @State private var editingSkill: WorkspaceSkill?
    @State private var expandedSkillIDs: Set<String> = []
    @State private var skillPendingDeletion: WorkspaceSkill?
    @State private var showingCostEditor = false
    @State private var showingIssueReporter = false
    @State private var issueReported = false
    @State private var workspaceActionInFlight: String?
    @State private var importSourceActionSelection = ImportSourceActionSelection()
    @State private var importSourceConfirmationFeedback: String?
    @State private var fileImportTask: Task<Void, Never>?
    @State private var fileImportID: UUID?
    @State private var fileImportStage: String?
    @State private var isLoading = false
    @State private var loadFailed = false
    @State private var improvementReceipt: ImprovementDecisionResult?
    @State private var improvementFailureID: String?
    @State private var improvementFailureDetail: String?
    @State private var recordedImprovementIDs: Set<String> = []
    @State private var repairFailureID: String?
    @State private var repairAcknowledgedRevisions: [String: String] = [:]
    @State private var repairConfirmation: PendingRepairConfirmation?

    private struct PendingRepairConfirmation: Identifiable {
        let issue: WorkspaceRepairIssue
        let action: String

        var id: String { "\(issue.id):\(action)" }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                workspaceIntroduction

                if fileImportStage == "reading" {
                    ProgressView("Checking and reading file…")
                        .accessibilityIdentifier("file-import-reading")
                } else if fileImportStage == "uploading" {
                    ProgressView("Uploading…")
                        .accessibilityIdentifier("file-import-uploading")
                }

                if loadFailed {
                    AssistantLoadFailureState(
                        title: "Couldn’t refresh \(area.title.lowercased())",
                        message: model.workspace == nil ? "Try again to load this workspace." : "Previous information is shown. Refresh before making changes.",
                        retry: { Task { await refresh() } }
                    )
                }

                if area == .documents {
                    documentsContent
                } else if let workspace = model.workspace {
                    workspaceContent(workspace)
                } else if !loadFailed {
                    AssistantLoadingState(title: "Loading \(area.title.lowercased())")
                }
            }
            .padding(16)
            .padding(.bottom, 28)
            .frame(maxWidth: isLandscape ? 760 : .infinity, alignment: .leading)
        }
        .navigationTitle(area.title)
        .assistantSubmenuChrome()
        .toolbarBackground(area == .skills ? .visible : .hidden, for: .navigationBar)
        .toolbarBackground(AssistantTheme.canvas(for: colorScheme), for: .navigationBar)
        .refreshable { await refresh(userInitiated: true) }
        .onDisappear { cancelFileImport() }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await load()
            while area == .improvements && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) }
                catch { return }
                guard !Task.isCancelled else { return }
                await refresh()
            }
        }
        .onChange(of: model.composerDraftScope?.session) { _, _ in
            // The presentation belongs to the authenticated session too.
            improvementReceipt = nil
            improvementFailureID = nil
            improvementFailureDetail = nil
            recordedImprovementIDs = []
            repairFailureID = nil
            repairAcknowledgedRevisions = [:]
            repairConfirmation = nil
            workspaceActionInFlight = nil
            importSourceActionSelection.cancel()
            importSourceConfirmationFeedback = nil
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if area == .documents {
                    Menu {
                        Button("Add document", systemImage: "plus") {
                            showingDocumentImporter = true
                        }
                        Button("Import backstory", systemImage: "tray.and.arrow.down") {
                            showingBackstoryImporter = true
                        }
                    } label: {
                        AssistantToolbarMenuLabel(title: "Document actions")
                    }
                    .disabled(actionsUnavailable)
                } else if area == .skills {
                    Button("Add skill", systemImage: "plus") { showingSkillCreator = true }
                        .buttonStyle(AssistantToolbarButtonStyle())
                        .disabled(actionsUnavailable)
                } else if area == .costs {
                    Button("Edit limits", systemImage: "slider.horizontal.3") {
                        showingCostEditor = true
                    }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .disabled(model.workspace == nil || actionsUnavailable)
                }
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .fileImporter(
            isPresented: $showingDocumentImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: false
        ) { result in
            guard case let .success(urls) = result, let url = urls.first else {
                if case let .failure(error) = result { model.reportError(error) }
                return
            }
            uploadDocument(from: url)
        }
        .fileImporter(
            isPresented: $showingBackstoryImporter,
            allowedContentTypes: [.plainText, .json, .data],
            allowsMultipleSelection: false
        ) { result in
            guard case let .success(urls) = result, let url = urls.first else {
                if case let .failure(error) = result { model.reportError(error) }
                return
            }
            uploadBackstory(from: url)
        }
        .sheet(isPresented: $showingSkillCreator) {
            NavigationStack { SkillEditor(skill: nil) }
        }
        .sheet(isPresented: $showingIssueReporter) {
            NavigationStack {
                IssueReportForm {
                    issueReported = true
                }
            }
        }
        .sheet(item: $editingSkill) { skill in
            NavigationStack { SkillEditor(skill: skill) }
        }
        .confirmationDialog(
            "Delete skill?",
            isPresented: Binding(
                get: { skillPendingDeletion != nil },
                set: { if !$0 { skillPendingDeletion = nil } }
            ),
            titleVisibility: .visible,
            presenting: skillPendingDeletion
        ) { skill in
            Button("Delete skill", role: .destructive) {
                workspaceActionInFlight = skill.id
                Task {
                    _ = await model.deleteSkill(skill)
                    workspaceActionInFlight = nil
                }
            }
        } message: { skill in
            Text("This removes “\(skill.name)” and its usage history.")
        }
        .sheet(isPresented: $showingCostEditor) {
            if model.workspace?.isSectionAvailable("costs") != false,
               let costs = model.workspace?.costs {
                NavigationStack { CostLimitsEditor(costs: costs) }
            }
        }
    }

    private var header: some View {
        Text(area.introduction)
            .font(.subheadline)
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var workspaceIntroduction: some View {
      Group {
        if area == .improvements {
            AssistantGroupedSection(padded: false) {
                header.padding(24)
                AssistantDivider()
                Button {
                    issueReported = false
                    showingIssueReporter = true
                } label: {
                    HStack(spacing: 10) {
                        Label("Report an issue", systemImage: "plus.bubble")
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).accessibilityHidden(true)
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true))
                .disabled(actionsUnavailable)
                .padding(24)
            }
        } else {
        AssistantGroupedSection {
            header
            if area == .documents, let documents = model.overview?.documents,
               let summary = documentCountSummary(documents) {
                AssistantFlowLayout(spacing: 10) {
                    ForEach(summary, id: \.self) { item in
                        Text(item).font(.caption.weight(.medium))
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(summary.joined(separator: ", "))
            }
            if area == .skills, model.workspace?.isSectionAvailable("skills") != false,
               let skills = model.workspace?.skills, !skills.isEmpty {
                skillLibrarySummary(skills, activeCount: skills.filter { !$0.deprecated }.count)
            }
        }
        }
      }
    }

    private var isLandscape: Bool { verticalSizeClass == .compact }
    private var actionsUnavailable: Bool { workspaceActionInFlight != nil || model.workspace == nil }

    @ViewBuilder
    private func loadMoreButton(
        section: WorkspacePageSection,
        pagination: WorkspaceSectionPagination?,
        archived: Bool = false
    ) -> some View {
        if let pagination, pagination.hasMore {
            let key = section == .chats ? "chats-\(archived ? "archived" : "current")" : section.rawValue
            VStack(spacing: 8) {
                Button {
                    Task { _ = await model.loadMoreWorkspace(section, archived: archived) }
                } label: {
                    if model.workspacePagesLoading.contains(key) {
                        ProgressView("Loading more")
                            .frame(maxWidth: .infinity)
                    } else {
                        Label("Load more · \(pagination.loaded) loaded", systemImage: "arrow.down.circle")
                            .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true))
                .disabled(model.workspacePagesLoading.contains(key) || isLoading)
                .accessibilityHint("Loads the next \(pagination.pageSize) items. More items are not loaded until requested.")
                if let message = model.workspacePageErrors[key] {
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } else if pagination.map(\.hasMore) == nil && workspaceSectionCount(section, archived: archived) >= 50 {
            Text("More items may be available, but this server did not provide a supported page cursor.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    private func workspaceSectionCount(_ section: WorkspacePageSection, archived: Bool) -> Int {
        guard let workspace = model.workspace else { return 0 }
        switch section {
        case .chats: return archived ? workspace.chats.archived.count : workspace.chats.current.count
        case .skills: return workspace.skills.count
        case .anomalies: return workspace.anomalies.count
        case .improvements: return workspace.improvements.count
        case .importSources: return workspace.imports?.sources.count ?? 0
        case .importFiles: return workspace.imports?.unstartedFiles.count ?? 0
        }
    }

    @ViewBuilder
    private func workspaceContent(_ workspace: WorkspaceResponse) -> some View {
        if let failedSection = area.availabilityKeys.first(where: { !workspace.isSectionAvailable($0) }) {
            if area == .costs { EstimatedCostOverviewCard() }
            WorkspaceAvailabilityNotice(title: failedSection.capitalized)
                .accessibilityIdentifier("workspace-section-unavailable-\(failedSection)")
        } else {
            workspaceContentAvailable(workspace)
        }
    }

    @ViewBuilder
    private func workspaceContentAvailable(_ workspace: WorkspaceResponse) -> some View {
        switch area {
        case .chats:
            chats(workspace.chats)
        case .skills:
            skills(workspace.skills)
        case .capabilities:
            capabilities(workspace.capabilities)
        case .costs:
            costs(workspace.costs)
        case .anomalies:
            anomalies(workspace.anomalies)
        case .improvements:
            improvements(workspace.improvements, repairs: workspace.repairs)
        case .documents:
            EmptyView()
        }
    }

    private func chats(_ chats: WorkspaceChats) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                sectionHeading("Current chats", count: chats.current.count)
                Spacer()
                Button {
                    guard !actionsUnavailable, !model.isSending else { return }
                    workspaceActionInFlight = "new-chat"
                    Task {
                        _ = await model.createConversation()
                        workspaceActionInFlight = nil
                    }
                } label: {
                    Label("New chat", systemImage: "plus")
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .primary))
                .disabled(actionsUnavailable || model.isSending)
                .accessibilityHint(model.isSending ? "Finish or stop the current reply before opening another chat." : "")
                Menu {
                    Button("Archive inactive chats", systemImage: "archivebox") {
                        workspaceActionInFlight = "archive-inactive"
                        Task {
                            _ = await model.archiveInactiveConversations()
                            workspaceActionInFlight = nil
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
                .disabled(actionsUnavailable)
            }

            if model.isSending {
                Text("Finish or stop the current reply before opening another chat.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if chats.current.isEmpty {
                emptyState("No conversations yet", symbol: "bubble.left")
            } else {
              AssistantGroupedSection(title: "Recent conversations", padded: false) {
                ForEach(Array(chats.current.enumerated()), id: \.element.id) { index, chat in
                    if index > 0 { AssistantDivider() }
                    HStack(spacing: 12) {
                        Button {
                            openChat(chat)
                        } label: {
                            HStack(spacing: 12) {
                                chatIdentity(chat)
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(actionsUnavailable || model.isSending)
                        .accessibilityHint(model.isSending ? "Finish or stop the current reply before opening another chat." : "")
                        Spacer(minLength: 0)
                        if !chat.isPrimary {
                            Menu {
                                Button("Archive", systemImage: "archivebox") {
                                    updateChat(chat, action: "archive")
                                }
                                .disabled(chat.active)
                            } label: {
                                Image(systemName: "ellipsis.circle")
                            }
                            .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
                            .disabled(actionsUnavailable)
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 16)
                    .frame(minHeight: 56)
                }
              }
            }
            loadMoreButton(section: .chats, pagination: model.workspace?.sectionPagination?.chats?.current)

            if !chats.archived.isEmpty || model.workspace?.sectionPagination?.chats?.archived.hasMore == true {
                DisclosureGroup("Archived chats (\(chats.archived.count))") {
                    VStack(spacing: 0) {
                        ForEach(chats.archived) { chat in
                            HStack {
                                Button { openChat(chat) } label: {
                                if usesAccessibilityLayout {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(chat.displayTitle)
                                        Text(relative(chat.updatedAt))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                } else {
                                    HStack {
                                        Text(chat.displayTitle)
                                            .lineLimit(2)
                                            .fixedSize(horizontal: false, vertical: true)
                                        Spacer()
                                        Text(relative(chat.updatedAt))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                }
                                .buttonStyle(.plain)
                                .disabled(actionsUnavailable || model.isSending)
                                .accessibilityHint(model.isSending ? "Finish or stop the current reply before opening another chat." : "")
                                Spacer()
                                Button("Restore", systemImage: "tray.and.arrow.up") {
                                    updateChat(chat, action: "restore")
                                }
                                .labelStyle(.iconOnly)
                                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
                                .disabled(actionsUnavailable)
                            }
                            .padding(.vertical, 10)
                            if chat.id != chats.archived.last?.id { Divider() }
                        }
                    }
                    .padding(.top, 8)
                    loadMoreButton(section: .chats, pagination: model.workspace?.sectionPagination?.chats?.archived, archived: true)
                }
                .font(.subheadline.weight(.semibold))
                .assistantPanel(in: colorScheme)
            }
        }
    }

    private var documentsContent: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let documents = model.overview?.documents {
                let listPresentation = DocumentListPresentation(documents)
                switch listPresentation {
                case .loaded:
                    AssistantGroupedSection(title: "Your documents", padded: false) {
                        ForEach(Array(documents.documents.enumerated()), id: \.element.id) { index, document in
                            if index > 0 { AssistantDivider() }
                            documentCard(document)
                        }
                    }
                case .confirmedEmpty:
                    documentEmptyState
                case .loadablePage:
                    Text("No documents are loaded yet. Load the next page to continue.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                case .reportedButNotLoaded:
                    Text("The server reports saved documents, but none are loaded here yet.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                case .incomplete:
                    Text("The document list is incomplete. Refresh before treating it as empty.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let pagination = documents.pagination, pagination.isSupported, pagination.hasMore {
                    VStack(spacing: 8) {
                        Button {
                            Task { _ = await model.loadMoreDocuments() }
                        } label: {
                            if model.documentPageLoading {
                                ProgressView("Loading more documents")
                                    .frame(maxWidth: .infinity)
                            } else {
                                Label("Load more documents · \(documents.documents.count) loaded", systemImage: "arrow.down.circle")
                                    .frame(maxWidth: .infinity)
                            }
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true))
                        .disabled(model.documentPageLoading || isLoading)
                        .accessibilityHint("Loads the next \(pagination.pageSize) documents. More are not loaded until requested.")
                        if let message = model.documentPageError {
                            Text(message)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                } else if documents.hasMore == true || documents.documents.count < documents.stats.total {
                    Text("More documents may be available, but this server did not provide a supported page cursor.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                if model.workspace?.isSectionAvailable("imports") == false {
                    WorkspaceAvailabilityNotice(title: "Backstory imports")
                } else if let imports = model.workspace?.imports {
                    backstoryImports(imports)
                }
            } else if !loadFailed {
                AssistantLoadingState(title: "Loading documents")
            }
        }
    }

    private func skills(_ skills: [WorkspaceSkill]) -> some View {
        let active = skills
            .filter { !$0.deprecated }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        let retired = skills
            .filter(\.deprecated)
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }

        return VStack(alignment: .leading, spacing: 16) {
            if skills.isEmpty {
                skillEmptyState
            } else {
                if active.isEmpty {
                    compactSkillEmptyState
                } else {
                    AssistantGroupedSection(title: "Your procedures", padded: false) {
                        ForEach(Array(active.enumerated()), id: \.element.id) { index, skill in
                            if index > 0 { AssistantDivider() }
                            skillCard(skill)
                        }
                    }
                }

                if !retired.isEmpty {
                    retiredSkills(retired)
                }
            }
            loadMoreButton(section: .skills, pagination: model.workspace?.sectionPagination?.skills)
        }
    }

    @ViewBuilder
    private func capabilities(_ capabilities: [WorkspaceCapability]?) -> some View {
        if let capabilities {
            let enabledCount = capabilities.filter(\.enabled).count
            let readyCount = capabilities.filter { $0.enabled && $0.ready }.count

            VStack(alignment: .leading, spacing: 14) {
                metricGrid([
                    ("Installed", enabledCount, "puzzlepiece.extension", AssistantTheme.accent(for: colorScheme)),
                    ("Ready", readyCount, "checkmark.circle", AssistantTheme.success(for: colorScheme)),
                    ("Available", capabilities.count, "square.grid.2x2", .secondary),
                ])

                AssistantGroupedSection(title: "Available services", padded: false) {
                ForEach(Array(capabilities.enumerated()), id: \.element.id) { index, capability in
                    if index > 0 { AssistantDivider() }
                    let tint: Color = if !capability.enabled {
                        .secondary
                    } else if capability.ready {
                        AssistantTheme.success(for: colorScheme)
                    } else if capability.status == "unavailable" {
                        .secondary
                    } else {
                        AssistantTheme.warning(for: colorScheme)
                    }

                    HStack(alignment: .top, spacing: 12) {
                        AssistantGlyph(systemName: capability.icon, tint: tint)
                            .accessibilityHidden(true)

                        VStack(alignment: .leading, spacing: 5) {
                            if usesAccessibilityLayout {
                                VStack(alignment: .leading, spacing: 7) {
                                    Text(capability.title)
                                        .font(.headline)
                                    workspaceTag(capability.statusTitle, tint: tint)
                                }
                            } else {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(capability.title)
                                        .font(.headline)
                                    Spacer(minLength: 4)
                                    workspaceTag(capability.statusTitle, tint: tint)
                                }
                            }
                            Text(capability.summary)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            if capability.enabled && !capability.ready {
                                Text(capability.detail.sentenceCaseIdentifier)
                                    .font(.caption)
                                    .foregroundStyle(
                                        capability.status == "unavailable"
                                            ? Color.secondary
                                            : AssistantTheme.warning(for: colorScheme)
                                    )
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(24)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(capability.title), \(capability.statusTitle). \(capability.summary)")
                }
                }
            }
        } else {
            AssistantEmptyState(
                "Capabilities unavailable",
                systemImage: "puzzlepiece.extension",
                description: "Update the assistant server to see installed optional tools."
            )
        }
    }

    private func costs(_ costs: WorkspaceCosts) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if let coverage = costs.billingCoverage {
                billingCoverageSummary(coverage)
            }
            if model.workspace?.isSectionAvailable("billing") == false {
                WorkspaceAvailabilityNotice(title: "Provider billing")
            } else if let billing = costs.billing {
                AssistantGroupedSection {
                    Text("Provider billing").assistantTextStyle(.title).accessibilityAddTraits(.isHeader)
                }
                ForEach(billing) { report in
                    providerBillingCard(report)
                }
            }
            EstimatedCostOverviewCard()
            AssistantGroupedSection(title: "Assistant usage ledger") {
                Text("Includes estimates used for spending limits. These limits do not cap your cloud bill. Ledger costs overlap provider billing and are not added to it.")
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let evidence = costs.byEvidence {
                SpendingBreakdownCard(title: "Cost evidence this month", rows: evidence.map { ($0.label, Optional($0.usd), $0.count) })
            }
            AssistantGroupedSection(title: "Budget status") {
                costMetric("Today", spent: costs.dailySpentUsd, held: costs.heldUsd, limit: costs.dailyLimitUsd)
                AssistantDivider()
                costMetric("This month", spent: costs.monthlySpentUsd, held: costs.heldUsd, limit: costs.monthlyLimitUsd)
                Text("Held amounts are reservation estimates, not confirmed provider charges. Exposure excludes the estimate for any new request.")
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
                if costs.parkedTasks > 0 {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("\(costs.parkedTasks) \(costs.parkedTasks == 1 ? "task waiting" : "tasks waiting") for budget", systemImage: "pause.circle")
                            .assistantTextStyle(.body)
                            .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                        Text("This summary does not identify which limit affected each task.")
                            .assistantTextStyle(.supporting)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let unknown = costs.unknownAttempts, unknown.count > 0 || !unknown.countComplete {
                    VStack(alignment: .leading, spacing: 4) {
                        if !unknown.countComplete && unknown.count == 0 {
                            Text("Unknown outcome coverage unavailable.")
                                .font(.subheadline.weight(.medium))
                        } else {
                            Text("Outstanding unknown outcomes: \(unknown.countComplete ? "\(unknown.count)" : "at least \(unknown.count)")")
                                .font(.subheadline.weight(.medium))
                            if unknown.estimateComplete, let amount = unknown.estimatedUsd, let value = Double(amount) {
                                Text("Retained reservation estimate \(currency(value)). Estimate only, not confirmed spend. Do not add this estimate to spend totals.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            } else {
                                Text("Retained reservation estimate unavailable. Do not add an unknown estimate to spend totals.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                } else if costs.unknownAttempts == nil {
                    Text("Unknown outcome coverage unavailable.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }

            AssistantGroupedSection(title: "Usage this month") {
                Button("Edit assistant limits", systemImage: "slider.horizontal.3") {
                    showingCostEditor = true
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true))
            }
            SpendingBreakdownCard(title: "By source", rows: costs.bySource.map { ($0.source, $0.usd, $0.count) })
            SpendingBreakdownCard(title: "By model", rows: costs.byModel.map { ($0.model, $0.usd, $0.count) })
        }
    }

    private func billingCoverageSummary(_ coverage: WorkspaceBillingCoverage) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if usesAccessibilityLayout {
                Text(coverage.title)
                    .font(.headline)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
            } else {
                Label(coverage.title, systemImage: "exclamationmark.circle")
                    .font(.headline)
            }
            Text(coverage.summary)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let statusSummary = coverage.statusSummary {
                Group {
                    if usesAccessibilityLayout {
                        Text(statusSummary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Label(statusSummary, systemImage: "exclamationmark.triangle")
                    }
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .assistantPanel(in: colorScheme)
            }
            DisclosureGroup("Coverage details") {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(coverage.entries) { entry in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(entry.label)
                                .font(.subheadline.weight(.semibold))
                                .fixedSize(horizontal: false, vertical: true)
                            Text(billingCoverageStateLabel(entry.state))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Text(entry.scope)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            let context = [entry.period, entry.source].compactMap { $0 }.joined(separator: " · ")
                            if !context.isEmpty {
                                Text(context)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Text(entry.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.top, 8)
            }
            .font(.subheadline.weight(.medium))
            Text(coverage.overlapWarning)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .assistantCard(in: colorScheme)
    }

    private func billingCoverageStateLabel(_ state: String) -> String {
        switch state {
        case "partial": "Partial"
        case "included": "Included in provider report"
        case "stale": "Stale"
        case "not_configured": "Setup needed"
        case "unsupported": "No billing feed"
        case "ledger_only": "Ledger only"
        case "not_imported": "Not imported"
        case "overlapping": "Overlaps provider billing"
        default: "Unknown"
        }
    }

    private func providerBillingCard(_ report: WorkspaceProviderBilling) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(report.label)
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            providerBillingStatusAndAmount(report)
            Text([report.scope, report.period, report.periodTimezone.map { "\($0) period" } ?? "period timezone not reported", report.source].joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
            billingFreshnessSummary(report)
            if report.status == "stale" {
                Label("Stale snapshot", systemImage: "clock.badge.exclamationmark")
                    .font(.subheadline)
                    .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
            }
            Text(report.message).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if report.forecast != nil || !report.lines.isEmpty || report.checkedAt != nil || report.fetchedAt != nil || report.latestExportAt != nil || report.latestUsageAt != nil {
                DisclosureGroup("Run rate, service, and timestamp details") {
                    VStack(alignment: .leading, spacing: 12) {
                        billingTimestampLine("Last checked", value: report.checkedAt)
                        billingTimestampLine("Fetched", value: report.fetchedAt)
                        billingTimestampLine("Latest export", value: report.latestExportAt)
                        billingTimestampLine("Latest usage", value: report.latestUsageAt)
                        if let forecast = report.forecast {
                            ForEach(forecast.totals, id: \.currency) { total in
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("Estimated month end")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    Text(total.projected, format: .currency(code: total.currency).precision(.fractionLength(2)))
                                        .font(.title2.weight(.semibold))
                                        .monospacedDigit()
                                    Text("Average per day: \(total.dailyAverage.formatted(.currency(code: total.currency).precision(.fractionLength(2))))")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.vertical, 6)
                            }
                            Text("\(forecast.message) Observed \(forecast.observedDays.formatted()) of \(forecast.daysInMonth.formatted()) days through \(forecast.through).")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else if report.status == "reported" {
                            Text(report.id == "openai-billing" ? "Month-end estimate unavailable: source usage freshness is not reported." : "Month-end estimate needs at least three days of reported usage.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        ForEach(Array(report.lines.enumerated()), id: \.offset) { _, line in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(line.service).font(.subheadline.weight(.medium))
                                Text(line.detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                if let projectId = line.projectId {
                                    Text("Project: \(projectId)").font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
                                }
                                if let apiKeyId = line.apiKeyId {
                                    Text("API key ID: \(apiKeyId)").font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
                                }
                                Text("Currency: \(line.currency)").font(.caption2).foregroundStyle(.secondary)
                                Text("\(report.amountBasis == "provider_reported_cost" ? "Reported cost" : "Cost"): \(line.cost.formatted(.currency(code: line.currency).precision(.fractionLength(2...8))))")
                                    .monospacedDigit()
                                if report.amountBasis == "provider_reported_cost" {
                                    Text("Credits: Not reported").font(.caption).foregroundStyle(.secondary)
                                    Text("Net after credits: Not reported").font(.caption).foregroundStyle(.secondary)
                                } else {
                                    Text("Credits: \(line.credits.formatted(.currency(code: line.currency)))")
                                        .font(.caption).foregroundStyle(.secondary)
                                    Text("Net: \(line.net.formatted(.currency(code: line.currency).precision(.fractionLength(2...8))))")
                                        .font(.subheadline.weight(.medium)).monospacedDigit()
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 4)
                        }
                    }
                    .padding(.top, 8)
                }
                .font(.subheadline.weight(.medium))
            }
            if report.setup != nil || (report.id == "google-cloud" && report.status == "not_configured") {
                if report.id == "google-cloud", report.status == "not_configured" {
                Text("Google Cloud costs are not available in this report. Missing costs are unknown, not zero.")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                Link("Open Google Cloud Billing", destination: URL(string: "https://console.cloud.google.com/billing")!)
                    .font(.subheadline)
                }
                DisclosureGroup(report.setup != nil ? "Review billing setup" : "Export setup steps and guide") {
                    VStack(alignment: .leading, spacing: 8) {
                        if let setup = report.setup {
                            ForEach(Array(setup.steps.enumerated()), id: \.offset) { index, step in
                                Text("\(index + 1). \(step)").font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                        } else {
                        Text("Enable standard usage export in Google Cloud Billing, then connect its BigQuery table and grant this installation read access. Initial data can take hours or days.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        if report.id == "google-cloud" {
                        Link("Export setup guide", destination: URL(string: "https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-setup")!)
                            .font(.subheadline)
                        }
                    }
                    .padding(.top, 8)
                }
                .font(.subheadline.weight(.medium))
            }
        }
        .assistantCard(in: colorScheme)
    }

    @ViewBuilder
    private func billingTimestampLine(_ label: String, value: String?) -> some View {
        if let value, !value.isEmpty {
            Text("\(label): \(value)").font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
        } else {
            Text("\(label): time not reported").font(.caption2).foregroundStyle(.secondary)
        }
    }

    private func billingFreshnessSummary(_ report: WorkspaceProviderBilling) -> some View {
        let checkedSummary: String?
        if let rawCheckedAt = report.checkedAt {
            checkedSummary = billingDate(rawCheckedAt).map {
                "Checked \($0.formatted(date: .abbreviated, time: .shortened)) (local time)"
            } ?? "Checked time unavailable"
        } else {
            checkedSummary = nil
        }
        let sourceTimestamp = report.latestUsageAt.map { ("Latest usage", billingDate($0)) }
            ?? report.latestExportAt.map { ("Latest export", billingDate($0)) }
        let parts = [
            checkedSummary,
            sourceTimestamp.map { source in
                source.1.map { "\(source.0) \($0.formatted(date: .abbreviated, time: .shortened)) (local time)" }
                    ?? "\(source.0) time unavailable"
            }
        ].compactMap { $0 }
        return Text(parts.isEmpty ? "Freshness not reported" : parts.joined(separator: " · "))
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func billingDate(_ value: String) -> Date? {
        value.assistantDate ?? AssistantFormatters.internetDateTime.date(from: value)
    }

    @ViewBuilder
    private func providerBillingStatusAndAmount(_ report: WorkspaceProviderBilling) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 4) {
                providerBillingStatus(report)
                providerBillingAmount(report)
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    providerBillingStatus(report).fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 4)
                    providerBillingAmount(report).fixedSize(horizontal: true, vertical: true)
                }
                VStack(alignment: .leading, spacing: 4) {
                    providerBillingStatus(report)
                    providerBillingAmount(report)
                }
            }
        }
    }

    private func providerBillingStatus(_ report: WorkspaceProviderBilling) -> some View {
        Text(billingProviderStatusLabel(report.status))
            .font(.subheadline.weight(.medium))
            .foregroundStyle(report.status == "stale" ? AssistantTheme.warningInk(for: colorScheme) : Color.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func providerBillingAmount(_ report: WorkspaceProviderBilling) -> some View {
        if report.lines.isEmpty {
            Text(report.includedIn != nil ? "In Google Cloud report" : "No amount reported")
                .font(.title3.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
        } else {
            let currencies = Dictionary(grouping: report.lines, by: \.currency)
            VStack(alignment: .leading, spacing: 2) {
                if report.amountBasis == "provider_reported_cost" {
                    Text("Reported cost").font(.caption).foregroundStyle(.secondary)
                }
                ForEach(currencies.keys.sorted(), id: \.self) { code in
                    let total = currencies[code, default: []].reduce(0) {
                        $0 + (report.amountBasis == "provider_reported_cost" ? $1.cost : $1.net)
                    }
                    let fractionDigits: ClosedRange<Int> =
                        total != 0 && abs(total) < 0.01 ? 2...8 : 2...2
                    Text(total, format: .currency(code: code).precision(.fractionLength(fractionDigits)))
                        .font(.title3.weight(.semibold))
                        .monospacedDigit()
                }
            }
        }
    }

    private func billingProviderStatusLabel(_ status: String) -> String {
        switch status {
        case "reported": "Reported"
        case "included": "Included"
        case "stale": "Stale"
        case "not_configured": "Setup needed"
        case "unsupported": "Unsupported"
        default: "Unavailable"
        }
    }

    private func anomalies(_ anomalies: [WorkspaceAnomaly]) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if anomalies.isEmpty {
                AssistantGroupedSection {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: "tray")
                            .font(.system(size: 20))
                            .frame(width: 24, height: 24)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 6) {
                            Text("No anomalies to show")
                                .assistantTextStyle(.title)
                            Text("The returned list contains no unusual approval-policy activity.")
                                .assistantTextStyle(.supporting)
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            } else {
                AssistantGroupedSection(title: "Needs review", padded: false) {
                ForEach(Array(anomalies.enumerated()), id: \.element.id) { index, anomaly in
                    if index > 0 { AssistantDivider() }
                    VStack(alignment: .leading, spacing: 10) {
                        if usesAccessibilityLayout {
                            VStack(alignment: .leading, spacing: 4) {
                                workspaceTag(
                                    anomaly.kind.sentenceCaseIdentifier,
                                    tint: anomaly.kind == "burst"
                                        ? .red
                                        : AssistantTheme.warning(for: colorScheme)
                                )
                                Text(anomaly.toolName.sentenceCaseIdentifier)
                                    .font(.headline)
                                Text(relative(anomaly.createdAt))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 4) {
                                    workspaceTag(
                                        anomaly.kind.sentenceCaseIdentifier,
                                        tint: anomaly.kind == "burst"
                                            ? .red
                                            : AssistantTheme.warning(for: colorScheme)
                                    )
                                    Text(anomaly.toolName.sentenceCaseIdentifier)
                                        .font(.headline)
                                }
                                Spacer()
                                Text(relative(anomaly.createdAt))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text(anomaly.detail)
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                        Text("Observed \(anomaly.observed)× · expected \(anomaly.expected)× · \(anomaly.citationCount) evidence items")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                        AssistantFlowLayout(spacing: 9) {
                            if anomaly.hasPolicy {
                                Button("Suspend policy", systemImage: "pause.circle") {
                                    updateAnomaly(anomaly, action: "suspend-policy")
                                }
                                .buttonStyle(AssistantActionButtonStyle(kind: .primary))
                            }
                            Button("Dismiss", systemImage: "xmark") {
                                updateAnomaly(anomaly, action: "dismiss")
                            }
                            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                        }
                        .disabled(actionsUnavailable)
                    }
                    .padding(24)
                }
                }
            }
            loadMoreButton(section: .anomalies, pagination: model.workspace?.sectionPagination?.anomalies)
        }
    }

    private func improvements(_ improvements: [WorkspaceImprovement], repairs: WorkspaceRepairs?) -> some View {
        let directlyApplyable = improvements.filter(\.applyable)
        let advisory = improvements.filter { !$0.applyable }

        return VStack(alignment: .leading, spacing: 16) {
            if let receipt = improvementReceipt {
                VStack(alignment: .leading, spacing: 6) {
                    Label(receipt.receiptTitle, systemImage: "checkmark.circle")
                        .font(.subheadline.weight(.semibold))
                    Text(receipt.receiptDetail)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .assistantPanel(in: colorScheme)
                .accessibilityElement(children: .combine)
            }

            if issueReported {
                Label("Issue reported. Follow its progress under Code fixes.", systemImage: "checkmark.circle")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("issue-report-success")
            }
            if model.workspace?.isSectionAvailable("repairs") == false {
                WorkspaceAvailabilityNotice(title: "Code fixes")
            } else if let repairs {
                repairIssues(repairs)
            }

            if improvements.isEmpty {
                improvementEmptyState
            } else {
                improvementReviewSummary(improvements, applyableCount: directlyApplyable.count)

                if !directlyApplyable.isEmpty {
                    AssistantGroupedSection(title: "Model routing proposals", padded: false) {
                        ForEach(Array(directlyApplyable.enumerated()), id: \.element.id) { index, improvement in
                            if index > 0 { AssistantDivider() }
                            improvementCard(improvement)
                        }
                    }
                }

                if !advisory.isEmpty {
                    AssistantGroupedSection(title: "For your review", padded: false) {
                        ForEach(Array(advisory.enumerated()), id: \.element.id) { index, improvement in
                            if index > 0 { AssistantDivider() }
                            improvementCard(improvement)
                        }
                    }
                }
            }
            loadMoreButton(section: .improvements, pagination: model.workspace?.sectionPagination?.improvements)
        }
    }

    private func repairIssues(_ repairs: WorkspaceRepairs) -> some View {
        let active = repairs.issues.filter { !RepairPresentation(status: $0.status).isClosed }
        let closed = repairs.issues.filter { RepairPresentation(status: $0.status).isClosed }
        return VStack(alignment: .leading, spacing: 12) {
            AssistantGroupedSection(title: "Code fixes") {
                Text("\(active.count) active")
                    .assistantTextStyle(.supporting).fontWeight(.semibold)
                Text(repairs.enabled && repairs.configured
                     ? "Investigation is on. Up to \(repairs.dailyLimit) coding attempts per day. Review changes before merging, then confirm the original problem is fixed."
                     : "Automatic coding is not configured yet. Reports are saved for review.")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if active.isEmpty {
                AssistantEmptyState("No active code fixes", systemImage: "wrench.and.screwdriver",
                    description: "Report a problem above, or request a code fix from a proposal.")
            }
            ForEach(active) { issue in
                repairIssueCard(issue, repairs: repairs)
            }
            if !closed.isEmpty {
                DisclosureGroup("Past reports (\(closed.count))") {
                    VStack(spacing: 12) {
                        ForEach(closed) { issue in
                            repairIssueCard(issue, repairs: repairs)
                        }
                    }
                    .padding(.top, 8)
                }
                .font(.subheadline.weight(.semibold))
                .assistantPanel(in: colorScheme)
            }
        }
    }

    private func repairIssueCard(_ issue: WorkspaceRepairIssue, repairs: WorkspaceRepairs) -> some View {
        let presentation = RepairPresentation(status: issue.status, manualRunRequested: issue.manualRunRequested == true, deploymentConfirmed: issue.deploymentConfirmed == true)
        let recordedPullRequest = issue.prUrl.flatMap { rawValue -> URL? in
            guard let url = URL(string: rawValue), url.scheme == "https", url.host == "github.com" else { return nil }
            return url
        }
        let primaryPullRequestReview = issue.status == "pr_open" && recordedPullRequest != nil
        let canRetry = presentation.canRetry && repairs.enabled && repairs.configured && !issue.hasBlockingGitHubPullRequest
        let canRequestManualRun = presentation.canRequestManualRun && repairs.enabled && repairs.configured && !issue.hasBlockingGitHubPullRequest
        let primaryRetry = issue.status == "failed" && !issue.hasRecordedPullRequestArtifact
        let secondaryRetry = canRetry && !primaryRetry
        let waitingForRefresh = repairAcknowledgedRevisions[issue.id] == issue.actionRevision
        return AssistantGroupedSection(padded: false) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(presentation.title)
                        .assistantTextStyle(.supporting).fontWeight(.semibold)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                    Text(issue.title).assistantTextStyle(.title)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if canRequestManualRun || secondaryRetry || presentation.canDismiss {
                    repairActionsMenu(issue, canRequestManualRun: canRequestManualRun,
                                      secondaryRetry: secondaryRetry, canDismiss: presentation.canDismiss,
                                      waitingForRefresh: waitingForRefresh)
                }
            }
            .padding(24)
            AssistantDivider(strong: true)
            VStack(alignment: .leading, spacing: 10) {
                    if workspaceActionInFlight == issue.id {
                        ProgressView("Updating report").font(.caption)
                    }
                    let summary = repairSummary(issue, fallback: presentation.detail)
                    Text(summary.message).font(.subheadline).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if !summary.nextStep.isEmpty {
                        Text(summary.nextStep).font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text("Last recorded update · \(relative(issue.updatedAt))")
                        .font(.caption).foregroundStyle(.secondary)
                    if let position = issue.queuePosition {
                        Text("Queue position: \(position)").font(.caption).foregroundStyle(.secondary)
                    }
                    if let reason = issue.waitingReason {
                        Text(reason).font(.caption).foregroundStyle(.secondary)
                    }
                    if canRequestManualRun {
                        Text("Starting an extra attempt from More is beyond the daily allowance and may incur provider charges.")
                            .font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if repairFailureID == issue.id {
                        AssistantInlineFailure(message: "Couldn’t confirm the current report state. Refresh before trying again.")
                    }
                    if waitingForRefresh {
                        Text("Request saved. Refresh to see the report’s current state.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)

            AssistantDivider()
            VStack(alignment: .leading, spacing: 8) {
                AssistantFlowLayout(spacing: 8) {
                    if let url = recordedPullRequest {
                        Link(primaryPullRequestReview ? "Review recorded pull request" : "Open recorded pull request", destination: url)
                            .font(.subheadline.weight(.semibold))
                            .buttonStyle(primaryPullRequestReview ? AssistantActionButtonStyle(kind: .primary) : AssistantActionButtonStyle(kind: .secondary))
                    }
                    if let link = issue.runUrl, let url = URL(string: link), url.scheme == "https", url.host == "github.com" {
                        Link("View coding run", destination: url).font(.subheadline)
                            .frame(minHeight: 44)
                    }
                    if primaryRetry && canRetry {
                        Button("Retry within daily allowance", systemImage: "arrow.clockwise") {
                            updateRepair(issue, action: "retry")
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .primary))
                        .disabled(actionsUnavailable || waitingForRefresh)
                    }
                    if presentation.canConfirmFixed {
                        AssistantConfirmationButton("Confirm fixed", confirmationTitle: "Is the original problem fixed?", systemImage: "checkmark",
                            kind: .primary, hint: "Confirm after checking the original behavior. Deployment alone does not confirm the fix.") {
                            updateRepair(issue, action: "resolve")
                        }
                        .disabled(actionsUnavailable || waitingForRefresh)
                    }

                }
                repairEvidence(issue)
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .confirmationDialog(
            repairConfirmation?.action == "run_now" ? "Start an extra coding attempt?" : "Dismiss this report?",
            isPresented: Binding(
                get: { repairConfirmation?.issue.id == issue.id },
                set: { if !$0, repairConfirmation?.issue.id == issue.id { repairConfirmation = nil } }
            ),
            titleVisibility: .visible,
            presenting: repairConfirmation?.issue.id == issue.id ? repairConfirmation : nil
        ) { confirmation in
            Button(
                confirmation.action == "run_now" ? "Start extra attempt" : "Dismiss report",
                role: confirmation.action == "dismiss" ? .destructive : nil
            ) {
                repairConfirmation = nil
                updateRepair(confirmation.issue, action: confirmation.action)
            }
            Button("Cancel", role: .cancel) { repairConfirmation = nil }
        } message: { confirmation in
            Text(confirmation.action == "run_now"
                ? "This starts one attempt beyond the automatic daily allowance. Provider usage may be billed."
                : "This removes the report from the active queue. Its recorded history remains available.")
        }
    }

    private func repairActionsMenu(
        _ issue: WorkspaceRepairIssue, canRequestManualRun: Bool, secondaryRetry: Bool,
        canDismiss: Bool, waitingForRefresh: Bool
    ) -> some View {
        Menu {
            if secondaryRetry {
                Button("Retry within daily allowance", systemImage: "arrow.clockwise") {
                    updateRepair(issue, action: "retry")
                }
            }
            if canRequestManualRun {
                Button("Start extra attempt…", systemImage: "play") {
                    repairConfirmation = PendingRepairConfirmation(issue: issue, action: "run_now")
                }
            }
            if canDismiss {
                Button("Dismiss report", systemImage: "xmark", role: .destructive) {
                    repairConfirmation = PendingRepairConfirmation(issue: issue, action: "dismiss")
                }
            }
        } label: {
            AssistantActionMenuLabel(isUpdating: workspaceActionInFlight == issue.id)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("More code-fix actions")
        .accessibilityHint("Opens alternate actions for this report")
        .disabled(actionsUnavailable || waitingForRefresh)
    }

    private func repairSummary(_ issue: WorkspaceRepairIssue, fallback: String) -> (message: String, nextStep: String) {
        if issue.status == "pr_open" {
            if let review = issue.codeReview {
                let result = review.approved ? "approved" : "needs changes"
                return (
                    "Saved independent review: \(result).",
                    "Current pull request state is unverified. Check its revision and checks before merging."
                )
            }
            return (
                "A pull request is recorded.",
                "Current pull request state is unverified. Check its revision and checks before merging."
            )
        }
        if issue.status == "monitoring", issue.deploymentConfirmed == true {
            return (
                "A deployment was observed for the merged revision.",
                "Check the original problem before confirming it is fixed."
            )
        }
        if let outcome = issue.outcome { return (outcome.message, outcome.nextStep) }
        if !issue.lastError.isEmpty { return (issue.lastError, "Review the recorded evidence before taking another action.") }
        return (fallback, "Review the recorded evidence before taking another action.")
    }

    @ViewBuilder
    private func repairEvidence(_ issue: WorkspaceRepairIssue) -> some View {
        DisclosureGroup("Diagnosis and history") {
                VStack(alignment: .leading, spacing: 10) {
                    Text(issue.diagnosis.isEmpty ? issue.summary : issue.diagnosis)
                        .font(.subheadline)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if let review = issue.codeReview {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Saved independent review · \(review.approved ? "approved" : "needs changes")")
                                .font(.caption.weight(.semibold))
                            Text("Commit \(review.commitSha)").font(.caption.monospaced()).textSelection(.enabled)
                            Text("\(review.modelId) · \(relative(review.reviewedAt))")
                                .font(.caption).foregroundStyle(.secondary)
                            Text(review.summary).font(.caption).textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                            Text("This saved review may not describe the current pull request revision.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if let sha = issue.mergeSha, !sha.isEmpty {
                        Text("Merged revision · \(sha)")
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                    }
                    ForEach(Array((issue.history ?? []).enumerated()), id: \.offset) { _, entry in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(RepairPresentation(status: entry.status).title).font(.caption.weight(.semibold))
                            Text(relative(entry.at)).font(.caption).foregroundStyle(.secondary)
                            if !entry.detail.isEmpty {
                                Text(entry.detail).font(.caption).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                .padding(.top, 8)
            }
            .font(.subheadline)
            .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
    }

    private func updateRepair(_ issue: WorkspaceRepairIssue, action: String) {
        guard !actionsUnavailable else {
            repairFailureID = issue.id
            return
        }
        guard repairAcknowledgedRevisions[issue.id] != issue.actionRevision else { return }
        guard let latestRepairs = model.workspace?.repairs,
              let current = latestRepairs.issues.first(where: { $0.id == issue.id }),
              current.actionRevision == issue.actionRevision,
              repairActionIsAllowed(action, issue: current, repairs: latestRepairs)
        else {
            repairFailureID = issue.id
            return
        }
        repairFailureID = nil
        workspaceActionInFlight = current.id
        let session = model.composerDraftScope?.session
        Task {
            let confirmed = await model.updateRepair(current, action: action)
            guard model.composerDraftScope?.session == session else { return }
            if confirmed { repairAcknowledgedRevisions[current.id] = current.actionRevision }
            else { repairFailureID = current.id }
            workspaceActionInFlight = nil
            AccessibilityNotification.Announcement(confirmed ? "Request saved" : "Request couldn’t be confirmed").post()
        }
    }

    private func repairActionIsAllowed(_ action: String, issue: WorkspaceRepairIssue, repairs: WorkspaceRepairs) -> Bool {
        let presentation = RepairPresentation(
            status: issue.status,
            manualRunRequested: issue.manualRunRequested == true,
            deploymentConfirmed: issue.deploymentConfirmed == true
        )
        switch action {
        case "retry": return repairs.enabled && repairs.configured && presentation.canRetry && !issue.hasBlockingGitHubPullRequest
        case "run_now": return repairs.enabled && repairs.configured && presentation.canRequestManualRun && !issue.hasBlockingGitHubPullRequest
        case "dismiss": return presentation.canDismiss
        case "resolve": return presentation.canConfirmFixed
        default: return false
        }
    }

    private var improvementEmptyState: some View {
        VStack(alignment: .leading, spacing: 14) {
            AssistantGlyph(
                systemName: "checkmark.seal",
                tint: AssistantTheme.success(for: colorScheme)
            )
            VStack(alignment: .leading, spacing: 4) {
                Text("All caught up")
                    .font(.headline)
                Text("New proposals will appear after the assistant finds a repeatable way to improve reliability or cost.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Label("Pull down to check again", systemImage: "arrow.down")
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
        }
        .assistantPanel(in: colorScheme)
    }

    private func improvementReviewSummary(
        _ improvements: [WorkspaceImprovement],
        applyableCount: Int
    ) -> some View {
        let evidenceCount = improvements.reduce(0) { $0 + max(0, $1.evidenceCount) }
        return AssistantFlowLayout(spacing: 12) {
            Label("\(improvements.count) open", systemImage: "tray")
            if applyableCount > 0 {
                Text("\(applyableCount) routing \(applyableCount == 1 ? "proposal" : "proposals")")
            }
            if evidenceCount > 0 { Text("\(evidenceCount) evidence signals") }
        }
        .font(.subheadline)
        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
        .accessibilityElement(children: .combine)
    }

    private func improvementCard(_ improvement: WorkspaceImprovement) -> some View {
        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
            improvementCardHeader(improvement)

            if !improvement.rationale.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    CardEyebrow("Why this surfaced")
                    Text(inlineMarkdown(improvement.rationale))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if !improvement.suggestion.isEmpty {
                detailPill(
                    improvement.applyable ? "Proposed routing change" : "Suggested direction",
                    systemImage: improvement.applyable ? "wand.and.stars" : "lightbulb",
                    detail: improvement.suggestion,
                    tint: improvement.applyable
                        ? AssistantTheme.accent(for: colorScheme).opacity(0.09)
                        : AssistantTheme.sunken(for: colorScheme)
                )
            }

            improvementEvidenceLedger(improvement)
            if improvementFailureID == improvement.id {
                AssistantInlineFailure(message: improvementFailureDetail ?? "Couldn’t confirm that decision. Check the proposal and refresh before trying again.")
            }
            if recordedImprovementIDs.contains(improvement.id) {
                Text("Decision saved. Refresh to update the proposal queue.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Divider()
            improvementActions(improvement)
        }
        .padding(24)
    }

    private func improvementCardHeader(_ improvement: WorkspaceImprovement) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if usesAccessibilityLayout {
                AssistantFlowLayout(spacing: 10) {
                    improvementKind(improvement)
                    improvementStatus(improvement)
                }
            } else {
                HStack(spacing: 10) {
                    improvementKind(improvement)
                    Spacer(minLength: 6)
                    improvementStatus(improvement)
                }
            }

            Text(inlineMarkdown(improvement.title))
                .font(.headline)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func improvementKind(_ improvement: WorkspaceImprovement) -> some View {
        Label(
            improvement.kind.sentenceCaseIdentifier,
            systemImage: improvement.applyable ? "wrench.and.screwdriver" : "text.magnifyingglass"
        )
        .font(.caption.weight(.semibold))
        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
    }

    @ViewBuilder
    private func improvementStatus(_ improvement: WorkspaceImprovement) -> some View {
        if workspaceActionInFlight == improvement.id {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Updating")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
        } else if recordedImprovementIDs.contains(improvement.id) {
            workspaceTag("Decision recorded", tint: AssistantTheme.inkMuted(for: colorScheme))
        } else {
            workspaceTag(
                improvement.applyable ? "Proposed routing change" : "Guidance",
                tint: AssistantTheme.inkMuted(for: colorScheme)
            )
        }
    }

    private func improvementEvidenceLedger(_ improvement: WorkspaceImprovement) -> some View {
        let count = max(0, improvement.evidenceCount)

        return AssistantFlowLayout(spacing: 10) {
            Label(
                "\(count) \(count == 1 ? "evidence signal" : "evidence signals")",
                systemImage: "point.3.connected.trianglepath.dotted"
            )
            Label(
                improvement.applyable ? "Direct change" : "Guidance only",
                systemImage: improvement.applyable ? "bolt" : "doc.text"
            )
            Text("Proposed \(relative(improvement.createdAt))")
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(
            AssistantTheme.sunken(for: colorScheme),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
    }

    private var canRequestCodeFix: Bool {
        model.workspace?.repairs?.enabled == true && model.workspace?.repairs?.configured == true
    }

    private func improvementActions(_ improvement: WorkspaceImprovement) -> some View {
        let presentation = ImprovementActionPresentation(applyable: improvement.applyable, canRequestCodeFix: canRequestCodeFix)
        return AssistantFlowLayout(spacing: AssistantTheme.actionSpacing) {
            if improvement.applyable {
                AssistantConfirmationButton(presentation.primaryTitle, confirmationTitle: "Apply this routing change?",
                    systemImage: presentation.primarySymbol, kind: .primary,
                    hint: "Changes live model routing after the server validates the proposal. Review the evidence and expected behavior first.", compact: true) {
                    updateImprovement(improvement, action: presentation.primaryAction)
                }
            } else {
                Button(presentation.primaryTitle, systemImage: presentation.primarySymbol) {
                    updateImprovement(improvement, action: presentation.primaryAction)
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .primary, compact: true))
            }
            if presentation.offersAcknowledgment {
                Button("Mark reviewed", systemImage: "checkmark") {
                    updateImprovement(improvement, action: .apply)
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
                .accessibilityHint("Records that you reviewed the guidance. Does not change code.")
            }
            Button("Dismiss", systemImage: "xmark") {
                updateImprovement(improvement, action: .dismiss)
            }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
        }
        .disabled(actionsUnavailable || recordedImprovementIDs.contains(improvement.id))
    }

    private func documentCard(_ document: DocumentRecord) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            documentHeader(document)
            Text("\(ByteCountFormatter.string(fromByteCount: Int64(document.bytes), countStyle: .file)) · \(document.chunkCount) searchable \(document.chunkCount == 1 ? "passage" : "passages")")
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            if document.status == "ready" {
                AssistantFlowLayout(spacing: 8) {
                    Button {
                        model.returnToChat()
                        model.send("From my documents, tell me about \"\(document.title)\".")
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "bubble.left")
                            Text("Ask about this")
                                .font(.subheadline.weight(.semibold))
                        }
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
                    .disabled(model.isSending)
#if DEBUG
                    .overlay { documentLayoutProbe("action:document.ask:\(document.id)") }
#endif
                    AssistantConfirmationButton("Delete", hint: "Removes the file and its searchable passages.", minimumHeight: 48) {
                        workspaceActionInFlight = document.id
                        _ = await model.deleteDocument(document)
                        workspaceActionInFlight = nil
                    }
                    .disabled(actionsUnavailable)
#if DEBUG
                    .overlay { documentLayoutProbe("action:document.delete:\(document.id)") }
#endif
                }
                .accessibilityHint(
                    model.isSending
                        ? "Finish or stop the current response first"
                        : "Starts a question in chat"
                )
            }
            if document.status == "failed", let error = document.error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
            }
            if document.status != "ready" {
                Button {
                    Task { await refresh() }
                } label: {
                    if isLoading {
                        ProgressView("Refreshing document status")
                    } else {
                        Label("Refresh document status", systemImage: "arrow.clockwise")
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
                .disabled(isLoading || workspaceActionInFlight != nil)
                .accessibilityHint("Checks the saved document status again. It does not upload the file again.")
#if DEBUG
                .overlay { documentLayoutProbe("action:document.refresh-status:\(document.id)") }
#endif
                AssistantConfirmationButton("Delete", hint: "Removes the file and its searchable passages.", minimumHeight: 48) {
                    workspaceActionInFlight = document.id
                    _ = await model.deleteDocument(document)
                    workspaceActionInFlight = nil
                }
                .disabled(actionsUnavailable)
#if DEBUG
                .overlay { documentLayoutProbe("action:document.delete:\(document.id)") }
#endif
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(24)
#if DEBUG
        .overlay { documentLayoutProbe("card:document:\(document.id)") }
#endif
    }

    private func backstoryImports(_ imports: WorkspaceImports) -> some View {
        AssistantGroupedSection(padded: false) {
            backstoryImportHeader(imports)
                .padding(24)
            AssistantDivider(strong: true)
            VStack(alignment: .leading, spacing: 16) {
                if let importSourceConfirmationFeedback {
                    Text(importSourceConfirmationFeedback)
                        .font(.subheadline)
                        .foregroundStyle(AssistantTheme.warning(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("assistant.imports.confirmation-feedback")
                }
                if imports.filesAvailability?.isAvailable == false {
                    WorkspaceAvailabilityNotice(title: "Workspace files")
                }
                ForEach(imports.filesAvailability?.isAvailable == false ? [] : imports.unstartedFiles) { file in
                    Group {
                        if usesAccessibilityLayout {
                            unstartedImportFileRow(file, vertical: true)
                        } else {
                            ViewThatFits(in: .horizontal) {
                                unstartedImportFileRow(file, vertical: false)
                                unstartedImportFileRow(file, vertical: true)
                            }
                        }
                    }
                }
                if let pagination = model.workspace?.sectionPagination?.importFiles {
                    loadMoreButton(section: .importFiles, pagination: pagination)
                }
                if imports.sourceAvailability?.isAvailable == false {
                    WorkspaceAvailabilityNotice(title: "Import history")
                }
                ForEach(Array(imports.sources.enumerated()), id: \.element.id) { index, source in
                    if index > 0 { AssistantDivider() }
                    VStack(alignment: .leading, spacing: 8) {
                        importSourceHeader(source)
                        Text(importSourceProgressLabel(source))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if source.quarantinedNow > 0 {
                            Text("\(source.quarantinedNow) memories are waiting for review.")
                                .font(.caption)
                                .foregroundStyle(AssistantTheme.warning(for: colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let error = source.error, !error.isEmpty {
                            Text(error)
                                .font(.caption)
                                .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        importActions(source)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
    #if DEBUG
                    .overlay { documentLayoutProbe("card:import:\(source.workspacePath)") }
    #endif
                }
                if let pagination = model.workspace?.sectionPagination?.importSources {
                    loadMoreButton(section: .importSources, pagination: pagination)
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .confirmationDialog(
            importSourceActionSelection.pending?.confirmationTitle ?? "Confirm import action",
            isPresented: Binding(
                get: { importSourceActionSelection.pending != nil },
                set: { if !$0 { importSourceActionSelection.cancel() } }
            ),
            titleVisibility: .visible,
            presenting: importSourceActionSelection.pending
        ) { selection in
            Button(selection.title, role: .destructive) {
                let currentSource = currentImportSource(for: selection)
                guard let command = importSourceActionSelection.confirm(
                    actionsAvailable: !actionsUnavailable,
                    currentWorkspacePath: currentSource?.workspacePath,
                    currentUpdatedAt: currentSource?.updatedAt
                ) else {
                    importSourceConfirmationFeedback = workspaceActionInFlight != nil
                        ? "Another update is in progress. Wait, then review this action again."
                        : "This source changed or is unavailable. Refresh and review it again before confirming."
                    importSourceActionSelection.cancel()
                    return
                }
                importSourceConfirmationFeedback = nil
                updateImport(action: command.action, source: command.source)
            }
            Button("Cancel", role: .cancel) {
                importSourceActionSelection.cancel()
            }
        } message: { selection in
            Text(selection.message)
        }
    }

    /// Review decisions stay visible; maintenance actions are intentionally
    /// grouped behind a named, source-specific menu and a separate confirmation.
    private func importActions(_ source: WorkspaceImportSource) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if source.quarantinedNow > 0 {
                AssistantFlowLayout(spacing: 8) {
                    importReviewButtons(source)
                }
            }
            importOverflowMenu(source)
        }
        .disabled(actionsUnavailable)
    }

    @ViewBuilder
    private func importReviewButtons(_ source: WorkspaceImportSource) -> some View {
        Button {
            updateImport(action: "review", source: source.source, verdict: "approve")
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "checkmark")
                Text("Approve all")
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .primary, minimumHeight: 48))
#if DEBUG
        .overlay { documentLayoutProbe("action:import.approve:\(source.workspacePath)") }
#endif
        // Deletes and tombstones every held-back memory at once, so it asks
        // twice — as Reject does for a single memory.
        AssistantConfirmationButton("Reject all", confirmationTitle: "Reject all?", systemImage: "xmark",
            hint: "Deletes every memory this import is holding for review.", minimumHeight: 48) {
            updateImport(action: "review", source: source.source, verdict: "reject")
        }
#if DEBUG
        .overlay { documentLayoutProbe("action:import.reject:\(source.workspacePath)") }
#endif
    }

    private func importOverflowMenu(_ source: WorkspaceImportSource) -> some View {
        Menu {
            Button("Run again") {
                updateImport(
                    action: "start",
                    source: source.source,
                    workspacePath: source.workspacePath
                )
            }
            Button("Purge memories", role: .destructive) {
                importSourceConfirmationFeedback = nil
                importSourceActionSelection.select(
                    .purgeMemories,
                    source: source.source,
                    workspacePath: source.workspacePath,
                    updatedAt: source.updatedAt,
                    actionsAvailable: !actionsUnavailable
                )
            }
            Button("Delete source", role: .destructive) {
                importSourceConfirmationFeedback = nil
                importSourceActionSelection.select(
                    .deleteSource,
                    source: source.source,
                    workspacePath: source.workspacePath,
                    updatedAt: source.updatedAt,
                    actionsAvailable: !actionsUnavailable
                )
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "ellipsis.circle")
                Text("More")
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
#if DEBUG
        .overlay { documentLayoutProbe("action:import.more:\(source.workspacePath)") }
#endif
        .accessibilityLabel("More actions for \(source.source)")
        .accessibilityHint("Run this import again, purge its memories, or delete the source.")
    }

    private func importSourceHeader(_ source: WorkspaceImportSource) -> some View {
        let title = Text(source.source)
            .font(.headline)
            .fixedSize(horizontal: false, vertical: true)

        return Group {
            if usesAccessibilityLayout || horizontalSizeClass == .compact {
                VStack(alignment: .leading, spacing: 8) {
                    title
                    StatusPill(status: source.status)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 8) {
                        title
                        Spacer(minLength: 8)
                        StatusPill(status: source.status)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        title
                        StatusPill(status: source.status)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func currentImportSource(for selection: ImportSourceActionConfirmation) -> WorkspaceImportSource? {
        guard model.workspace?.isSectionAvailable("imports") != false,
              let imports = model.workspace?.imports,
              imports.sourceAvailability?.isAvailable != false,
              let currentSource = imports.sources.first(where: { $0.source == selection.source })
        else {
            return nil
        }
        return currentSource
    }

    private func importSourceProgressLabel(_ source: WorkspaceImportSource) -> String {
        let progress = source.itemsTotal.map { "\(source.itemsProcessed) of \($0) processed" }
            ?? "\(source.itemsProcessed) processed"
        return "\(source.memoriesSaved) saved · \(progress)"
    }

    private func importSourceCountLabel(_ imports: WorkspaceImports) -> String? {
        guard imports.sourceAvailability?.isAvailable != false else { return nil }
        let pagination = model.workspace?.sectionPagination?.importSources
        let loaded = max(pagination?.loaded ?? imports.sources.count, imports.sources.count)
        guard loaded > 0 || pagination?.hasMore == true else { return nil }
        if pagination?.hasMore == true || pagination?.complete == false {
            return "\(loaded) loaded"
        }
        return "\(loaded) sources"
    }

    private func backstoryImportHeader(_ imports: WorkspaceImports) -> some View {
        let count = importSourceCountLabel(imports)
        let heading = countedSectionHeading("Backstory imports", count: count)
        let upload = Button {
            showingBackstoryImporter = true
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "tray.and.arrow.down")
                Text("Upload")
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
        .disabled(actionsUnavailable)
#if DEBUG
        .overlay { documentLayoutProbe("action:import.upload") }
#endif
        .accessibilityHint("Choose a file to import as backstory.")

        return Group {
            if usesAccessibilityLayout || horizontalSizeClass == .compact {
                VStack(alignment: .leading, spacing: 8) {
                    heading
                    upload
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        heading
                        Spacer(minLength: 8)
                        upload
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        heading
                        upload
                    }
                }
            }
        }
    }

    private func countedSectionHeading(_ title: String, count: String?) -> some View {
        let titleView = sectionHeading(title)
        return Group {
            if usesAccessibilityLayout {
                VStack(alignment: .leading, spacing: 6) {
                    titleView.frame(maxWidth: .infinity, alignment: .leading)
                    if let count { sectionCountLabel(count) }
                }
            } else if let count {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        titleView.fixedSize(horizontal: true, vertical: false)
                        sectionCountLabel(count).fixedSize(horizontal: true, vertical: false)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        titleView.frame(maxWidth: .infinity, alignment: .leading)
                        sectionCountLabel(count)
                    }
                }
            } else {
                titleView.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func sectionCountLabel(_ count: String) -> some View {
        Text(count)
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func unstartedImportFileRow(_ file: WorkspaceImportFile, vertical: Bool) -> some View {
        let filename = Text(file.name)
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
        let start = Button("Start") {
            updateImport(
                action: "start",
                source: file.name.replacingOccurrences(
                    of: #"\.[A-Za-z0-9]+$"#,
                    with: "",
                    options: .regularExpression
                ).lowercased(),
                workspacePath: "import/\(file.name)"
            )
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
        .disabled(actionsUnavailable)
#if DEBUG
        .overlay { documentLayoutProbe("action:import.start:\(file.name)") }
#endif

        return Group {
            if vertical {
                VStack(alignment: .leading, spacing: 8) {
                    filename
                    start
                }
            } else {
                HStack(spacing: 8) {
                    filename
                    Spacer(minLength: 8)
                    start
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
#if DEBUG
        .overlay { documentLayoutProbe("card:import-file:\(file.name)") }
#endif
    }

#if DEBUG
    private func documentLayoutProbe(_ name: String) -> some View {
        GeometryReader { geometry in
            Color.clear
                .onAppear { self.documentLayoutObserver?(name, geometry.frame(in: .global)) }
                .onChange(of: geometry.frame(in: .global)) { _, frame in
                    self.documentLayoutObserver?(name, frame)
                }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
#endif

    private func documentCountSummary(_ documents: DocumentsOverview) -> [String]? {
        let stats = documents.stats
        guard stats.total > 0 || stats.ready > 0 || stats.pending > 0 || !documents.documents.isEmpty else {
            return nil
        }
        var summary: [String] = []
        if stats.total > 0 {
            summary.append("\(stats.total) filed")
        } else if !documents.documents.isEmpty {
            summary.append("\(documents.documents.count) loaded")
        }
        if stats.ready > 0 { summary.append("\(stats.ready) ready") }
        if stats.pending > 0 { summary.append("\(stats.pending) reading") }
        return summary
    }

    private var documentEmptyState: some View {
        let icon = Image(systemName: "doc.text")
            .font(.title3)
            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            .accessibilityHidden(true)
        let details = VStack(alignment: .leading, spacing: 5) {
            Text("No documents filed")
                .font(.headline)
            Text("Add a file to give the assistant searchable context for your questions.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                showingDocumentImporter = true
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "plus")
                    Text("Add document")
                }
            }
            .buttonStyle(AssistantActionButtonStyle(kind: .secondary, minimumHeight: 48))
            .disabled(actionsUnavailable)
#if DEBUG
            .overlay { documentLayoutProbe("action:document.add") }
#endif
            .padding(.top, 2)
        }

        return Group {
            if usesAccessibilityLayout {
                details
            } else {
                HStack(alignment: .center, spacing: 12) {
                    icon
                    details
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .assistantCard(in: colorScheme)
#if DEBUG
        .overlay { documentLayoutProbe("card:document.empty") }
#endif
    }

    @ViewBuilder
    private func documentHeader(_ document: DocumentRecord) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center) {
                    documentGlyph(document)
                    Spacer(minLength: 10)
                    StatusPill(status: document.status)
                }
                documentIdentity(document)
            }
        } else {
            HStack(alignment: .top, spacing: 11) {
                documentGlyph(document)
                documentIdentity(document)
                Spacer()
                StatusPill(status: document.status)
            }
        }
    }

    private func documentGlyph(_ document: DocumentRecord) -> some View {
        AssistantGlyph(
            systemName: documentIcon(document.mime),
            tint: AssistantTheme.accent(for: colorScheme),
            sunkenBackground: true
        )
    }

    private func documentIdentity(_ document: DocumentRecord) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(document.title)
                .font(.headline)
                .lineLimit(usesAccessibilityLayout ? nil : 2)
            Text(document.source == "email" ? "Email attachment" : document.source.sentenceCaseIdentifier)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func costMetric(_ title: String, spent: Double, held: Double, limit: Double?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).assistantTextStyle(.title)
            Text("Spent: \(currency(spent))")
                .assistantTextStyle(.body)
            Text("Reservation estimates held: \(currency(held))")
                .assistantTextStyle(.supporting)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            if spent.isFinite && held.isFinite && (spent + held).isFinite {
                Text(limit.map { "Estimated exposure: \(currency(spent + held)) of \(currency($0)) limit" }
                     ?? "Estimated exposure: \(currency(spent + held)) · No cap")
                    .assistantTextStyle(.supporting)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
                if let limit, limit.isFinite, spent + held >= limit {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "clock.badge.exclamationmark").frame(width: 24, height: 24)
                        Text(spent >= limit ? "Spent amount has reached this cap." : "At this cap including reservation estimates.")
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .assistantTextStyle(.supporting).fontWeight(.semibold)
                    .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func inlineMarkdown(_ source: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
        return (try? AttributedString(markdown: source, options: options))
            ?? AttributedString(source)
    }

    @ViewBuilder
    private func metricGrid(_ metrics: [(String, Int, String, Color)]) -> some View {
        LazyVGrid(
            columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: usesAccessibilityLayout ? 1 : min(metrics.count, 3)),
            spacing: 8
        ) {
            metricCards(metrics)
        }
    }

    @ViewBuilder
    private func metricCards(_ metrics: [(String, Int, String, Color)]) -> some View {
        ForEach(Array(metrics.enumerated()), id: \.offset) { _, metric in
            VStack(alignment: .leading, spacing: 5) {
                Image(systemName: metric.2)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(metric.3)
                    .accessibilityHidden(true)
                Text("\(metric.1)")
                    .font(.title3.monospacedDigit().weight(.semibold))
                    .contentTransition(.numericText(value: Double(metric.1)))
                    .animation(
                        reduceMotion ? nil : .snappy(duration: 0.24, extraBounce: 0),
                        value: metric.1
                    )
                Text(metric.0)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(usesAccessibilityLayout ? nil : 1)
                    .minimumScaleFactor(0.85)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .assistantCard(in: colorScheme)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(metric.0), \(metric.1)")
        }
    }

    private func chatIdentity(_ chat: WorkspaceChat) -> some View {
        VStack(alignment: .leading, spacing: usesAccessibilityLayout ? 6 : 3) {
            if usesAccessibilityLayout {
                Text(chat.displayTitle)
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    chatTags(chat)
                }
            } else {
                HStack(spacing: 6) {
                    Text(chat.displayTitle)
                        .font(.headline)
                        .lineLimit(1)
                    chatTags(chat)
                }
            }
            Text("Last active \(relative(chat.updatedAt))")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func chatTags(_ chat: WorkspaceChat) -> some View {
        if chat.isPrimary {
            workspaceTag("Main", tint: AssistantTheme.accent(for: colorScheme))
        }
        if chat.active {
            workspaceTag("Working", tint: AssistantTheme.warning(for: colorScheme))
        }
    }

    private var skillEmptyState: some View {
        VStack(alignment: .leading, spacing: 14) {
            AssistantGlyph(
                systemName: "book.pages",
                tint: AssistantTheme.accent(for: colorScheme)
            )
            VStack(alignment: .leading, spacing: 4) {
                Text("Build a procedure library")
                    .font(.headline)
                Text("Add a repeatable way of working, or let the assistant learn one from completed work.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button("Add your first skill", systemImage: "plus") {
                showingSkillCreator = true
            }
            .buttonStyle(AssistantActionButtonStyle(kind: .primary))
        }
        .assistantPanel(in: colorScheme)
    }

    private var compactSkillEmptyState: some View {
        HStack(alignment: .top, spacing: 12) {
            AssistantGlyph(systemName: "archivebox", tint: .secondary)
            VStack(alignment: .leading, spacing: 3) {
                Text("No active procedures")
                    .font(.subheadline.weight(.semibold))
                Text("Restore one from the retired section or add a new skill.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .assistantPanel(in: colorScheme)
    }

    private func skillLibrarySummary(_ skills: [WorkspaceSkill], activeCount: Int) -> some View {
        let totalRuns = skills.reduce(0) { $0 + max(0, $1.useCount) }
        let successes = skills.reduce(0) { $0 + max(0, $1.successCount) }
        let evaluatedRuns = skills.reduce(0) {
            $0 + max(0, $1.successCount) + max(0, $1.failureCount)
        }
        let successRate = evaluatedRuns > 0
            ? "\(Int((Double(successes) / Double(evaluatedRuns) * 100).rounded()))%"
            : "—"

        return VStack(alignment: .leading, spacing: 10) {
            Text("Your assistant’s playbook")
                .font(.title3.weight(.semibold))
            Text("Repeatable ways of working, ready when they’re needed.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            AssistantFlowLayout(spacing: 14) {
                Label("\(activeCount) active", systemImage: "checkmark.circle")
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                Text("\(totalRuns) uses")
                if evaluatedRuns > 0 {
                    Text("\(successRate) successful")
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            .padding(.top, 2)
        }
    }

    @ViewBuilder
    private func skillSectionHeading(_ title: String, count: Int, font: Font = .headline) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(font)
                countTag(count)
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(font)
                countTag(count)
            }
        }
    }

    private func summaryMetric(_ value: String, label: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value)
                .font(.title3.monospacedDigit().weight(.semibold))
                .foregroundStyle(tint)
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label), \(value)")
    }

    private func skillCard(_ skill: WorkspaceSkill) -> some View {
        VStack(alignment: .leading, spacing: AssistantTheme.cardContentSpacing) {
            HStack(alignment: .top, spacing: 8) {
                skillIdentity(skill)
                Spacer(minLength: 0)
                skillActions(skill)
            }

            DisclosureGroup(isExpanded: Binding(
                get: { expandedSkillIDs.contains(skill.id) },
                set: { expanded in
                    if expanded { expandedSkillIDs.insert(skill.id) }
                    else { expandedSkillIDs.remove(skill.id) }
                }
            )) {
                VStack(alignment: .leading, spacing: 16) {
                    Divider()
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Procedure")
                            .font(.subheadline.weight(.semibold))
                        Text(skill.steps)
                            .font(.subheadline)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !skill.preconditions.isEmpty {
                        skillDetail("Use when", detail: skill.preconditions)
                    }
                    if !skill.gotchas.isEmpty {
                        skillDetail("Watch for", detail: skill.gotchas, warning: true)
                    }
                    Divider()
                    skillUsageLedger(skill)
                }
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    if !skill.preconditions.isEmpty && !expandedSkillIDs.contains(skill.id) {
                        Text(skill.preconditions)
                            .font(.subheadline)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .lineLimit(usesAccessibilityLayout ? nil : 2)
                    }
                    Text(expandedSkillIDs.contains(skill.id) ? "Hide procedure" : "View procedure")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .disclosureGroupStyle(SkillEvidenceDisclosureStyle())
        }
        .padding(24)
    }

    private func skillIdentity(_ skill: WorkspaceSkill) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(skill.name)
                .assistantTextStyle(.title)
                .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
            Label(
                skill.ownerAuthored ? "Written by you" : "Learned from completed work",
                systemImage: skill.ownerAuthored ? "person" : "sparkles"
            )
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func skillDetail(_ title: String, detail: String, warning: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(warning ? AssistantTheme.warning(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
            Text(detail)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func detailPill(
        _ title: String,
        systemImage: String = "arrow.triangle.2.circlepath",
        detail: String,
        tint: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Label(title, systemImage: systemImage)
                .font(.caption2.weight(.bold))
                .foregroundStyle(.secondary)
            Text(detail)
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(tint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func skillUsageLedger(_ skill: WorkspaceSkill) -> some View {
        let evaluatedRuns = max(0, skill.successCount) + max(0, skill.failureCount)
        let rate = evaluatedRuns > 0
            ? Int((Double(max(0, skill.successCount)) / Double(evaluatedRuns) * 100).rounded())
            : nil

        return AssistantFlowLayout(spacing: 10) {
            Label(
                skill.useCount == 0 ? "Not used yet" : "\(skill.useCount) uses",
                systemImage: "arrow.triangle.2.circlepath"
            )
            if let rate {
                Label("\(rate)% successful", systemImage: "checkmark.circle")
                    .foregroundStyle(AssistantTheme.success(for: colorScheme))
            }
            Text("Updated \(relative(skill.updatedAt))")
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func skillActions(_ skill: WorkspaceSkill) -> some View {
        Menu {
            Button("Edit skill", systemImage: "pencil") { editingSkill = skill }
            if skill.deprecated {
                Button("Restore skill", systemImage: "arrow.uturn.backward") {
                    setSkill(skill, deprecated: false)
                }
            } else {
                Button("Retire skill", systemImage: "archivebox") {
                    setSkill(skill, deprecated: true)
                }
            }
            Divider()
            Button("Delete skill", systemImage: "trash", role: .destructive) {
                skillPendingDeletion = skill
            }
        } label: {
            AssistantActionMenuLabel(isUpdating: workspaceActionInFlight == skill.id)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Actions for \(skill.name)")
        .disabled(actionsUnavailable)
    }

    private func retiredSkills(_ skills: [WorkspaceSkill]) -> some View {
        DisclosureGroup {
            VStack(spacing: 0) {
                ForEach(skills) { skill in
                    retiredSkillRow(skill)
                    if skill.id != skills.last?.id { Divider() }
                }
            }
            .padding(.top, 6)
        } label: {
            skillSectionHeading("Retired procedures", count: skills.count, font: .subheadline.weight(.semibold))
        }
        .padding(.horizontal, 2)
        .assistantPanel(in: colorScheme)
    }

    @ViewBuilder
    private func retiredSkillRow(_ skill: WorkspaceSkill) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 10) {
                retiredSkillIdentity(skill)
                retiredSkillActions(skill)
            }
            .padding(.vertical, 10)
        } else {
            HStack(alignment: .center, spacing: 12) {
                retiredSkillIdentity(skill)
                Spacer(minLength: 8)
                retiredSkillActions(skill)
            }
            .padding(.vertical, 10)
        }
    }

    private func retiredSkillIdentity(_ skill: WorkspaceSkill) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(skill.name)
                .font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
            Text("\(skill.useCount) uses · updated \(relative(skill.updatedAt))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
        }
    }

    private func retiredSkillActions(_ skill: WorkspaceSkill) -> some View {
        skillActions(skill)
    }

    private func setSkill(_ skill: WorkspaceSkill, deprecated: Bool) {
        workspaceActionInFlight = skill.id
        Task {
            _ = await model.setSkillDeprecated(skill, deprecated: deprecated)
            workspaceActionInFlight = nil
        }
    }

    @ViewBuilder
    private func sectionHeading(_ title: String, count: Int? = nil) -> some View {
        if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.headline)
                if let count { countTag(count) }
            }
        } else {
            HStack(spacing: 7) {
                Text(title).font(.headline)
                if let count { countTag(count) }
            }
        }
    }

    private func countTag(_ count: Int) -> some View {
        Text("\(count)")
            .font(.caption.monospacedDigit().weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 5)
            .background(AssistantTheme.sunken(for: colorScheme), in: Capsule())
    }

    private func workspaceTag(_ title: String, tint: Color) -> some View {
        Text(title)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 7)
            .padding(.vertical, 6)
            .background(tint.opacity(0.11), in: Capsule())
    }

    private func emptyState(_ title: String, symbol: String) -> some View {
        AssistantEmptyState(title, systemImage: symbol)
    }

    private func documentIcon(_ mime: String) -> String {
        if mime.contains("pdf") { return "doc.richtext" }
        if mime.contains("image") { return "photo" }
        return "doc.text"
    }

    private func currency(_ value: Double) -> String {
        value.formatted(.currency(code: "USD").precision(.fractionLength(value > 0 && value < 0.01 ? 4 : 2)))
    }

    private var usesAccessibilityLayout: Bool { dynamicTypeSize.isAccessibilitySize }

    private func openChat(_ chat: WorkspaceChat) {
        guard !actionsUnavailable, !model.isSending else { return }
        workspaceActionInFlight = chat.id
        Task {
            _ = await model.openConversation(id: chat.id)
            workspaceActionInFlight = nil
        }
    }

    private func updateChat(_ chat: WorkspaceChat, action: String) {
        workspaceActionInFlight = chat.id
        Task {
            _ = await model.updateConversation(chat, action: action)
            workspaceActionInFlight = nil
        }
    }

    private func updateAnomaly(_ anomaly: WorkspaceAnomaly, action: String) {
        workspaceActionInFlight = anomaly.id
        Task {
            _ = await model.updateAnomaly(anomaly, action: action)
            workspaceActionInFlight = nil
        }
    }

    private func updateImprovement(_ improvement: WorkspaceImprovement, action: WorkspaceImprovementAction) {
        guard !actionsUnavailable, !recordedImprovementIDs.contains(improvement.id) else { return }
        improvementFailureID = nil
        improvementFailureDetail = nil
        improvementReceipt = nil
        workspaceActionInFlight = improvement.id
        let session = model.composerDraftScope?.session
        Task {
            let result = await model.updateImprovement(improvement, action: action.rawValue)
            guard model.composerDraftScope?.session == session else { return }
            if let result, result.ok {
                improvementReceipt = result
                recordedImprovementIDs.insert(improvement.id)
                AccessibilityNotification.Announcement(result.receiptTitle).post()
            } else {
                improvementFailureID = improvement.id
                if let detail = result?.detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    improvementFailureDetail = detail
                }
                AccessibilityNotification.Announcement("Decision couldn’t be confirmed").post()
            }
            workspaceActionInFlight = nil
        }
    }

    private func uploadDocument(from url: URL) {
        beginFileImport(url, action: "document-upload") { data in
            let type = UTType(filenameExtension: url.pathExtension)
            return await model.uploadDocument(
                data: data,
                name: url.lastPathComponent,
                title: url.deletingPathExtension().lastPathComponent,
                mime: type?.preferredMIMEType ?? "application/octet-stream"
            )
        }
    }

    private func uploadBackstory(from url: URL) {
        beginFileImport(url, action: "backstory-upload") { data in
            await model.uploadImport(data: data, name: url.lastPathComponent)
        }
    }

    private func beginFileImport(
        _ url: URL,
        action: String,
        upload: @escaping (Data) async -> Bool
    ) {
        cancelFileImport(showStatus: false)
        let requestID = UUID()
        fileImportID = requestID
        fileImportStage = "reading"
        workspaceActionInFlight = action
        fileImportTask = Task { @MainActor in
            do {
                let data = try await AssistantBoundedFileReader.read(from: url)
                guard !Task.isCancelled, fileImportID == requestID else { return }
                fileImportStage = "uploading"
                let confirmed = await upload(data)
                guard fileImportID == requestID else { return }
                if !confirmed {
                    model.errorMessage = "The upload status could not be confirmed. Check the workspace before retrying."
                }
                finishFileImport(requestID)
            } catch {
                guard fileImportID == requestID else { return }
                if !(error is CancellationError) { model.errorMessage = error.localizedDescription }
                finishFileImport(requestID)
            }
        }
    }

    private func finishFileImport(_ requestID: UUID) {
        guard fileImportID == requestID else { return }
        fileImportTask = nil
        fileImportID = nil
        fileImportStage = nil
        workspaceActionInFlight = nil
    }

    private func cancelFileImport(showStatus: Bool = true) {
        guard fileImportID != nil else { return }
        let wasUploading = fileImportStage == "uploading"
        self.fileImportID = nil
        fileImportTask?.cancel()
        fileImportTask = nil
        fileImportStage = nil
        if workspaceActionInFlight == "document-upload" || workspaceActionInFlight == "backstory-upload" {
            workspaceActionInFlight = nil
        }
        if showStatus {
            model.errorMessage = wasUploading
                ? "The screen closed while the upload was running. Its status is unknown; check the workspace before retrying."
                : "The file read was cancelled before upload. Nothing was sent."
        }
    }

    private func updateImport(
        action: String,
        source: String,
        verdict: String? = nil,
        workspacePath: String? = nil
    ) {
        guard !actionsUnavailable else { return }
        workspaceActionInFlight = source
        Task {
            _ = await model.updateImport(
                action: action,
                source: source,
                verdict: verdict,
                workspacePath: workspacePath
            )
            workspaceActionInFlight = nil
        }
    }

    private func load() async {
        if loadFailed || model.workspace == nil || (area == .documents && model.overview == nil) || area == .improvements {
            await refresh()
        }
    }

    private func refresh(userInitiated: Bool = false) async {
        guard !isLoading, workspaceActionInFlight == nil else { return }
        if userInitiated && area == .costs { model.invalidateCostTrackingForUserRefresh() }
        isLoading = true
        let refreshed: Bool
        if area == .documents {
            async let overviewRefresh: Bool = model.refreshOverview()
            async let workspaceRefresh: Bool = model.refreshWorkspace()
            let (_, workspaceLoaded) = await (overviewRefresh, workspaceRefresh)
            refreshed = workspaceLoaded && model.overview?.documents != nil
        } else {
            refreshed = await model.refreshWorkspace()
        }
        isLoading = false
        guard !Task.isCancelled else { return }
        loadFailed = !refreshed
    }
}

/// Preserve every entry and distinguish unavailable amounts from genuine zero
/// spending. Sorting is stable for ties, and ratios never enter invalid geometry.
struct SpendingBreakdown {
    struct Entry: Identifiable {
        let id: Int
        let label: String
        let amount: Double?
        let count: Int

        var amountLabel: String {
            guard let amount else { return "Unavailable" }
            if amount > 0 && amount < 0.000001 { return "< $0.000001" }
            return amount.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))
        }
    }
    let entries: [Entry]
    let maximum: Double

    init(rows: [(String, String?, Int)]) {
        entries = rows.enumerated().map { index, row in
            let parsed = row.1.flatMap(Double.init)
            let amount = parsed.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
            return Entry(id: index, label: row.0, amount: amount, count: max(0, row.2))
        }.sorted {
            let left = $0.amount ?? -1, right = $1.amount ?? -1
            return left == right ? $0.id < $1.id : left > right
        }
        maximum = entries.compactMap(\.amount).max() ?? 0
    }

    func fraction(for entry: Entry) -> Double {
        guard maximum > 0, let amount = entry.amount else { return 0 }
        return min(1, max(0, amount / maximum))
    }
}

struct SpendingBreakdownCard: View {
    let title: String
    let rows: [(String, String?, Int)]
    @State var showingAll = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let breakdown = SpendingBreakdown(rows: rows)
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                if !rows.isEmpty {
                    Text("Largest reported spend first").font(.caption).foregroundStyle(.secondary)
                }
            }
            if rows.isEmpty {
                Text("No breakdown entries are available.").font(.subheadline).foregroundStyle(.secondary)
            } else {
                ForEach(breakdown.entries.prefix(5)) { entry in
                    spendingRow(entry, fraction: breakdown.fraction(for: entry))
                }
                if breakdown.entries.count > 5 {
                    DisclosureGroup("\(breakdown.entries.count - 5) more entries", isExpanded: $showingAll) {
                        VStack(alignment: .leading, spacing: 16) {
                            ForEach(breakdown.entries.dropFirst(5)) { entry in
                                spendingRow(entry, fraction: breakdown.fraction(for: entry))
                            }
                        }
                    }
                    .font(.subheadline)
                    .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
                }
            }
        }
        .assistantCard(in: colorScheme)
    }

    private func spendingRow(_ entry: SpendingBreakdown.Entry, fraction: Double) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) {
                    Text(entry.label).font(.subheadline.weight(.medium))
                    Text(entry.amountLabel).font(.subheadline.monospacedDigit())
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(entry.label).font(.subheadline.weight(.medium))
                            .fixedSize(horizontal: true, vertical: true)
                        Spacer(minLength: 4)
                        Text(entry.amountLabel).font(.subheadline.monospacedDigit())
                            .fixedSize(horizontal: true, vertical: true)
                            .layoutPriority(1)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(entry.label).font(.subheadline.weight(.medium))
                            .fixedSize(horizontal: false, vertical: true)
                        Text(entry.amountLabel).font(.subheadline.monospacedDigit())
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            Text("\(entry.count) usage \(entry.count == 1 ? "entry" : "entries")")
                .font(.caption).foregroundStyle(.secondary)
            if entry.amount != nil {
                GeometryReader { geometry in
                    Capsule().fill(AssistantTheme.sunken(for: colorScheme))
                        .overlay(alignment: .leading) {
                            Capsule().fill(AssistantTheme.accent(for: colorScheme))
                                .frame(width: geometry.size.width * fraction)
                        }
                }
                .frame(height: 5)
                .accessibilityHidden(true)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}

private struct SkillEvidenceDisclosureStyle: DisclosureGroupStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(AssistantMotion.response(reduceMotion: reduceMotion)) {
                    configuration.isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    configuration.label.fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .semibold))
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                        .frame(width: 44, height: 44)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
            if configuration.isExpanded {
                configuration.content.padding(.top, 8).transition(.opacity)
            }
        }
    }
}

private struct SkillEditor: View {
    let skill: WorkspaceSkill?

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var preconditions: String
    @State private var steps: String
    @State private var gotchas: String
    @State private var isSaving = false
    @State private var saveFailed = false
    @FocusState private var focusedField: SkillEditorField?

    init(skill: WorkspaceSkill?) {
        self.skill = skill
        _name = State(initialValue: skill?.name ?? "")
        _preconditions = State(initialValue: skill?.preconditions ?? "")
        _steps = State(initialValue: skill?.steps ?? "")
        _gotchas = State(initialValue: skill?.gotchas ?? "")
    }

    var body: some View {
        AssistantEditor {
          AssistantGroupedSection(title: skill == nil ? "New skill" : "Edit skill") {
            VStack(alignment: .leading, spacing: 24) {
            AssistantField("Name") {
                AssistantTextField("e.g. Prepare a project brief", text: $name)
                    .textInputAutocapitalization(.words)
                    .submitLabel(.next)
                    .focused($focusedField, equals: .name)
                    .onSubmit { focusedField = .preconditions }
            }
            Text("Use a short name that describes the repeatable outcome.").font(.footnote).foregroundStyle(.secondary)

            AssistantField("Use when") {
                AssistantTextField(
                    "Describe the situation that should trigger this procedure.",
                    text: $preconditions,
                    axis: .vertical
                )
                .lineLimit(3...7)
                .focused($focusedField, equals: .preconditions)
            }
            Text("Optional. This helps the assistant choose the skill at the right moment.").font(.footnote).foregroundStyle(.secondary)

            AssistantField("Procedure") {
                AssistantTextField(
                    "Write the procedure in the order it should be followed.",
                    text: $steps,
                    axis: .vertical
                )
                .lineLimit(5...12)
                .focused($focusedField, equals: .steps)
            }
            Text("Required. Keep decisions and checkpoints explicit.").font(.footnote).foregroundStyle(.secondary)

            AssistantField("Watch for") {
                AssistantTextField(
                    "Add failure modes, exceptions, or checks worth remembering.",
                    text: $gotchas,
                    axis: .vertical
                )
                .lineLimit(3...8)
                .focused($focusedField, equals: .gotchas)
            }
            Text("Optional. Name the edge cases that make this procedure safer.").font(.footnote).foregroundStyle(.secondary)
            }
          }
            if saveFailed {
                AssistantInlineFailure(message: "Couldn’t save this skill. Your entries are kept; try again.")
            }
        }
        .disabled(isSaving)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(skill == nil ? "New skill" : "Edit skill")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(isSaving)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Cancel").disabled(isSaving)
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: {
                    if isSaving {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("Saving skill")
                    } else {
                        Image(systemName: "checkmark")
                    }
                }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel(isSaving ? "Saving skill" : (skill == nil ? "Add" : "Save"))
                    .disabled(
                        isSaving
                            || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || steps.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    )
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func save() {
        guard !isSaving else { return }
        isSaving = true
        saveFailed = false
        Task {
            let saved = await model.saveSkill(
                id: skill?.id,
                mutation: .init(
                    name: name,
                    preconditions: preconditions,
                    steps: steps,
                    gotchas: gotchas
                )
            )
            isSaving = false
            saveFailed = !saved
            if saved { dismiss() }
        }
    }
}

private enum SkillEditorField: Hashable {
    case name
    case preconditions
    case steps
    case gotchas
}

private struct CostLimitsEditor: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var taskDefault: String
    @State private var daily: String
    @State private var monthly: String
    @State private var isSaving = false
    @State private var saveFailed = false

    init(costs: WorkspaceCosts) {
        _taskDefault = State(initialValue: costs.taskDefaultLimit ?? "")
        _daily = State(initialValue: costs.dailyLimitUsd.map { String($0) } ?? "")
        _monthly = State(initialValue: costs.monthlyLimitUsd.map { String($0) } ?? "")
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: "Assistant limits") {
              VStack(alignment: .leading, spacing: 24) {
                AssistantField("Default task limit (USD)") {
                    AssistantTextField("Default task limit", text: $taskDefault)
                        .keyboardType(.decimalPad)
                }
                AssistantField("Daily limit (USD)") {
                    AssistantTextField("Daily limit", text: $daily)
                        .keyboardType(.decimalPad)
                }
                AssistantField("Monthly limit (USD)") {
                    AssistantTextField("Monthly limit", text: $monthly)
                        .keyboardType(.decimalPad)
                }
                Text("These limits pause assistant work using its usage ledger. They do not cap Google Cloud billing or stop hosting and storage charges. Limits must be between $0.01 and $10,000. Blank fields keep their current value.")
                    .font(.footnote).foregroundStyle(.secondary)
              }
            }
            if saveFailed {
                AssistantInlineFailure(message: "Couldn’t save these limits. Check the amounts and try again; your entries are kept.")
            }
        }
        .disabled(isSaving)
        .navigationTitle("Assistant limits")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(isSaving)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Cancel").disabled(isSaving)
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: { Image(systemName: "checkmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel(isSaving ? "Saving" : "Save")
                    .disabled(isSaving)
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func save() {
        guard !isSaving else { return }
        isSaving = true
        saveFailed = false
        Task {
            let saved = await model.updateCostLimits(
                .init(taskDefault: taskDefault, daily: daily, monthly: monthly)
            )
            isSaving = false
            saveFailed = !saved
            if saved { dismiss() }
        }
    }
}

private struct IssueReportForm: View {
    let onReported: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var sourceTaskId: String?
    @State private var happened = ""
    @State private var expected = ""
    @State private var submitting = false
    @State private var submissionError: String?
#if DEBUG
    @State private var pendingInputAttemptID: UUID?
    @State private var diagnosticFormID = UUID()
#endif

    private var cleanTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var cleanHappened: String { happened.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var cleanExpected: String { expected.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var summary: String {
        "What happened:\n\(cleanHappened)\n\nWhat I expected:\n\(cleanExpected)"
    }
    private var canSubmit: Bool {
        (3...200).contains(cleanTitle.count) && cleanHappened.count >= 5 &&
        cleanExpected.count >= 5 && summary.count <= 3000 && !submitting
    }

    var body: some View {
        AssistantEditor {
          AssistantGroupedSection(title: "Report an issue") {
            VStack(alignment: .leading, spacing: 24) {
              AssistantField("Short title") {
                AssistantTextField("Short title", text: $title)
                    .accessibilityIdentifier("issue-report-title")
              }
                Text("\(cleanTitle.count)/200 characters")
                    .font(.caption).foregroundStyle(.secondary)
              AssistantField("What happened") {
                AssistantTextField("Describe the steps and what went wrong", text: $happened, axis: .vertical)
                    .lineLimit(4...8)
                    .accessibilityLabel("What happened")
                    .accessibilityIdentifier("issue-report-happened")
              }
              AssistantField("What you expected") {
                AssistantTextField("Describe what should have happened", text: $expected, axis: .vertical)
                    .lineLimit(3...6)
                    .accessibilityLabel("What you expected")
                    .accessibilityIdentifier("issue-report-expected")
              }
                Text("Include steps we can reproduce. Avoid passwords, API keys, and private information. Details must fit within 3,000 characters.")
                    .font(.footnote).foregroundStyle(.secondary)
              AssistantField("Related activity") {
                Picker("Related activity", selection: $sourceTaskId) {
                    Text("None selected").tag(String?.none)
                    ForEach(model.overview?.activity.items.filter {
                        !$0.type.hasPrefix("self.")
                    } ?? []) { task in
                        Text(task.title ?? task.type).tag(Optional(task.id))
                    }
                }
                .labelsHidden()
                .accessibilityIdentifier("issue-report-related-task")
#if DEBUG
                .onChange(of: sourceTaskId) { _, _ in
                    QAInputDiagnostics.emit(QAInputRecord(
                        form: .issueReport,
                        event: .relatedActivitySelectionChanged,
                        attemptID: nil,
                        formID: diagnosticFormID
                    ))
                }
#endif
              }
                Text("Select the task that went wrong to include its diagnostic history. Personal content stays out of the coding brief.")
                    .font(.footnote).foregroundStyle(.secondary)
                Text("The assistant will investigate. If it finds a code defect, it can prepare a fix for you to review.")
                    .font(.subheadline).foregroundStyle(.secondary)
                if summary.count > 3000 {
                    Text("Please shorten the details to 3,000 characters.").foregroundStyle(.red)
                }
                if let submissionError {
                    Text(submissionError).foregroundStyle(.red)
                        .accessibilityIdentifier("issue-report-error")
                }
                Button {
                    submit()
                } label: {
                    HStack {
                        if submitting { ProgressView() }
                        Text(submitting ? "Submitting…" : "Submit issue")
                    }
                }
                .disabled(!canSubmit)
                .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true))
                .accessibilityIdentifier("issue-report-submit")
            }
          }
        }
        .disabled(submitting)
        .navigationTitle("Report an issue")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button {
#if DEBUG
                    let attemptID = UUID()
                    QAInputDiagnostics.emit(QAInputRecord(form: .issueReport, event: .issueCancelEntered, attemptID: attemptID, formID: diagnosticFormID))
                    pendingInputAttemptID = attemptID
                    QAInputDiagnostics.emit(QAInputRecord(form: .issueReport, event: .dismissRequested, attemptID: attemptID, formID: diagnosticFormID))
#endif
                    dismiss()
#if DEBUG
                    QAInputDiagnostics.emit(QAInputRecord(form: .issueReport, event: .dismissReturned, attemptID: attemptID, formID: diagnosticFormID))
#endif
                } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle()).accessibilityLabel("Cancel").disabled(submitting)
            }.sharedBackgroundVisibility(.hidden)
        }
        .interactiveDismissDisabled(submitting)
#if DEBUG
        .qaInputResponsivenessProbe(form: .issueReport, formID: diagnosticFormID)
        .onDisappear {
            QAInputDiagnostics.emit(QAInputRecord(form: .issueReport, event: .viewOnDisappear, attemptID: pendingInputAttemptID, formID: diagnosticFormID))
        }
#endif
    }

    private func submit() {
        guard canSubmit else { return }
        submitting = true
        submissionError = nil
        Task {
            let saved = await model.reportRepair(title: cleanTitle, summary: summary, sourceTaskId: sourceTaskId)
            submitting = false
            if saved {
                onReported()
                dismiss()
            } else {
                submissionError = model.errorMessage ?? "Could not submit the issue. Please try again."
            }
        }
    }
}

#if DEBUG
extension WorkspaceView {
    @MainActor static func visualReviewScreen(_ name: String, workspace: WorkspaceResponse) -> AnyView? {
        switch name {
        case "new-skill": return AnyView(SkillEditor(skill: nil))
        case "edit-skill": return AnyView(SkillEditor(skill: workspace.skills.first))
        case "cost-limits": return AnyView(CostLimitsEditor(costs: workspace.costs))
        case "report-issue": return AnyView(IssueReportForm(onReported: {}))
        default: return nil
        }
    }
}
#endif
