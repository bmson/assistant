import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    // The launch screen belongs to the automatic connect at startup, not to a
    // connect the owner just triggered from the Connection form.
    @State private var hasPresentedConnection = false
    @State private var attemptedInitialConnection = false
    @State private var chatMenuVisible = false

    static func isNativeCostsLink(_ url: URL) -> Bool {
        url.relativeString == "/costs" && url.baseURL == nil
    }

    private var activeHealthTimeZone: TimeZone? {
        guard scenePhase == .active else { return nil }
#if !ASSISTANT_UI_TEST_FIXTURES
        if model.bootstrap == nil, model.hasSavedConnection, let zone = PhoneHealthSettings.live.history?.timeZone {
            return zone
        }
#endif
        return model.bootstrap.flatMap { TimeZone(identifier: $0.conversation.agentTimezone) } ?? .current
    }

    var body: some View {
        GeometryReader { geometry in
#if DEBUG
            if isLocalNativePreview("talk") {
                TalkView.visualReviewPaused()
                    .task { if model.bootstrap == nil { await model.connect() } }
            } else if isLocalNativePreview("onboarding") {
                ConnectionView(isOnboarding: true)
            } else if isLocalNativePreview("new-goal") {
                NavigationStack { GoalEditor(goal: nil) }
            } else {
                rootContent(
                    safeAreaTopInset: geometry.safeAreaInsets.top,
                    safeAreaBottomInset: geometry.safeAreaInsets.bottom,
                    safeAreaLeadingInset: geometry.safeAreaInsets.leading,
                    safeAreaTrailingInset: geometry.safeAreaInsets.trailing,
                    isLandscape: geometry.size.width > geometry.size.height
                )
                .environment(\.conversationViewportWidth, geometry.size.width)
            }
#else
            rootContent(
                safeAreaTopInset: geometry.safeAreaInsets.top,
                safeAreaBottomInset: geometry.safeAreaInsets.bottom,
                safeAreaLeadingInset: geometry.safeAreaInsets.leading,
                safeAreaTrailingInset: geometry.safeAreaInsets.trailing,
                isLandscape: geometry.size.width > geometry.size.height
            )
            // This outer geometry is already constrained by horizontal safe
            // areas, before rootContent and ChatView ignore container edges.
            // Standalone ChatView has no known viewport and keeps the 24pt fallback.
            .environment(\.conversationViewportWidth, geometry.size.width)
#endif
        }
        .environment(\.openURL, OpenURLAction { url in
            guard Self.isNativeCostsLink(url) else { return .systemAction }
            model.present(.costs)
            return .handled
        })
        .statusBarHidden(true)
#if DEBUG
        .onConnectionGeometry(.rootAvailable)
        // Local-only native preview entry when Xcode's test service is unavailable.
        // It opens a real destination against an explicitly isolated fixture server.
        .onChange(of: model.bootstrap?.identity.id, initial: true) { _, identity in
            guard identity != nil,
                  ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1",
                  URLComponents(string: model.serverURL)?.host == "127.0.0.1",
                  let name = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_ROUTE"],
                  let route = AssistantRoute(rawValue: name) else { return }
            model.present(route)
        }
        .environment(\.dynamicTypeSize, localPendingReview && ProcessInfo.processInfo.environment["ASSISTANT_PENDING_SPENDING_LARGE_TEXT"] == "1" ? .accessibility3 : dynamicTypeSize)
        .onChange(of: model.bootstrap?.identity.id, initial: true) { _, identity in
            guard identity != nil, localPendingReview,
                  let name = ProcessInfo.processInfo.environment["ASSISTANT_PENDING_SPENDING_REVIEW"],
                  let route = AssistantRoute(rawValue: name), [.costs, .activity].contains(route) else { return }
            model.present(route)
        }
#endif
        .persistentSystemOverlays(.hidden)
        // Scoreboard cards anywhere below re-read live games through this.
        .environment(\.liveScoreboard) { [model] leagues in
            await model.liveScoreboard(leagues: leagues)
        }
    }

#if DEBUG
    private func isLocalNativePreview(_ route: String) -> Bool {
        ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW"] == "1"
            && URLComponents(string: model.serverURL)?.host == "127.0.0.1"
            && ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_ROUTE"] == route
    }
    private var localPendingReview: Bool {
        URLComponents(string: model.serverURL)?.host == "127.0.0.1"
            && ProcessInfo.processInfo.environment["ASSISTANT_PENDING_SPENDING_REVIEW"] != nil
    }
#endif

    private func rootContent(
        safeAreaTopInset: CGFloat,
        safeAreaBottomInset: CGFloat,
        safeAreaLeadingInset: CGFloat,
        safeAreaTrailingInset: CGFloat,
        isLandscape: Bool
    ) -> some View {
        let islandTopInset = ActivityCrown.islandTopInset(
            safeAreaTopInset: safeAreaTopInset
        )

        return ZStack(alignment: .top) {
            // Only the connected workspace establishes the crown’s edge-to-edge space.
            Color.clear
                .ignoresSafeArea(.container, edges: model.bootstrap != nil ? .top : [])
                .allowsHitTesting(false)

            Group {
                if model.isLoading && model.bootstrap == nil && !hasPresentedConnection {
                    launchView
                        .transition(.opacity)
                } else if model.bootstrap == nil {
                    // Deliberately survives `isLoading`: swapping this out for the
                    // launch screen mid-attempt destroyed the form, and the fresh
                    // instance that replaced it ran ConnectionView's `.onAppear` →
                    // `dismissError()`, wiping the failure before it could render.
                    // A failed "Save and connect" looked like nothing happening.
                    ConnectionView(isOnboarding: true)
                        .transition(.opacity)
                        .onAppear { hasPresentedConnection = true }
                } else {
                    NavigationStack(path: Binding(get: { model.navigationPath }, set: { model.syncNavigationPath($0) })) {
                        ChatView(
                            safeAreaTopInset: safeAreaTopInset,
                            safeAreaBottomInset: safeAreaBottomInset,
                            safeAreaLeadingInset: safeAreaLeadingInset,
                            safeAreaTrailingInset: safeAreaTrailingInset
                        )
                            .navigationDestination(for: AssistantDestination.self) { screen in
                                switch screen {
                                case let .route(route):
                                    destination(
                                        for: route,
                                        safeAreaTopInset: safeAreaTopInset,
                                        safeAreaBottomInset: safeAreaBottomInset,
                                        safeAreaLeadingInset: safeAreaLeadingInset,
                                        safeAreaTrailingInset: safeAreaTrailingInset
                                    )
                                case let .person(id):
                                    PersonCardScreen(personId: id)
                                case .peopleConnections:
                                    PeopleConnectionsScreen()
                                case .phoneCalendars:
                                    PhoneCalendarsView()
                                case let .estimatedCostApproval(operationID):
                                    EstimatedCostReviewScreen(operationID: operationID)
                                case let .approvalReview(id):
                                    ApprovalsView(reviewID: id)
                                }
                            }
                    }
                        .transition(.opacity)
                }
            }

            if model.bootstrap != nil && model.navigationPath.isEmpty && !chatMenuVisible {
                ActivityCrown(
                    thought: model.activityThought,
                    detail: model.activityDetail,
                    agentName: model.agentName,
                    action: {
                        model.present(
                            model.activityThought?.tone == .waiting ? .approvals : .activity
                        )
                    }
                )
                // Portrait is the supported iPhone presentation. The compact
                // size-class branch remains defensive for previews/iPad and
                // attaches the crown to the hardware Island edge.
                .modifier(
                    ActivityCrownPlacement(
                        isLandscape: isLandscape,
                        islandTopInset: islandTopInset,
                        safeAreaLeadingInset: safeAreaLeadingInset,
                        safeAreaTrailingInset: safeAreaTrailingInset
                    )
                )
                .zIndex(100)
            }

            // Global error surface: an overlay inside ChatView never drew
            // above pushed destinations, so a failed approve/deny on the
            // Approvals page produced an error haptic with no message. The
            // banner belongs to the root, above whatever route is showing.
            // Gated on bootstrap so the onboarding Connection form keeps its
            // own inline error instead of doubling it.
            if model.bootstrap != nil, let notice = model.errorNotice {
                let bannerTopInset = errorBannerTopInset(
                    safeAreaTopInset: safeAreaTopInset,
                    isLandscape: isLandscape
                )

                errorBanner(notice)
                    .padding(.horizontal, 12)
                    .padding(.top, bannerTopInset)
                    // A standing banner has to move when the crown opens or
                    // closes beneath it. On the crown's own spring, so the two
                    // travel together rather than the banner snapping to its
                    // new seat a beat after the black surface has grown.
                    .animation(
                        reduceMotion ? nil : .spring(response: 0.42, dampingFraction: 0.82),
                        value: bannerTopInset
                    )
                    .transition(
                        reduceMotion
                            ? .opacity
                            : .move(edge: .top).combined(with: .opacity)
                    )
                    .zIndex(99)
            }
        }
        .onPreferenceChange(ChatMenuVisibilityKey.self) { chatMenuVisible = $0 }
        .overlay(alignment: .bottom) {
            if model.bootstrap != nil {
                MobileSaveFeedback(store: model.edits)
                    .padding(.horizontal, 16)
                    .padding(.bottom, model.navigationPath.isEmpty ? 100 : 24)
            }
        }
        // The connected workspace extends the outer stack as well as the clear
        // background so the crown reaches the hardware edge. Launch/onboarding
        // keep the system safe area instead of inheriting workspace chrome.
        .ignoresSafeArea(.container, edges: model.bootstrap != nil ? .top : [])
        // The assistant is an edge-to-edge workspace. Its own activity crown
        // handles the top interaction space, so the clock, signal, and battery
        // status bar would only compete with the app's chrome.
        .statusBarHidden(true)
        .animation(
            .easeOut(duration: reduceMotion ? 0.12 : 0.24),
            value: model.isLoading
        )
        .animation(
            .easeOut(duration: reduceMotion ? 0.12 : 0.24),
            value: model.bootstrap != nil
        )
        .animation(
            reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.86),
            value: model.errorMessage
        )
#if !ASSISTANT_UI_TEST_FIXTURES
        .onChange(of: [model.serverURL, model.bootstrap?.identity.id], initial: true) { previous, current in
#if DEBUG
            let environment = ProcessInfo.processInfo.environment
            guard environment["ASSISTANT_VISUAL_REVIEW"] != "1",
                  environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1",
                  environment["XCTestConfigurationFilePath"] == nil, !localPendingReview else { return }
#endif
            // A cold launch with a saved pairing may still be waiting for bootstrap.
            guard current[1] != nil || previous[1] != nil || !model.hasSavedConnection else { return }
            PhoneHealthSettings.live.bindOwner(server: model.serverURL, ownerID: model.bootstrap?.identity.id)
        }
        .task(id: activeHealthTimeZone) {
#if DEBUG
            let environment = ProcessInfo.processInfo.environment
            guard environment["ASSISTANT_VISUAL_REVIEW"] != "1",
                  environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1",
                  environment["XCTestConfigurationFilePath"] == nil, !localPendingReview else { return }
#endif
            await PhoneHealthSettings.live.refreshWakeOnOpen(timeZone: activeHealthTimeZone)
        }
#endif
        .task(id: model.composerDraftScope?.session) {
            guard model.bootstrap != nil else { return }
            await model.prefetchSecondaryScreens()
        }
        .onChange(of: scenePhase, initial: true) { oldPhase, phase in
            model.scenePhaseDidChange(phase)
            guard phase == .active else { return }
            if model.hasSavedConnection, model.bootstrap == nil, !attemptedInitialConnection {
                attemptedInitialConnection = true
                Task { await model.connect() }
            } else if oldPhase != phase, model.bootstrap != nil {
                Task {
                    async let refresh: Void = model.refreshAll(reportFailure: false, foreground: true)
                    await NotificationManager.shared.refreshAuthorizationStatus()
                    await NotificationManager.shared.registerForRemoteNotificationsIfAuthorized()
                    await refresh
                    await model.shareLocationIfEnabled()
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { model.bootstrap != nil && model.showingConnection },
            set: { model.showingConnection = $0 }
        )) {
            NavigationStack {
                ConnectionView(isOnboarding: false, showsDoneButton: true)
            }
        }
        .onOpenURL { url in
            guard url.scheme == "assistant" else { return }
#if DEBUG
            if url.host == "live-preview" {
                model.previewActivitySequence()
                return
            }
            if url.host == "notification-preview" {
                Task { await NotificationManager.shared.schedulePreview() }
                return
            }
#endif
            if let route = AssistantRoute(rawValue: url.host ?? "") {
                model.present(route)
            } else {
                model.returnToChat()
            }
        }
        .alert(model.mailNotificationReceipt?.title ?? (model.notificationReminderFeedback != nil ? "Reminder" : model.notificationDeliveryFeedback != nil ? "Delivery notice" : "Commitment"), isPresented: Binding(
            get: { model.mailNotificationReceipt != nil || model.commitmentNotificationFeedback != nil || model.notificationDeliveryFeedback != nil || model.notificationReminderFeedback != nil },
            set: {
                if !$0 {
                    model.mailNotificationReceipt = nil
                    model.commitmentNotificationFeedback = nil
                    model.notificationDeliveryFeedback = nil
                    model.notificationReminderFeedback = nil
                }
            }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.mailNotificationReceipt?.message ?? model.notificationReminderFeedback ?? model.notificationDeliveryFeedback ?? model.commitmentNotificationFeedback ?? "")
        }
        .onReceive(NotificationManager.shared.$pendingDestination.compactMap { $0 }) { destination in
            Task {
                await model.openNotificationDestination(destination)
                NotificationManager.shared.consumePendingDestination(destination)
            }
        }
    }

    @ViewBuilder
    private func destination(
        for route: AssistantRoute,
        safeAreaTopInset: CGFloat,
        safeAreaBottomInset: CGFloat,
        safeAreaLeadingInset: CGFloat,
        safeAreaTrailingInset: CGFloat
    ) -> some View {
        Group {
            switch route {
            case .chat:
                ChatView(
                    safeAreaTopInset: safeAreaTopInset,
                    safeAreaBottomInset: safeAreaBottomInset,
                    safeAreaLeadingInset: safeAreaLeadingInset,
                    safeAreaTrailingInset: safeAreaTrailingInset
                )
            case .chats: WorkspaceView(area: .chats)
            case .today: TodayView().id(model.activityConnectionVersion)
            case .activity:
                if let target = model.notificationCall {
                    CallDetailView(callID: target.callID, notificationCheckin: target)
                        .id(target.callID + ":" + target.checkinID + ":" + String(target.revision))
                } else if let status = model.notificationActivity {
                    List {
                        LabeledContent("Status", value: status.status.replacingOccurrences(of: "_", with: " ").capitalized)
                        if !status.progress.isEmpty { Text(status.progress) }
                        Button("View all activity") { model.present(.activity) }
                    }
                    .navigationTitle("Task activity")
                    .assistantSubmenuChrome()
                } else {
                    ActivityView()
                }
            case .goals: GoalsView()
            case .approvals: ApprovalsView()
            case .cards:
                if let card = model.notificationSavedCard {
                    NotificationSavedCardView(card: card)
                } else {
                    CardsView()
                }
            case .memory: MemoryView()
            case .people: PeopleView()
            case .documents: WorkspaceView(area: .documents)
            case .skills: WorkspaceView(area: .skills)
            case .capabilities: WorkspaceView(area: .capabilities)
            case .settings:
#if DEBUG
                if isLocalNativePreview("settings"), let screen = ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_SETTINGS"] {
                    MoreSettingsVisualReview(screen: screen)
                } else {
                    MoreView(detailed: isLocalNativePreview("settings") && ProcessInfo.processInfo.environment["ASSISTANT_VISUAL_REVIEW_SETTINGS"] == "detailed")
                }
#else
                MoreView()
#endif
            case .noticing: NoticingHealthView().id(model.activityConnectionVersion)
            case .costs: WorkspaceView(area: .costs)
            case .anomalies: WorkspaceView(area: .anomalies)
            case .improvements: WorkspaceView(area: .improvements)
            }
        }
        .toolbar(.visible, for: .navigationBar)
        .tint(AssistantTheme.accent(for: colorScheme))
    }

    private func errorBannerTopInset(
        safeAreaTopInset: CGFloat,
        isLandscape: Bool
    ) -> CGFloat {
        if model.presentedRoute != nil {
            // The banner is a root overlay, so it must sit below the visible
            // route title instead of covering it. Horizontal routes have a
            // shorter navigation bar clearance than the portrait treatment.
            return safeAreaTopInset + (isLandscape ? 68 : 48)
        }
        if isLandscape {
            // The crown occupies a side rail in horizontal mode, so the
            // chat error can live in the top margin without competing for the
            // same vertical pixels.
            return safeAreaTopInset + 12
        }
        // The banner hangs in the root stack, which ignores the top safe area,
        // so this is measured from the physical top edge — and both states have
        // something to clear there. Expanded, it is the crown's own surface.
        // Idle, it is the hardware Dynamic Island: the crown paints nothing, but
        // the pill does not go away, and the flat 4pt this used to return put
        // the warning glyph and the first words of every error behind it.
        return ActivityCrown.overlayTopInset(
            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize,
            isExpanded: model.activityThought != nil,
            safeAreaTopInset: safeAreaTopInset
        )
    }

    private func errorBanner(_ notice: AssistantErrorNotice) -> some View {
        AssistantErrorBanner(
            notice: notice,
            retry: model.errorRetry.map { retry in
                {
                    model.dismissError()
                    Task { @MainActor in await retry() }
                }
            },
            dismiss: model.dismissError
        )
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
    }

    private var launchView: some View {
        ZStack {
            AssistantTheme.stage(for: colorScheme).ignoresSafeArea()
            VStack(spacing: 16) {
                Image(systemName: "brain.head.profile")
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(AssistantTheme.onPrimary(for: colorScheme))
                    .frame(width: 48, height: 48)
                    .background(AssistantTheme.accent(for: colorScheme), in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityHidden(true)
                Text("Assistant").assistantTextStyle(.largeTitle)
                Text("Connecting to your assistant")
                    .assistantTextStyle(.supporting)
                    .frame(minHeight: 44)
            }
            .foregroundStyle(AssistantTheme.stageStrong)
            .padding(.horizontal, 24)
            .multilineTextAlignment(.center)
            .accessibilityElement(children: .combine)
        }
        .ignoresSafeArea(.container)
    }
}

private struct ActivityCrownPlacement: ViewModifier {
    let isLandscape: Bool
    let islandTopInset: CGFloat
    let safeAreaLeadingInset: CGFloat
    let safeAreaTrailingInset: CGFloat

    func body(content: Content) -> some View {
        if isLandscape {
            let islandOnLeadingEdge = safeAreaLeadingInset > safeAreaTrailingInset
            HStack(spacing: 0) {
                if islandOnLeadingEdge {
                    content
                    Spacer(minLength: 0)
                } else {
                    Spacer(minLength: 0)
                    content
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
            .padding(.leading, islandOnLeadingEdge ? max(12, safeAreaLeadingInset - 4) : 12)
            .padding(.trailing, islandOnLeadingEdge ? 12 : max(12, safeAreaTrailingInset - 4))
            .padding(.vertical, 12)
        } else {
            content
                .padding(.top, islandTopInset)
        }
    }
}

private struct NotificationSavedCardView: View {
    @Environment(AppModel.self) private var model
    let card: SavedCardRecord

    var body: some View {
        ScrollView {
            if let parsed = MessageResponseCard(part: card.messagePart) {
                SavedResponseCard(card: parsed, refresh: { id, revision in
                    await model.refreshSavedCard(id: id, revisionId: revision)
                }) {
                    if await model.dismissCard(card) { model.present(.cards) }
                }
                .padding(16)
            } else {
                ContentUnavailableView("Card unavailable", systemImage: "rectangle.stack")
            }
        }
        .navigationTitle("Card")
        .assistantSubmenuChrome()
    }
}

struct CardsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.scenePhase) private var scenePhase
    @State private var pollingPaused = false
    @State private var pollingGeneration = 0

    private var refreshPollingKey: String {
        guard scenePhase == .active else { return "inactive" }
        return model.savedCards.filter { $0.refreshState == "refreshing" }.map(\.id).sorted().joined(separator: ",")
            + ":\(pollingGeneration)"
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if pollingPaused {
                    Label("The refresh is taking longer. Pull down to check again.", systemImage: "clock")
                        .font(.caption)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                NavigationLink {
                    SituationPacksView()
                } label: {
                    Label("Situation packs", systemImage: "square.stack.3d.up")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                if model.savedCards.isEmpty {
                    ContentUnavailableView(
                        "No active cards",
                        systemImage: "rectangle.stack",
                        description: Text("Ask about a booking, event, delivery, or score—or let the assistant notice one from connected mail.")
                    )
                    .frame(minHeight: 320)
                } else {
                    ForEach(model.savedCards) { card in
                        if let parsed = MessageResponseCard(part: card.messagePart) {
                            SavedResponseCard(card: parsed, refresh: { id, revision in
                                await model.refreshSavedCard(id: id, revisionId: revision)
                            }) {
                                _ = await model.dismissCard(card)
                            }
                        }
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: isLandscape ? 760 : .infinity, alignment: .leading)
        }
        .navigationTitle("Cards")
        .assistantSubmenuChrome()
        .refreshable {
            pollingPaused = false
            _ = await model.refreshCards()
            pollingGeneration += 1
        }
        .task { _ = await model.refreshCards() }
        .task(id: refreshPollingKey) {
            guard scenePhase == .active else { return }
            pollingPaused = false
            var failures = 0
            for attempt in 0..<12 {
                guard model.savedCards.contains(where: { $0.refreshState == "refreshing" }) else { return }
                let delay = attempt < 3 ? 2 : min(30, PollingPolicy.idleIntervalSeconds(unchangedPolls: attempt - 3))
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                if await model.refreshCards(reportFailure: false) { failures = 0 } else { failures += 1 }
                if failures >= 3 { break }
            }
            pollingPaused = model.savedCards.contains { $0.refreshState == "refreshing" }
        }
    }

    private var isLandscape: Bool { verticalSizeClass == .compact }
}

/// One paper surface, including its quiet trailing archive action. The rich
/// card supplies content only here, avoiding a second rounded card and seam.
struct SavedResponseCard: View {
    let card: MessageResponseCard
    var refresh: ((String, String?) async -> String?)? = nil
    let dismiss: () async -> Void
    @State private var dismissing = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: AssistantTheme.cardCornerRadius, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            RichResponseCards(cards: [card], onRefresh: refresh)
                .environment(\.responseCardIsEmbedded, true)
            Divider().padding(.horizontal, 20)
            HStack {
                Spacer(minLength: 0)
                Button {
                    guard !dismissing else { return }
                    dismissing = true
                    Task {
                        await dismiss()
                        dismissing = false
                    }
                } label: {
                    HStack(spacing: 6) {
                        if dismissing { ProgressView().controlSize(.mini) }
                        else { Image(systemName: "archivebox") }
                        Text(dismissing ? "Dismissing…" : "Dismiss")
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .background(AssistantTheme.sunken(for: colorScheme).opacity(0.6), in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(dismissing)
                .accessibilityHint("Removes this card from saved cards")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(AssistantTheme.raised(for: colorScheme), in: shape)
        .clipShape(shape)
        .overlay { shape.strokeBorder(AssistantTheme.ink(for: colorScheme).opacity(0.09), lineWidth: 0.8) }
    }
}

/// A quiet, readable status card shared by every screen's actionable failures.
struct AssistantErrorBanner: View {
    let notice: AssistantErrorNotice
    var retry: (() -> Void)?
    let dismiss: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: notice.systemImage)
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .frame(width: 28, height: 28)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(notice.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
                    Text(notice.message)
                        .font(.footnote)
                        .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                if !dynamicTypeSize.isAccessibilitySize {
                    dismissButton
                }
            }
            if retry != nil || dynamicTypeSize.isAccessibilitySize {
                AssistantFlowLayout(spacing: 10) {
                    if let retry {
                        Button("Try again", systemImage: "arrow.clockwise", action: retry)
                            .buttonStyle(AssistantActionButtonStyle(kind: .secondary))
                    }
                    if dynamicTypeSize.isAccessibilitySize { dismissButton }
                }
            }
        }
        .padding(14)
        .background(AssistantTheme.raised(for: colorScheme),
                    in: RoundedRectangle(cornerRadius: AssistantTheme.panelCornerRadius))
        .overlay {
            RoundedRectangle(cornerRadius: AssistantTheme.panelCornerRadius)
                .strokeBorder(AssistantTheme.inkMuted(for: colorScheme).opacity(contrast == .increased ? 0.6 : 0.2),
                              lineWidth: contrast == .increased ? 1.5 : 1)
        }
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.18 : 0.06), radius: 8, y: 3)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("assistant.error-banner")
    }

    private var dismissButton: some View {
        Button(action: dismiss) {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .semibold))
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, compact: true))
        .accessibilityLabel("Dismiss message")
    }
}

/// One status surface for all ordinary edits, including after a sheet closes.
/// This observes the outbox itself so save progress does not invalidate chat.
struct MobileSaveFeedback: View {
    let store: OptimisticEditStore
    @Environment(\.colorScheme) private var colorScheme
    @State private var showingChanges = false

    var body: some View {
        Group {
            if !store.failures.isEmpty {
                Button { showingChanges = true } label: {
                    Label(store.failures.count == 1 ? "A change needs attention" : "\(store.failures.count) changes need attention",
                          systemImage: "exclamationmark.arrow.trianglehead.2.clockwise.rotate.90")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(.regularMaterial, in: Capsule())
                }
                .accessibilityIdentifier("assistant.save.review")
            } else if store.pendingCount > 0 || store.needsRefresh {
                HStack(spacing: 8) {
                    if store.pendingCount > 0 { ProgressView().controlSize(.small) }
                    else { Image(systemName: "checkmark") }
                    Text(store.pendingCount > 0 ? "Saving changes…" : "Saved · updating view")
                        .font(.subheadline)
                    if store.pendingCount == 0 {
                        Button("Refresh") { store.refreshConfirmed() }.font(.subheadline.weight(.semibold))
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(.regularMaterial, in: Capsule())
                .accessibilityIdentifier("assistant.save.status")
            }
        }
        .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        .sheet(isPresented: $showingChanges) {
            NavigationStack {
                List {
                    ForEach(store.failures) { failure in
                        Section(failure.title) {
                            Text(failure.message)
                            if !failure.draft.isEmpty {
                                Text(failure.draft).textSelection(.enabled)
                            }
                            if failure.canRetry {
                                Button("Retry save", systemImage: "arrow.clockwise") { store.retry(failure.id) }
                                    .disabled(!store.canRetry(failure.id))
                            } else {
                                Text("Check the current information before adding this again. Your submitted text is kept here for copying.")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                            Button("Discard saved draft", role: .destructive) { store.dismissFailure(failure.id) }
                        }
                    }
                }
                .navigationTitle("Unsynced changes")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showingChanges = false } } }
                .onChange(of: store.failures.count) { _, count in if count == 0 { showingChanges = false } }
            }
        }
    }
}
