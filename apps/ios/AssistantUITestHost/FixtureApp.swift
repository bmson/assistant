#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
import SwiftUI
import Foundation
import OSLog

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
        let scenes = ["approvals", "proactive", "household-calendar", "phone-health", "phone-health-late",
                      "phone-health-render-settings", "phone-health-render-early", "phone-health-render-late",
                      "noticing-healthy", "noticing-attention", "noticing-unavailable"]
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
    @State private var phoneHealth: PhoneHealthSettings?
    @State private var failed = false
    @State private var ready = false
    @State private var registrations = 0
    @State private var defaults: UserDefaults?
    @State private var session: URLSession?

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
                if let phoneHealth, let model {
                    if case .summary(let observation) = phoneHealth.statuses[.sleepWake],
                       let zone = model.bootstrap.flatMap({ TimeZone(identifier: $0.conversation.agentTimezone) }) {
                        let day = PhoneHealthDay(at: observation.availableAt, timeZone: zone)
                        Text(observation.wakeKnownByCutoff(on: day) ? "Known by 07:00" : "Missed 07:00")
                            .font(.caption2)
                            .accessibilityIdentifier("fixture.phone-health.cutoff")
                    }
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
                } else if arguments.scene == "approvals", let model {
                    NavigationStack { ApprovalsView().environment(model) }
                        .accessibilityIdentifier("fixture.surface.approvals")
                } else if arguments.scene == "household-calendar", let model {
                    NavigationStack { GoogleCalendarConnectionView() }
                        .environment(model)
                } else if arguments.scene.hasPrefix("noticing-"), let model {
                    NavigationStack { NoticingHealthView().environment(model) }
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

    private var rendersWake: Bool {
        arguments.scene == "phone-health-render-early" || arguments.scene == "phone-health-render-late"
    }

    @MainActor private func prepare() async {
        guard !ready, !failed else { return }
        if arguments.scene == "proactive" { ready = true; return }
        do {
            let suite = "assistant.fixture.\(arguments.nonce)"
            guard let store = UserDefaults(suiteName: suite) else { throw APIError.invalidResponse }
            store.removePersistentDomain(forName: suite)
            defaults = store
            let isPhoneHealth = arguments.scene.hasPrefix("phone-health")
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
                householdCalendar: arguments.scene == "household-calendar",
                phoneHealth: isPhoneHealth,
                noticing: try noticingResponse()
            )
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
            if arguments.scene == "household-calendar" || isPhoneHealth {
                await model.refreshAll(reportFailure: false)
                guard model.bootstrap?.identity.id == "synthetic-owner" else { throw APIError.invalidResponse }
            } else {
                guard await model.refreshOverview(reportFailure: false),
                      model.pendingApprovalCount == 1, registrations == 1 else { throw APIError.invalidResponse }
            }
            if isPhoneHealth {
                guard await model.refreshWorkspace(reportFailure: false) else { throw APIError.invalidResponse }
                let arrival = arguments.scene.hasSuffix("-late") ? "15:01" : "14:55"
                let observedAt = ISO8601DateFormatter().date(from: "2026-11-19T\(arrival):00Z")!
                let settings = PhoneHealthSettings(reader: FixturePhoneHealthReader(), defaults: store) { observedAt }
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

@MainActor private struct FixturePhoneHealthReader: PhoneHealthReading {
    let isAvailable = true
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
            let samples = [
                PhoneSleepSample(interval: DateInterval(start: start, end: wake), source: "synthetic", state: .asleep),
                PhoneSleepSample(interval: DateInterval(start: wake, end: evidenceEnd), source: "synthetic", state: .awake)
            ]
            return PhoneSleepSummary.derive(from: samples, day: day, asOf: asOf).map(PhoneHealthSummary.sleep)
        case .steps: return nil
        case .workouts: return .workouts(count: 2, duration: 35 * 60)
        }
    }
}
#else
#error("Fixture app must only compile in the isolated Debug fixture host")
#endif
