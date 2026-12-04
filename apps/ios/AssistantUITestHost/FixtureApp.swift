#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import SwiftUI
import Foundation

private struct FixtureArguments {
    let scene: String
    let nonce: String
    let theme: ColorScheme
    let textSize: DynamicTypeSize
    init?(_ args: [String]) {
        guard args.count == 8 else { return nil }
        var values: [String: String] = [:]
        let allowed: Set<String> = ["--fixture-case", "--fixture-theme", "--fixture-text-size", "--fixture-nonce"]
        for index in stride(from: 0, to: args.count, by: 2) {
            let key = args[index]
            guard allowed.contains(key), values[key] == nil else { return nil }
            values[key] = args[index + 1]
        }
        let scenes = ["approvals", "proactive", "household-calendar", "school-rhythm", "school-rhythm-screen",
                      "noticing-healthy", "noticing-attention", "noticing-unavailable",
                      "commitments", "reschedule", "reschedule-reopen"]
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

private struct FixtureRoot: View {
    let arguments: FixtureArguments
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var model: AppModel?
    @State private var failed = false
    @State private var ready = false
    @State private var registrations = 0
    @State private var defaults: UserDefaults?
    @State private var session: URLSession?
    @State private var showCommitments = false
    @State private var commitmentsVisible = false

    private var showsSchool: Bool { arguments.scene.hasPrefix("school-rhythm") }
    private var showsCalendar: Bool { arguments.scene == "household-calendar" || showsSchool }

    var body: some View {
        VStack(spacing: 0) {
            if failed {
                Text("fixture.error").accessibilityIdentifier("fixture.error")
            } else if ready {
                Text("ready").font(.caption2).accessibilityIdentifier("fixture.ready")
                TimelineView(.periodic(from: .now, by: 0.25)) { _ in
                    Text(String(FixtureTransport.state.violations))
                        .font(.caption2).accessibilityIdentifier("fixture.transport.violations")
                }
                Text(String(registrations)).font(.caption2)
                    .accessibilityIdentifier("fixture.notifications.registrations")
                if arguments.scene == "approvals", let model {
                    NavigationStack { ApprovalsView().environment(model) }
                        .accessibilityIdentifier("fixture.surface.approvals")
                } else if arguments.scene == "school-rhythm-screen", let model {
                    NavigationStack { SchoolRhythmEditor(childId: "fixture-child") }
                        .environment(model)
                } else if showsCalendar, let model {
                    NavigationStack { GoogleCalendarConnectionView() }
                        .environment(model)
                } else if arguments.scene.hasPrefix("noticing-"), let model {
                    NavigationStack { NoticingHealthView().environment(model) }
                } else if let model {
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

    @MainActor private func prepare() async {
        guard !ready, !failed else { return }
        if arguments.scene == "proactive" { ready = true; return }
        do {
            let suite = "assistant.fixture.\(arguments.nonce)"
            guard let store = UserDefaults(suiteName: suite) else { throw APIError.invalidResponse }
            store.removePersistentDomain(forName: suite)
            defaults = store
            let id = "approval"
            let pending = PendingApproval(approval: .init(id: id, taskId: "synthetic-task", shortCode: "A12",
                summary: "Send the synthetic arrival update only to the named recipient. Keep the confirmed time and original scope; do not change the booking, add recipients or agree to a fee.",
                payload: .object(["to": .string("recipient@example.test"), "body": .string("Synthetic arrival update")]),
                resolutionPayload: nil, status: "pending", requestedAt: "2026-11-04T09:00:00Z",
                resolvedAt: nil, resolvedVia: nil, expiresAt: "2099-11-04T09:00:00Z"),
                taskType: "chat_turn", taskTrust: "owner", toolName: "gmail.send", decision: .object([:]))
            let overview = OverviewResponse(generatedAt: "2026-11-04T09:00:00Z",
                activity: .init(items: [], archivedCount: 0), goals: .init(items: [], archivedCount: 0),
                approvals: .init(pending: [pending], resolved: []),
                documents: .init(documents: [], stats: .init(total: 0, ready: 0, pending: 0, chunks: 0), primaryConversationId: "synthetic-main"))
            FixtureTransport.state.install(
                try JSONEncoder().encode(overview),
                householdCalendar: showsCalendar,
                schoolRhythm: showsSchool,
                noticing: try noticingResponse()
            )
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
            let client = APIClient(configuration: .init(baseURL: URL(string: "https://fixture.invalid")!, token: "synthetic-only"), session: session)
            let model = AppModel(apiClient: client, defaults: store,
                storeConnectionToken: { _ in }, enqueueAutomaticSpeech: { _ in },
                scheduleLocalNotification: { _, _, _, _, _, _ in false },
                registerNotificationHandlers: { _ in registrations += 1 },
                systemSurfaces: FixtureSystemSurfaces(),
                phoneCalendarSharing: PhoneCalendarSharingCoordinator(source: FixtureCalendarSource(),
                    recordStore: FixtureCalendarRecords(), installationID: "synthetic-installation"),
                captureCurrentPlace: { nil },
                cardFormMobileSessionFactory: { _, _ in throw APIError.invalidResponse })
            if showsCalendar {
                await model.refreshAll(reportFailure: false)
                guard model.bootstrap?.identity.id == "synthetic-owner" else { throw APIError.invalidResponse }
            } else {
                guard await model.refreshOverview(reportFailure: false),
                      model.pendingApprovalCount == 1, registrations == 1 else { throw APIError.invalidResponse }
            }
            guard FixtureTransport.state.violations == 0 else { throw APIError.invalidResponse }
            self.model = model
            ready = true
        } catch { failed = true }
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
}
#else
#error("Fixture app must only compile in the isolated Debug fixture host")
#endif
