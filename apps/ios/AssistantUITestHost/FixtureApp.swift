#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import SwiftUI
import Foundation
import OSLog

private struct FixtureArguments {
    let scene: String
    let nonce: String
    let theme: ColorScheme
    let textSize: DynamicTypeSize
    var isCalendar: Bool { scene == "calendar-recovery" || scene == "calendar-race" }
    init?(_ args: [String]) {
        guard args.count == 8 else { return nil }
        var values: [String: String] = [:]
        let allowed: Set<String> = ["--fixture-case", "--fixture-theme", "--fixture-text-size", "--fixture-nonce"]
        for index in stride(from: 0, to: args.count, by: 2) {
            let key = args[index]
            guard allowed.contains(key), values[key] == nil else { return nil }
            values[key] = args[index + 1]
        }
        let scenes = ["approvals", "email-review", "email-compose", "email-talk", "email-compose-rewrite", "email-talk-rewrite", "email-ambiguous", "email-ambiguous-rewrite", "email-recipient", "proactive", "pulse-mail", "invoice-snooze", "morning-commitment", "household-calendar", "household-sharing", "household-rota", "calendar-recovery", "calendar-race",
                      "noticing-healthy", "noticing-attention", "noticing-unavailable", "noticing-cap", "school-rhythm", "school-rhythm-screen",
                      "phone-health", "phone-health-late", "phone-health-window-only", "phone-health-render-settings",
                      "phone-health-render-early", "phone-health-render-late", "commitments", "reschedule", "reschedule-reopen", "derived-health", "derived-health-replay",
                      "calendar-support", "saved-card-clock", "saved-card-inventory"]
        guard let scene = values["--fixture-case"], scenes.contains(scene),
              let theme = values["--fixture-theme"], ["light", "dark"].contains(theme),
              let text = values["--fixture-text-size"], ["default", "AX1", "AX5"].contains(text),
              let nonce = values["--fixture-nonce"],
              nonce.range(of: "^[A-Za-z0-9_-]{1,48}$", options: .regularExpression) != nil else { return nil }
        self.scene = scene; self.nonce = nonce
        self.theme = theme == "dark" ? .dark : .light
        self.textSize = text == "AX5" ? .accessibility5 : text == "AX1" ? .accessibility1 : .large
    }
}

@main
struct AssistantFixtureApp: App {
    var body: some Scene {
        WindowGroup {
            if let args = FixtureArguments(Array(ProcessInfo.processInfo.arguments.dropFirst())) {
                FixtureRoot(arguments: args)
            } else {
                Text("fixture.error").accessibilityIdentifier("fixture.error")
            }
        }
    }
}

private struct SavedCardReopenFixtureView: View {
    let model: AppModel
    let invoice: Bool
    @State private var presentation = 0
    @State private var failed = false

    var body: some View {
        VStack {
            Button(invoice ? "Reopen saved invoice" : "Reopen saved briefing") {
                Task {
                    guard let conversation = model.conversationId,
                          await model.openConversation(id: conversation) else { failed = true; return }
                    presentation += 1
                }
            }
            if invoice {
                Button("Advance fixture clock") { FixtureTransport.state.expireInvoice() }
            }
            Text(String(presentation)).font(.caption2)
                .accessibilityIdentifier(invoice ? "fixture.invoice.reopens" : "fixture.morning-commitment.reopens")
            if failed {
                Text("fixture.error").accessibilityIdentifier("fixture.error")
            }
            ScrollView {
                ForEach(model.messages) { message in
                    MessageBubble(message: message, userPrompt: nil, isStreaming: false,
                        openApprovals: {}, runForReal: nil, retry: nil, decideApproval: nil)
                        .padding(.horizontal, 16)
                }
            }
            .id(presentation)
            .environment(model)
        }
    }
}

/// One saved message at a time keeps a neighboring card's button out of the measurement.
private struct SavedCardInventoryView: View {
    let model: AppModel
    @State private var page = 0

    var body: some View {
        VStack {
            Button("Next example") { page += 1 }
                .disabled(page >= model.messages.count - 1)
            if let message = model.messages.first(where: { $0.id == "inventory-\(page)" }) {
                ScrollView {
                    MessageBubble(message: message, userPrompt: nil, isStreaming: false,
                        openApprovals: {}, runForReal: nil, retry: nil, decideApproval: nil)
                        .padding(.horizontal, 16)
                }
                .id(message.id)
                .environment(model)
                .accessibilityIdentifier("fixture.inventory.\(page)")
            } else {
                Text("fixture.error").accessibilityIdentifier("fixture.error")
            }
        }
    }
}

private struct SavedCardClockFixture: View {
    @Environment(AppModel.self) private var model
    @State private var page = Page.generated

    private enum Page: String, CaseIterable {
        case generated = "Generated"
        case status = "Status"
        case resource = "Resource"
    }

    private static let beforeMidnight = "2026-11-26T07:45:00Z"
    private static let afterMidnight = "2026-11-26T08:15:00Z"

    var body: some View {
        VStack {
            Text(model.bootstrap?.conversation.agentTimezone ?? "Unavailable")
                .accessibilityIdentifier("fixture.clock.owner")
            Text(NSTimeZone.default.identifier)
                .accessibilityIdentifier("fixture.clock.device")
            HStack(spacing: 16) {
                ForEach(Page.allCases, id: \.self) { item in
                    Button(item.rawValue) { page = item }
                }
            }
            .buttonStyle(.bordered)
            ScrollView {
                MessageBubble(message: message, userPrompt: nil, isStreaming: false,
                    openApprovals: {}, runForReal: nil, retry: nil, decideApproval: nil)
                    .padding(.horizontal, 16)
            }
            .id(page)
        }
    }

    private var message: ChatMessage {
        let data: [String: JSONValue] = switch page {
        case .generated:
            [
                "kind": .string("generated-card"), "id": .string("fixture-generated-clock"),
                "spec": .object([
                    "version": .number(1),
                    "title": .string(Self.beforeMidnight),
                    "sourceLabel": .string("Fictional saved source"),
                    "accessibilityLabel": .string(Self.beforeMidnight),
                    "facts": .array([
                        fact("first-fold", "First train", "2026-11-01T08:30:00Z"),
                        fact("second-fold", "Second train", "2026-11-01T09:30:00Z"),
                        fact("private-clock", "Private boarding time", Self.afterMidnight, sensitive: true),
                    ]),
                    "blocks": .array([.object([
                        "type": .string("timeline"),
                        "factIds": .array([.string("first-fold"), .string("second-fold"), .string("private-clock")]),
                    ])]),
                ]),
            ]
        case .status:
            [
                "kind": .string("status"), "id": .string("fixture-status-clock"),
                "title": .string("Fictional status"),
                "details": .array([
                    detail("Completed", Self.beforeMidnight),
                    detail("Unzoned time", "07:45 UTC"),
                ]),
            ]
        case .resource:
            [
                "kind": .string("resource"), "id": .string("fixture-resource-clock"),
                "title": .string("Fictional resource"),
                "details": .array([
                    detail("Updated", Self.afterMidnight),
                    detail("Civil date", "2026-11-26"),
                ]),
            ]
        }
        return ChatMessage(id: "fixture-saved-clock-\(page)", role: .assistant,
            parts: [.init(type: "data-card", data: .object(data))])
    }

    private func fact(_ id: String, _ label: String, _ value: String, sensitive: Bool = false) -> JSONValue {
        .object(["id": .string(id), "label": .string(label), "value": .string(value), "sensitive": .bool(sensitive)])
    }

    private func detail(_ label: String, _ value: String) -> JSONValue {
        .object(["label": .string(label), "value": .string(value)])
    }
}

private struct FixtureRoot: View {
    let arguments: FixtureArguments
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var model: AppModel?
    @State private var phoneHealth: PhoneHealthSettings?
    @State private var failed = false
    @State private var ready = false
    @State private var registrations = 0
    @State private var defaults: UserDefaults?
    @State private var session: URLSession?
    @State private var showCommitments = false
    @State private var commitmentsVisible = false
    @State private var openedCalendarURL: URL?

    private var invoiceSnooze: Bool { arguments.scene == "invoice-snooze" }
    private var morningCommitment: Bool { arguments.scene == "morning-commitment" }
    private var reopensSavedCard: Bool { invoiceSnooze || morningCommitment }
    private var emailIntake: Bool { ["email-compose", "email-talk", "email-compose-rewrite", "email-talk-rewrite", "email-ambiguous", "email-ambiguous-rewrite", "email-recipient"].contains(arguments.scene) }
    private var spokenEmail: Bool { arguments.scene.hasPrefix("email-talk") }
    private var rewriteEmail: Bool { arguments.scene.hasSuffix("-rewrite") }
    private var transcript: String {
        if arguments.scene == "email-ambiguous" { return "Email Robin. This is a test." }
        if arguments.scene == "email-ambiguous-rewrite" { return "Email Robin and Kai and rewrite this, This is a test." }
        if rewriteEmail { return "Email Robin and rewrite this, This is a test." }
        return "Email Robin and say, This is a test."
    }
    private var showsHealth: Bool { arguments.scene.hasPrefix("derived-health") }
    private var showsSchool: Bool { arguments.scene.hasPrefix("school-rhythm") }
    private var showsCalendar: Bool { ["household-calendar", "household-sharing", "household-rota"].contains(arguments.scene) || showsSchool }

    var body: some View {
        VStack(spacing: 0) {
            if failed {
                Text("fixture.error").accessibilityIdentifier("fixture.error")
            } else if ready {
                Text("ready").font(.caption2).accessibilityIdentifier("fixture.ready")
                TimelineView(.periodic(from: .now, by: 0.25)) { _ in
                    Text(String(FixtureTransport.state.violations))
                        .font(.caption2).accessibilityIdentifier("fixture.transport.violations")
                    if arguments.scene == "saved-card-inventory" {
                        Text(FixtureTransport.state.inventoryReceipt)
                            .font(.caption2).accessibilityIdentifier("fixture.inventory.read")
                    }
                    if invoiceSnooze {
                        Text(FixtureTransport.state.invoiceReceipt)
                            .font(.caption2).accessibilityIdentifier("fixture.invoice.receipt")
                    }
                    if morningCommitment {
                        let receipt = FixtureTransport.state.morningCommitmentReceipt
                        Text(receipt)
                            .font(.caption2).lineLimit(1)
                            .accessibilityLabel(receipt)
                            .accessibilityIdentifier("fixture.morning-commitment.receipt")
                    }
                    if arguments.scene == "noticing-cap" {
                        Text(String(FixtureTransport.state.dailyAlertCapReads))
                            .font(.caption2).accessibilityIdentifier("fixture.daily-cap.reads")
                    }
                }
                Text(String(registrations)).font(.caption2)
                    .accessibilityIdentifier("fixture.notifications.registrations")
                if reopensSavedCard, let model {
                    SavedCardReopenFixtureView(model: model, invoice: invoiceSnooze)
                } else if let phoneHealth, let model {
                    NavigationStack {
                        if rendersWake,
                           let zone = model.bootstrap.flatMap({ TimeZone(identifier: $0.conversation.agentTimezone) }) {
                            PhoneHealthView(timeZone: zone, settings: phoneHealth)
                        } else if arguments.scene == "phone-health-render-settings" {
                            ScrollViewReader { scroll in
                                MoreView(fixturePhoneHealthSettings: phoneHealth)
                                    .task {
                                        try? await Task.sleep(for: .milliseconds(200))
                                        guard !Task.isCancelled else { return }
                                        scroll.scrollTo("phone-health.open", anchor: .center)
                                    }
                            }
                        } else {
                            MoreView(fixturePhoneHealthSettings: phoneHealth)
                        }
                    }
                    .environment(model)
                } else if let model, emailIntake {
                    @Bindable var bindable = model
                    NavigationStack(path: $bindable.navigationPath) {
                        Group {
                            if spokenEmail {
                                TalkView(fixtureTranscript: transcript)
                            } else {
                                VStack(spacing: 0) {
                                    NavigationLink("Open approvals", value: AssistantDestination.route(.approvals))
                                    composer
                                }
                            }
                        }
                        .navigationDestination(for: AssistantDestination.self) { route in
                            if route == .route(.approvals) { ApprovalsView() }
                        }
                    }
                    .environment(model)
                    .task {
                        // Publish the inert server's parked approval through
                        // the real iPhone overview read even if the simulator
                        // delays the chat stream and its follow-up poll.
                        while !Task.isCancelled && !FixtureTransport.state.hasPendingEmail {
                            try? await Task.sleep(for: .milliseconds(200))
                        }
                        if !Task.isCancelled { await model.refreshOverview(reportFailure: false) }
                    }
                    TimelineView(.periodic(from: .now, by: 0.25)) { _ in
                        Text(FixtureTransport.state.emailReceipt)
                            .font(.caption2).accessibilityIdentifier("fixture.email.receipt")
                    }
                } else if arguments.scene == "calendar-support" {
                    VStack {
                        if let openedCalendarURL {
                            Text(openedCalendarURL.absoluteString).accessibilityIdentifier("fixture.calendar.destination")
                        }
                        ScrollView {
                            MessageBubble(message: calendarSupportMessage, userPrompt: nil, isStreaming: false,
                                openApprovals: {}, runForReal: nil, retry: nil, decideApproval: nil)
                                .padding(.horizontal, 16)
                        }
                    }
                    .environment(\.openURL, OpenURLAction { url in
                        openedCalendarURL = url
                        return .handled
                    })
                } else if arguments.scene == "saved-card-inventory", let model {
                    SavedCardInventoryView(model: model)
                } else if arguments.scene == "saved-card-clock", let model {
                    SavedCardClockFixture()
                        .environment(model)
                } else if arguments.scene == "pulse-mail", let model {
                    ScrollView {
                        ForEach(model.messages) { message in
                            MessageBubble(message: message, userPrompt: nil, isStreaming: false,
                                openApprovals: {}, runForReal: nil, retry: nil, decideApproval: nil)
                                .padding(.horizontal, 16)
                        }
                    }
                    .environment(model)
                    .accessibilityIdentifier("fixture.surface.pulse-mail")
                } else if arguments.scene == "school-rhythm-screen", let model {
                    NavigationStack { SchoolRhythmEditor(childId: "fixture-child") }
                        .environment(model)
                } else if showsHealth, let model {
                    NavigationStack { DerivedHealthView().environment(model) }
                } else if showsCalendar, let model {
                    NavigationStack { GoogleCalendarConnectionView() }
                        .environment(model)
                } else if arguments.scene == "noticing-cap", let model {
                    NavigationStack {
                        List {
                            NavigationLink("Noticing") { NoticingHealthView() }
                        }
                        .navigationTitle("More")
                    }
                    .environment(model)
                } else if arguments.scene.hasPrefix("noticing-"), let model {
                    NavigationStack { NoticingHealthView().environment(model) }
                } else if arguments.isCalendar, let model, let defaults {
                    NavigationStack {
                        MoreView(phoneCalendarStore: PhoneCalendarStore(source: calendarSource, defaults: defaults))
                    }
                    .environment(model)
                } else if ["commitments", "reschedule", "reschedule-reopen"].contains(arguments.scene), let model {
                    NavigationStack {
                        VStack {
                            Button(arguments.scene == "commitments" ? "Admit cancellation" : "Apply reschedule") {
                                FixtureTransport.state.applyAppointmentUpdate()
                            }
                            .frame(minHeight: 44)
                            Button("Open loops") { showCommitments = true }
                                .frame(minHeight: 44)
                        }
                        .navigationTitle("Fixture")
                        .navigationDestination(isPresented: $showCommitments) {
                            CommitmentsScreen()
                                .environment(model)
                                .onAppear { commitmentsVisible = true }
                                .onDisappear { commitmentsVisible = false }
                        }
                    }
                    .task {
                        if arguments.scene == "reschedule-reopen" { await exerciseReschedule(model) }
                    }
                } else if let model {
                    NavigationStack { ApprovalsView().environment(model) }
                        .accessibilityIdentifier("fixture.surface.approvals")
                } else {
                    ScrollView {
                        ProactiveAlertContent(category: "calendar", urgency: "for_your_attention",
                            title: "Synthetic source listings need review",
                            summary: "The checked source listings have different times. Calendar RSVP does not establish who is attending or driving. Keep both listings visible and check the original source before making a change.",
                            startsAt: "", dueAt: "",
                            details: [.init(label: "Source qualification", value: "The phone calendar was not checked. These synthetic facts are not evidence of live calendar coverage.")],
                            actionSummary: "Read both original listings before deciding.")
                            .padding(16)
                    }.accessibilityIdentifier("fixture.surface.proactive")
                }
            } else { ProgressView("Preparing synthetic fixture") }
        }
        .frame(maxWidth: arguments.textSize == .accessibility5 && verticalSizeClass != .compact ? 320 : .infinity)
        .environment(\.colorScheme, arguments.theme)
        .preferredColorScheme(arguments.theme)
        .environment(\.dynamicTypeSize, arguments.textSize)
        .transaction { $0.animation = nil; $0.disablesAnimations = true }
        .task { await prepare() }
    }

    private var composer: ChatView {
        var view = ChatView(safeAreaTopInset: 0, safeAreaBottomInset: 0, safeAreaLeadingInset: 0, safeAreaTrailingInset: 0)
        view.fixtureTranscript = transcript
        return view
    }

    /// Runs the same navigation when the simulator can launch apps but XCTest cannot attach.
    @MainActor private func exerciseReschedule(_ model: AppModel) async {
        showCommitments = true
        guard await awaitFixtureState({
            commitmentsVisible && model.cachedCommitments?.map(\.id) == ["old", "camp"]
        }) else { failed = true; return }
        print("C3 opened original appointment and camp")
        showCommitments = false
        guard await awaitFixtureState({ !commitmentsVisible }) else { failed = true; return }
        FixtureTransport.state.applyAppointmentUpdate()
        showCommitments = true
        guard await awaitFixtureState({
            commitmentsVisible &&
            model.cachedCommitments?.map(\.id) == ["new", "camp"] &&
            model.cachedClosedCommitments.map(\.id) == ["old"] &&
            model.cachedClosedCommitments.first?.rescheduled == true &&
            model.cachedCommitments?.first?.dueAt?.assistantDate != nil &&
            model.cachedClosedCommitments.first?.dueAt?.assistantDate != nil
        }), FixtureTransport.state.violations == 0 else { failed = true; return }
        print("C3 reopened with exactly one replacement, camp and rescheduled history")
    }

    @MainActor private func awaitFixtureState(_ ready: () -> Bool) async -> Bool {
        for _ in 0..<100 {
            if ready() { return true }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return ready()
    }

    private var rendersWake: Bool {
        arguments.scene == "phone-health-render-early" || arguments.scene == "phone-health-render-late"
    }

    private var calendarSupportMessage: ChatMessage {
        let conflictStart = "2026-11-01T08:30:00Z"
        let conflictEnd = "2026-11-01T09:30:00Z"
        let eventGroup: (String) -> JSONValue = { title in
            .object(["events": .array([.object([
                "title": .string(title),
                "start": .string(conflictStart),
                "end": .string(conflictEnd),
                "calendar": .string("Fixture Calendar"),
            ])])])
        }
        let conflict: JSONValue = .object([
            "kind": .string("calendar-conflicts"),
            "id": .string("fictional-calendar-conflict-fold"),
            "title": .string("Fictional saved overlap"),
            "timeZone": .string("America/Los_Angeles"),
            "conflicts": .array([.object([
                "overlapStart": .string(conflictStart),
                "overlapEnd": .string(conflictEnd),
                "groups": .array([eventGroup("Fictional first event"), eventGroup("Fictional second event")]),
            ])]),
        ])
        return ChatMessage(id: "fixture-saved-calendar-response", role: .assistant, parts: [
            .init(type: "text", text: "One event spans the repeated hour."),
            .init(type: "data-card", data: .object([
                "kind": .string("calendar-event"),
                "id": .string("fictional-calendar-fold"),
                "title": .string("Fictional repeated-hour meeting"),
                "start": .string("2026-11-01T08:30:00Z"),
                "end": .string("2026-11-01T01:30:00-08:00"),
                "timeZone": .string("America/Los_Angeles"),
                "calendarLink": .object(["url": .string("https://calendar.google.com/event?eid=fictional-a13-fold")]),
            ])),
            .init(type: "data-card", data: conflict),
            .init(type: "data-card", data: .object([
                "kind": .string("drive-results"),
                "id": .string("fictional-drive"),
                "title": .string("Drive results"),
                "files": .array([.object([
                    "name": .string("Fictional Drive reference"),
                    "modifiedTime": .string("2026-11-26T07:45:00Z"),
                ])]),
            ])),
            .init(type: "data-card", data: .object([
                "kind": .string("email-results"),
                "id": .string("fictional-email"),
                "title": .string("Email results"),
                "messages": .array([.object([
                    "subject": .string("Fictional mail result"),
                    "date": .string("Thu, 26 Nov 2026 07:45:00 +0000"),
                ])]),
            ])),
            .init(type: "data-card", data: .object([
                "kind": .string("email-thread"),
                "id": .string("fictional-thread"),
                "subject": .string("Fictional mail thread"),
                "messages": .array([.object([
                    "date": .string("Thu, 26 Nov 2026 08:15:00 +0000"),
                    "excerpt": .string("Fictional thread excerpt"),
                ])]),
            ]))
        ])
    }

    @MainActor private func prepare() async {
        guard !ready, !failed else { return }
        if ["proactive", "calendar-support"].contains(arguments.scene) { ready = true; return }
        let savedCardClock = arguments.scene == "saved-card-clock"
        if savedCardClock {
            NSTimeZone.default = TimeZone(identifier: "Asia/Tokyo")!
        }
        do {
            let suite = "assistant.fixture.\(arguments.nonce)"
            guard let store = UserDefaults(suiteName: suite) else { throw APIError.invalidResponse }
            store.removePersistentDomain(forName: suite)
            defaults = store
            if arguments.scene == "pulse-mail" {
                // The test uses only the fixed loopback fixture server and a non-secret test token.
                let client = APIClient(configuration: .init(
                    baseURL: URL(string: "http://127.0.0.1:56649")!, token: "synthetic-e4-pulse-fixture"))
                let model = AppModel(apiClient: client, defaults: store,
                    storeConnectionToken: { _ in }, enqueueAutomaticSpeech: { _ in },
                    scheduleLocalNotification: { _, _, _, _, _, _ in false },
                    registerNotificationHandlers: { _ in }, systemSurfaces: FixtureSystemSurfaces(),
                    phoneCalendarSharing: PhoneCalendarSharingCoordinator(source: FixtureCalendarSource(),
                        recordStore: FixtureCalendarRecords(), installationID: "synthetic-installation"),
                    captureCurrentPlace: { nil },
                    cardFormMobileSessionFactory: { _, _ in throw APIError.invalidResponse })
                let conversation = "42420000-0000-4000-8000-000000000004"
                await model.connect()
                guard await model.openConversation(id: conversation),
                      model.messages.contains(where: { $0.parts.contains(where: {
                          $0.data?.objectValue?["pulseMailSource"]?.string == "gmail:synthetic-e4-mail"
                      }) }) else { throw APIError.invalidResponse }
                self.model = model
                ready = true
                return
            }
            if arguments.isCalendar {
                try await prepareCalendar(defaults: store)
                return
            }
            let isPhoneHealth = arguments.scene.hasPrefix("phone-health")
            let id = "approval"
            let emailReview = arguments.scene == "email-review"
            let body = "This is a test.\n\nKeep **these words**."
            let rewrite = "This is a test.\n\nPlease keep these words."
            var pending = PendingApproval(approval: .init(id: id, taskId: "synthetic-task", shortCode: "A12",
                summary: emailReview ? "Send the test email" : "Send the synthetic arrival update only to the named recipient. Keep the confirmed time and original scope; do not change the booking, add recipients or agree to a fee.",
                payload: emailReview ? .object([:]) : .object(["to": .string("recipient@example.test"), "body": .string("Synthetic arrival update")]),
                resolutionPayload: nil, status: "pending", requestedAt: "2026-11-04T09:00:00Z",
                resolvedAt: nil, resolvedVia: nil, expiresAt: "2099-11-04T09:00:00Z"),
                taskType: "chat_turn", taskTrust: "owner", toolName: "gmail.send", decision: .object([:]))
            if emailReview {
                pending.emailReview = .init(to: ["recipient@example.test"], subject: "Synthetic F4",
                    body: body, attachmentNames: [], revision: String(repeating: "a", count: 64),
                    requiresChoice: true, diff: .init(before: body, after: rewrite,
                        removed: "Keep **these words**", added: "Please keep these words"))
            }
            let overview = OverviewResponse(generatedAt: "2026-11-04T09:00:00Z",
                activity: .init(items: [], archivedCount: 0), goals: .init(items: [], archivedCount: 0),
                approvals: .init(pending: reopensSavedCard ? [] : [pending], resolved: []),
                documents: .init(documents: [], stats: .init(total: 0, ready: 0, pending: 0, chunks: 0), primaryConversationId: "synthetic-main"))
            if emailIntake {
                FixtureTransport.state.installEmail(
                    spoken: spokenEmail, ambiguousRecipient: arguments.scene == "email-recipient", rewrite: rewriteEmail
                )
            } else {
                FixtureTransport.state.install(
                    try JSONEncoder().encode(overview),
                    householdCalendar: showsCalendar,
                    schoolRhythm: showsSchool,
                    householdRota: arguments.scene == "household-rota",
                    householdSharing: arguments.scene == "household-sharing",
                    phoneHealth: isPhoneHealth,
                    noticing: try noticingResponse(),
                    dailyCapScenario: arguments.scene == "noticing-cap",
                    derivedHealth: showsHealth,
                    savedCardClock: savedCardClock
                )
            }
            if arguments.scene == "saved-card-inventory" { try FixtureTransport.state.installInventory() }
            if invoiceSnooze { FixtureTransport.state.installInvoice() }
            if morningCommitment { FixtureTransport.state.installMorningCommitment() }
            if arguments.scene == "commitments" {
                let target = Commitment(id: "RX-314", kind: "waiting_on", title: "Appointment RX-314",
                    details: "", nextAction: "Attend the appointment.", dueAt: "2026-11-26T19:00:00Z", status: "open")
                let control = Commitment(id: "RX-315", kind: "waiting_on", title: "Appointment RX-315",
                    details: "", nextAction: "Attend the appointment.", dueAt: "2026-11-26T19:00:00Z", status: "open")
                let encoder = JSONEncoder()
                FixtureTransport.state.installCommitments(
                    open: try encoder.encode(CommitmentsResponse(commitments: [target, control])),
                    afterUpdate: try encoder.encode(CommitmentsResponse(commitments: [control])))
            }
            if ["reschedule", "reschedule-reopen"].contains(arguments.scene) {
                var original = Commitment(id: "old", kind: "waiting_on", title: "Appointment RX-314",
                    details: "", nextAction: "Attend the appointment.", dueAt: "2026-12-03T17:00:00.000Z",
                    status: "open", appointment: true)
                let camp = Commitment(id: "camp", kind: "promise", title: "Camp drop-off",
                    details: "", nextAction: "", dueAt: "2026-12-03T16:45:00.000Z", status: "open")
                let replacement = Commitment(id: "new", kind: "waiting_on", title: "Appointment RX-314",
                    details: "", nextAction: "Attend the appointment.", dueAt: "2026-12-04T19:00:00.000Z",
                    status: "open", appointment: true)
                let encoder = JSONEncoder()
                let before = try encoder.encode(CommitmentsResponse(commitments: [original, camp]))
                original.status = "resolved"
                original.rescheduled = true
                FixtureTransport.state.installCommitments(
                    open: before,
                    afterUpdate: try encoder.encode(
                        CommitmentsResponse(commitments: [replacement, camp], closedCommitments: [original])
                    ))
            }
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [FixtureTransport.self]
            configuration.urlCache = nil; configuration.httpCookieStorage = nil
            configuration.urlCredentialStorage = nil; configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = 3; configuration.timeoutIntervalForResource = 3
            let session = URLSession(configuration: configuration); self.session = session
            let client = APIClient(configuration: .init(baseURL: URL(string: "https://fixture.invalid")!, token: showsHealth ? "asd1_synthetic-g2-device" : "synthetic-only"), session: session)
            let model = AppModel(apiClient: client, defaults: store,
                storeConnectionToken: { _ in }, enqueueAutomaticSpeech: { _ in },
                scheduleLocalNotification: { _, _, _, _, _, _ in false },
                registerNotificationHandlers: { _ in registrations += 1 },
                systemSurfaces: FixtureSystemSurfaces(),
                phoneCalendarSharing: PhoneCalendarSharingCoordinator(source: FixtureCalendarSource(),
                    recordStore: FixtureCalendarRecords(), installationID: "synthetic-installation"),
                captureCurrentPlace: { nil },
                cardFormMobileSessionFactory: { _, _ in throw APIError.invalidResponse })
            if emailIntake {
                await model.refreshAll(reportFailure: false)
                guard model.composerDraftScope != nil, model.canAdmitOrdinarySend, registrations == 1 else {
                    throw APIError.invalidResponse
                }
            } else if arguments.scene == "saved-card-inventory" {
                await model.refreshAll(reportFailure: false)
                guard model.bootstrap?.identity.id == "synthetic-inventory-owner",
                      model.messages.count == 15 else { throw APIError.invalidResponse }
            } else if reopensSavedCard {
                // Only explicit reopens should fetch the saved card. Keep unrelated idle
                // polls out of the strict transport even when UI interactions take longer.
                model.scenePhaseDidChange(.inactive)
                await model.refreshAll(reportFailure: false)
                let owner = invoiceSnooze ? "synthetic-invoice-owner" : "synthetic-morning-owner"
                guard model.bootstrap?.identity.id == owner,
                      model.messages.count == 1 else { throw APIError.invalidResponse }
            } else if savedCardClock {
                await model.refreshAll(reportFailure: false)
                guard model.bootstrap?.identity.id == "synthetic-owner",
                      model.bootstrap?.conversation.agentTimezone == "America/Los_Angeles",
                      registrations == 1 else { throw APIError.invalidResponse }
            } else if showsCalendar || showsHealth || isPhoneHealth || arguments.scene == "noticing-cap" {
                await model.refreshAll(reportFailure: false)
                guard model.bootstrap?.identity.id == "synthetic-owner" else { throw APIError.invalidResponse }
            } else {
                guard await model.refreshOverview(reportFailure: false),
                      model.pendingApprovalCount == 1, registrations == 1 else { throw APIError.invalidResponse }
            }
            if isPhoneHealth {
                guard await model.refreshWorkspace(reportFailure: false) else { throw APIError.invalidResponse }
                let hasWakeEvidence = arguments.scene != "phone-health-window-only"
                let arrival = switch arguments.scene {
                case "phone-health-late", "phone-health-render-late": "15:01"
                case "phone-health-window-only": "15:00"
                default: "14:55"
                }
                let observedAt = ISO8601DateFormatter().date(from: "2026-11-19T\(arrival):00Z")!
                let reader = FixturePhoneHealthReader(hasWakeEvidence: hasWakeEvidence)
                let settings = PhoneHealthSettings(reader: reader, defaults: store) { observedAt }
                if rendersWake,
                   let zone = model.bootstrap.flatMap({ TimeZone(identifier: $0.conversation.agentTimezone) }) {
                    await settings.enable(.sleepWake, timeZone: zone)
                    guard case .summary(let observation) = settings.statuses[.sleepWake],
                          case .sleep(let sleep) = observation.summary, sleep.estimatedWake != nil else {
                        throw APIError.invalidResponse
                    }
                }
                phoneHealth = settings
            }
            if arguments.scene == "derived-health-replay" {
                try await replayDerivedHealth(using: model)
            }
            guard FixtureTransport.state.violations == 0 else { throw APIError.invalidResponse }
            self.model = model
            ready = true
        } catch { failed = true }
    }

    @MainActor private func replayDerivedHealth(using model: AppModel) async throws {
        func steps(_ read: DerivedHealthRead) throws -> DerivedHealthRead.Kind {
            guard let item = read.kinds.first(where: { $0.kind == .steps }) else {
                throw APIError.invalidResponse
            }
            return item
        }

        let initial = try await model.readDerivedHealth()
        guard initial.kinds.count == 3, initial.kinds.allSatisfy({ !$0.enabled && $0.latest == nil }) else {
            throw APIError.invalidResponse
        }
        let grant = initial.command(kind: .steps, enabled: true, operation: UUID().uuidString.lowercased(), cancelling: nil)
        let enabled = try await model.changeDerivedHealth(grant)
        let allowed = try steps(enabled.readback)
        guard let receipt = enabled.receipt, receipt.operationId == grant.operationId,
              allowed.operationId == receipt.operationId, allowed.revision == receipt.revision,
              allowed.enabled, allowed.latest == nil,
              enabled.readback.kinds.filter({ $0.enabled }).map(\.kind) == [.steps],
              let sample = enabled.readback.sample(for: allowed) else { throw APIError.invalidResponse }

        try await model.uploadDerivedHealth(sample)
        let confirmed = try await model.readDerivedHealth()
        guard try steps(confirmed).latest?.summary.count == 0 else { throw APIError.invalidResponse }
        let revoke = confirmed.command(kind: .steps, enabled: false, operation: UUID().uuidString.lowercased(), cancelling: nil)
        let removed = try await model.changeDerivedHealth(revoke)
        let withheld = try steps(removed.readback)
        guard let removal = removed.receipt, removal.operationId == revoke.operationId,
              withheld.operationId == removal.operationId, withheld.revision == removal.revision,
              !withheld.enabled, withheld.latest == nil, FixtureTransport.state.violations == 0 else {
            throw APIError.invalidResponse
        }
        FileHandle.standardOutput.write(Data("G2 native fixture passed: off, consent receipt, unavailable, measured zero, withdrawal receipt, withheld.\n".utf8))
    }

    private func noticingResponse() throws -> Data? {
        guard arguments.scene.hasPrefix("noticing-") else { return nil }
        let needsAttention = arguments.scene == "noticing-attention"
        var fields: [String: Any] = [
            "mailReceived7d": 0, "mailScored7d": 0, "mailProcessed7d": 0, "mailPendingOver6h7d": 0,
            "momentsDelivered24h": 0, "pingsHeld24h": 0, "pushDevices": 0,
            "dailyBudgetHolds": needsAttention ? "at_threshold" : "within_limit",
            "warnings": needsAttention ? ["Pending cost estimates hold exactly 25% of today’s budget."] : []
        ]
        if arguments.scene != "noticing-unavailable" { fields["healthy"] = !needsAttention }
        return try JSONSerialization.data(withJSONObject: fields)
    }
    private var calendarSource: FixtureCalendarSource {
        FixtureCalendarSource(access: .fullAccess, roster: [
            .init(id: "wanted", title: "Fixture appointments", account: "Synthetic", timeZoneIdentifier: "UTC"),
            .init(id: "withheld", title: "Fixture withheld", account: "Synthetic", timeZoneIdentifier: "UTC")
        ])
    }

    @MainActor private func prepareCalendar(defaults: UserDefaults) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 5
        let session = URLSession(configuration: configuration, delegate: FixtureNoRedirects(), delegateQueue: nil)
        self.session = session
        let client = APIClient(
            configuration: .init(baseURL: URL(string: "http://127.0.0.1:18994")!, token: "synthetic-\(arguments.scene)"),
            session: session
        )
        let model = AppModel(
            apiClient: client, defaults: defaults, storeConnectionToken: { _ in },
            enqueueAutomaticSpeech: { _ in }, scheduleLocalNotification: { _, _, _, _, _, _ in false },
            registerNotificationHandlers: { _ in registrations += 1 }, systemSurfaces: FixtureSystemSurfaces(),
            phoneCalendarSharing: PhoneCalendarSharingCoordinator(
                source: calendarSource, recordStore: FixtureCalendarRecords(), installationID: "synthetic-installation"
            ),
            captureCurrentPlace: { nil },
            cardFormMobileSessionFactory: { _, _ in throw APIError.invalidResponse }
        )
        model.scenePhaseDidChange(.background)
        await model.refreshAll(reportFailure: false)
        guard model.bootstrap?.identity.name == "Synthetic Owner" else { throw APIError.invalidResponse }
        self.model = model
        ready = true
    }

}

@MainActor private struct FixturePhoneHealthReader: PhoneHealthReading {
    let isAvailable = true
    let hasWakeEvidence: Bool
    private let audit = Logger(subsystem: "assistant.synthetic", category: "phone-health")

    func requestReadAccess(for kind: PhoneHealthKind) async throws {
        audit.notice("requestReadAccess \(kind.rawValue, privacy: .public)")
    }

    func summary(for kind: PhoneHealthKind, day: PhoneHealthDay, asOf: Date) async throws -> PhoneHealthSummary? {
        audit.notice("summary \(kind.rawValue, privacy: .public)")
        switch kind {
        case .sleepWake:
            let formatter = ISO8601DateFormatter()
            let start = formatter.date(from: "2026-11-19T07:00:00Z")!
            let wake = formatter.date(from: "2026-11-19T14:42:00Z")!
            let evidenceEnd = formatter.date(from: "2026-11-19T14:55:00Z")!
            let sleepEnd = hasWakeEvidence ? wake : day.cutoff
            var samples = [PhoneSleepSample(interval: DateInterval(start: start, end: sleepEnd),
                                            source: "synthetic", state: .asleep)]
            if hasWakeEvidence {
                samples.append(.init(interval: DateInterval(start: wake, end: evidenceEnd),
                                     source: "synthetic", state: .awake))
            }
            return PhoneSleepSummary.derive(from: samples, day: day, asOf: asOf).map(PhoneHealthSummary.sleep)
        case .steps: return nil
        case .workouts: return .workouts(count: 2, duration: 35 * 60)
        }
    }
}
#else
#error("Fixture app must only compile in the isolated Debug fixture host")
#endif
