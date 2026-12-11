import SwiftUI

#if DEBUG
/// Root only selects this wrapper for an explicitly isolated localhost review.
struct MoreSettingsVisualReview: View {
    let screen: String
    @Environment(AppModel.self) private var model
    var body: some View {
        Group {
            switch screen {
            case "tools": MCPConnectionsView()
            case "appearance": AppearanceSettingsScreen()
            case "reminders": RemindersView()
            case "agent":
                if let settings = model.workspace?.settings.agent { AgentSettingsEditor(settings: settings) }
                else { AssistantLoadingState(title: "Loading settings") }
            case "calendars": PhoneCalendarsView()
            default: MoreView(detailed: true)
            }
        }
        .navigationBarBackButtonHidden(true)
        .task { _ = await model.refreshWorkspace() }
    }
}
#endif

struct MoreView: View {
    private let phoneCalendarStore: PhoneCalendarStore?
    private let detailed: Bool

    init(phoneCalendarStore: PhoneCalendarStore? = nil, detailed: Bool = false) {
        self.phoneCalendarStore = phoneCalendarStore
        self.detailed = detailed
    }
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject private var notifications = NotificationManager.shared
    @AppStorage(AppModel.shareLocationKey) private var shareLocation = false
    @AppStorage(AppModel.arrivalNudgesKey) private var arrivalNudges = false
    @AppStorage(SpeechSettings.speakRepliesKey) private var speakReplies = false
    @AppStorage(SpeechSettings.paceKey) private var speechPace = SpeechPace.default
    @AppStorage(SpeechSettings.voiceKey) private var speechVoice = ""
    @ObservedObject private var locations = LocationManager.shared
    @State private var showingAgentSettings = false
    @State private var settingsActionInFlight: String?
    @State private var policyPendingDeletion: WorkspacePolicy?
    @State private var isLoadingSettings = false
    @State private var settingsLoadFailed = false
    @State private var settingsActionFailed = false
    /// The voices installed for this language, best first. Read once the screen
    /// appears rather than on every redraw — the answer only changes when the
    /// owner leaves for Settings and downloads one.
    @State private var voiceChoices: [SpeechVoices.Candidate] = []

    #if ASSISTANT_UI_TEST_FIXTURES
    private var fixturePhoneHealthSettings: PhoneHealthSettings?

    init(fixturePhoneHealthSettings: PhoneHealthSettings) {
        self.phoneCalendarStore = nil
        self.detailed = false
        self.fixturePhoneHealthSettings = fixturePhoneHealthSettings
    }
    #endif

    private var phoneHealthSettings: PhoneHealthSettings? {
        #if ASSISTANT_UI_TEST_FIXTURES
        fixturePhoneHealthSettings
        #else
        .live
        #endif
    }

    var body: some View {
        AssistantEditor {
          if !detailed {
            Group {
                VStack(spacing: 16) {
                    AssistantGroupedSection(title: "Assistant", padded: false) {
                        Button { showingAgentSettings = true } label: {
                            AssistantRow(title: "Assistant settings", detail: "Preferences for your assistant", showsChevron: true)
                        }.buttonStyle(.plain).disabled(model.workspace == nil)
                        AssistantDivider()
                        NavigationLink { RemindersView() } label: {
                            AssistantRow(title: "Reminders", detail: "Upcoming and recurring", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { PhoneCalendarsView(store: phoneCalendarStore) } label: {
                            AssistantRow(title: "iPhone calendars", detail: "Local display and optional sharing", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { ConnectionView(isOnboarding: false) } label: {
                            AssistantRow(title: "Assistant server", detail: "Manage your connection", showsChevron: true)
                        }.buttonStyle(.plain)
                    }
                    AssistantGroupedSection(title: "Services", padded: false) {
                        NavigationLink { NoticingHealthView().id(model.activityConnectionVersion) } label: {
                            AssistantRow(title: "Noticing", detail: "What the assistant is watching", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        if let phoneHealthSettings {
                            NavigationLink {
                                PhoneHealthView(
                                    timeZone: model.bootstrap.flatMap { TimeZone(identifier: $0.conversation.agentTimezone) }
                                        ?? .autoupdatingCurrent,
                                    settings: phoneHealthSettings
                                )
                            } label: {
                                AssistantRow(title: "Health summaries", detail: "Optional sleep and activity", showsChevron: true)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("phone-health.open")
                            .id("phone-health.open")
                            AssistantDivider()
                        }
#if DEBUG
                        if model.canPreviewDerivedHealth {
                            NavigationLink { DerivedHealthView().id(model.activityConnectionVersion) } label: {
                                AssistantRow(title: "Health sharing preview", detail: "Debug preview", showsChevron: true)
                            }.buttonStyle(.plain)
                            AssistantDivider()
                        }
#endif
                        NavigationLink { GoogleCalendarConnectionView() } label: {
                            AssistantRow(title: "Google Calendar", detail: "Optional read-only connection", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { AIProvidersView() } label: {
                            AssistantRow(title: "AI providers", detail: "Models and credentials", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { CallsView() } label: {
                            AssistantRow(title: "Calls", detail: "Phone-call history", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { MCPConnectionsView() } label: {
                            AssistantRow(title: "Connected tools", detail: "Manage connections", showsChevron: true)
                        }.buttonStyle(.plain)
                    }
                    AssistantGroupedSection(title: "More", padded: false) {
                        NavigationLink { AppearanceSettingsScreen() } label: {
                            AssistantRow(title: "Appearance", detail: "Light, dark or system", showsChevron: true)
                        }.buttonStyle(.plain)
                        AssistantDivider()
                        NavigationLink { MoreView(detailed: true) } label: {
                            AssistantRow(title: "More settings", detail: "Appearance, speech, permissions and workspace", showsChevron: true)
                        }.buttonStyle(.plain)
                    }
                }
            }
            if settingsLoadFailed {
                AssistantLoadFailureState(
                    title: "Couldn’t refresh assistant settings",
                    message: model.workspace == nil ? "Try again to load your preferences and rules." : "Your previous settings are shown.",
                    retry: { Task { await reloadSettings() } }
                )
            }
          } else {
            if settingsLoadFailed {
                AssistantLoadFailureState(
                    title: "Couldn’t refresh assistant settings",
                    message: model.workspace == nil ? "Try again to load your preferences and rules." : "Your previous settings are shown. You can keep editing while we reconnect.",
                    retry: { Task { await reloadSettings() } }
                )
            } else if model.workspace == nil {
                ProgressView("Loading assistant settings")
            }
            if settingsActionFailed {
                AssistantInlineFailure(message: "Couldn’t confirm that change. Try again or pull to refresh your settings.")
            }

            AssistantGroupedSection(title: "Notifications") {
                notificationRow
                Text("Get an alert when background work finishes or needs a decision. Notification previews stay private.")
                    .font(.footnote).foregroundStyle(.secondary)
            }

            AssistantGroupedSection(title: "Speech") {
                Toggle("Speak replies aloud", isOn: $speakReplies)
                speechPacePicker
                if voiceChoices.count > 1 {
                    speechVoicePicker
                }
                if let best = voiceChoices.first, !best.isNatural {
                    voiceQualityHint
                }
                Text("Speak replies aloud reads new replies through the speaker, even with the ringer off. Long-press a reply to hear it once.")
                    .font(.footnote).foregroundStyle(.secondary)
            }

            if let conversation = model.activeConversation ?? model.bootstrap?.conversation,
               !conversation.models.isEmpty {
                AssistantGroupedSection(title: "Current chat") {
                    Picker(
                        "Model",
                        selection: Binding(
                            get: { conversation.conversation.modelOverride ?? "" },
                            set: { value in
                                guard !model.isSending else { return }
                                performSettingsAction("chat-model", requiresWorkspace: false) {
                                    await model.changeConversationModel(value.isEmpty ? nil : value)
                                }
                            }
                        )
                    ) {
                        Text("Automatic").tag("")
                        ForEach(conversation.models) { option in
                            Text(option.label).tag(option.id)
                        }
                    }
                    .disabled(settingsActionInFlight != nil || model.isSending)
                    .accessibilityHint(model.isSending ? "Finish or stop the current reply before changing its model." : "")
                    if model.isSending {
                        Text("Finish or stop the current reply before changing its model.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            AssistantGroupedSection(title: "Assistant context") {
                Toggle(isOn: $shareLocation) {
                    Label("Share iPhone location", systemImage: "location")
                }
                Toggle(isOn: $arrivalNudges) {
                    Label("Generic arrival nudges", systemImage: "location.circle")
                }
                .disabled(!shareLocation)
                .onChange(of: arrivalNudges) { _, enabled in
                    model.arrivalNudgesPreferenceChanged()
                    if enabled { Task { await model.shareLocationIfEnabled(force: true) } }
                }
                // Turning the intent on is what triggers the permission prompt
                // — never the app launch.
                .onChange(of: shareLocation) { _, on in
                    model.locationSharingPreferenceChanged(enabled: on)
                    if !on { arrivalNudges = false }
                    if on {
                        locations.requestAccess()
                        Task { await model.shareLocationIfEnabled(force: true) }
                    }
                }
                if shareLocation && locations.accessDenied {
                    Button {
                        locations.openSystemSettings()
                    } label: {
                        Label("Location access is off — open Settings", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(AssistantTheme.warningInk(for: colorScheme))
                    }
                }
                Text("Arrival nudges use foreground location only. Background location monitoring remains paused.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                Text("Location sharing sends a ping to your own server for current-location answers. The server keeps pings for its configured retention period (3 days by default, adjustable by the owner); it is not saved as personal memory. Generic arrival nudges are a separate opt-in. Their opaque source reference expires after 5 minutes; the durable task contains no coordinates or venue name. Turn either option off at any time.")
                    .font(.footnote).foregroundStyle(.secondary)
            }

            // The lower-traffic work areas. The pull-up menu stays at eight
            // primary destinations; these open from here instead.
            AssistantGroupedSection(title: "Workspace", padded: false) {
                NavigationLink { WorkspaceView(area: .capabilities) } label: {
                    AssistantRow(title: "Capabilities", systemImage: "puzzlepiece.extension", showsChevron: true)
                }.buttonStyle(.plain)
                AssistantDivider()
                NavigationLink { WorkspaceView(area: .documents) } label: {
                    AssistantRow(title: "Documents", systemImage: "doc.text", showsChevron: true)
                }.buttonStyle(.plain)
                AssistantDivider()
                NavigationLink { WorkspaceView(area: .skills) } label: {
                    AssistantRow(title: "Skills", systemImage: "lightbulb", showsChevron: true)
                }.buttonStyle(.plain)
                AssistantDivider()
                NavigationLink { WorkspaceView(area: .costs) } label: {
                    AssistantRow(title: "Costs", systemImage: "dollarsign.circle", showsChevron: true)
                }.buttonStyle(.plain)
                AssistantDivider()
                NavigationLink { WorkspaceView(area: .anomalies) } label: {
                    AssistantRow(title: "Anomalies", systemImage: "exclamationmark.triangle", showsChevron: true)
                }.buttonStyle(.plain)
                AssistantDivider()
                NavigationLink { WorkspaceView(area: .improvements) } label: {
                    AssistantRow(title: "Improvements", systemImage: "arrow.triangle.2.circlepath", showsChevron: true)
                }.buttonStyle(.plain)
            }

            if model.workspace?.isSectionAvailable("settings") == false {
                WorkspaceAvailabilityNotice(title: "Settings")
            } else if let settings = model.workspace?.settings {
                AssistantGroupedSection(title: "Automations") {
                    if settings.visibleAutomations.isEmpty {
                        Label("No automations configured", systemImage: "clock")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(settings.visibleAutomations) { schedule in
                            scheduleRow(schedule)
                        }
                    }
                    if settings.goalAutomationCount > 0 {
                        Label(
                            "\(settings.goalAutomationCount) goal \(settings.goalAutomationCount == 1 ? "automation" : "automations") managed from Goals",
                            systemImage: "scope"
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                }

                AssistantGroupedSection(title: "Standing approvals") {
                    if settings.policies.isEmpty {
                        Label("No standing rules", systemImage: "checkmark.shield")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(settings.policies) { policy in
                            policyRow(policy)
                        }
                    }
                    Text("Enabled rules let the assistant take these actions without asking each time. Pausing or removing one rule stops that rule; another rule may still allow the same action.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
          }
        }
        .scrollContentBackground(.hidden)
        .navigationTitle(detailed ? "More settings" : "More")
        .assistantSubmenuChrome(scrollsUnderHeader: true)
        .refreshable { await reloadSettings() }
        .task {
            if detailed {
                refreshVoiceChoices()
                async let notificationStatus: Void = notifications.refreshAuthorizationStatus()
                if model.workspace == nil { await reloadSettings() }
                await notificationStatus
            } else if model.workspace == nil {
                await reloadSettings()
            }
        }
        // Downloading a voice happens in Settings, not here. Coming back to
        // this screen is the moment to notice that one arrived.
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            if detailed {
                refreshVoiceChoices()
                Task { await notifications.refreshAuthorizationStatus() }
            }
            SpeechPlayer.shared.voicePreferenceChanged()
        }
        .confirmationDialog(
            "Delete standing approval?",
            isPresented: Binding(
                get: { policyPendingDeletion != nil },
                set: { if !$0 { policyPendingDeletion = nil } }
            ),
            titleVisibility: .visible,
            presenting: policyPendingDeletion
        ) { policy in
            Button(policy.toolName == "phone.call" ? "Remove permission" : "Delete rule", role: .destructive) {
                performSettingsAction(policy.id) { await model.deletePolicy(policy) }
            }
        } message: { policy in
            if policy.toolName == "phone.call" {
                Text("This removes the saved permission for \(policy.phoneCallRecipient ?? "this uninterpreted phone scope").")
            } else {
                Text("This removes “\(policy.displayName)”.")
            }
        }
        .sheet(isPresented: $showingAgentSettings) {
            if model.workspace?.isSectionAvailable("settings") != false,
               let settings = model.workspace?.settings.agent {
                NavigationStack { AgentSettingsEditor(settings: settings) }
            } else {
                NavigationStack { WorkspaceAvailabilityNotice(title: "Settings").padding() }
            }
        }
    }

    private func reloadSettings() async {
        guard !isLoadingSettings, settingsActionInFlight == nil else { return }
        isLoadingSettings = true
        let refreshed = await model.refreshWorkspace()
        isLoadingSettings = false
        guard !Task.isCancelled else { return }
        settingsLoadFailed = !refreshed
    }

    private func performSettingsAction(_ id: String, requiresWorkspace: Bool = true, action: @escaping () async -> Bool) {
        guard settingsActionInFlight == nil, !(requiresWorkspace && (model.workspace == nil)) else { return }
        settingsActionFailed = false
        settingsActionInFlight = id
        Task {
            settingsActionFailed = !(await action())
            settingsActionInFlight = nil
        }
    }

    /// A voice the owner picked can be deleted from Settings while the choice
    /// is still stored here. Fall back to "best installed" rather than showing
    /// a picker with nothing selected.
    private func refreshVoiceChoices() {
        voiceChoices = SpeechVoices.choices()
        if !speechVoice.isEmpty, !voiceChoices.contains(where: { $0.identifier == speechVoice }) {
            speechVoice = ""
        }
    }

    /// Segments are quick at ordinary sizes. A native menu keeps every label
    /// and the current value readable when the owner enlarges text.
    private var speechPacePicker: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                pacePicker.pickerStyle(.menu)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Speed")
                    pacePicker.pickerStyle(.segmented).labelsHidden()
                }
                .padding(.vertical, 2)
            }
        }
        .onChange(of: speechPace) { _, _ in SpeechPlayer.shared.preview() }
    }

    private var pacePicker: some View {
        Picker("Speed", selection: $speechPace) {
            ForEach(SpeechPace.allCases) { pace in Text(pace.label).tag(pace) }
        }
    }

    /// Which of the installed voices to use. "Best installed" is the default
    /// and stays right as voices are added, but a phone with two natural
    /// voices on it has a preference worth having.
    private var speechVoicePicker: some View {
        Picker("Voice", selection: $speechVoice) {
            Text("Best installed").tag("")
            ForEach(voiceChoices, id: \.identifier) { voice in
                Text("\(voice.name) · \(voice.qualityLabel)").tag(voice.identifier)
            }
        }
        .onChange(of: speechVoice) { _, _ in
            SpeechPlayer.shared.voicePreferenceChanged()
            SpeechPlayer.shared.preview()
        }
    }

    /// The good voices are neural, and an app cannot fetch them — only the
    /// owner can, from Settings. Say so once, here, rather than letting anyone
    /// conclude the assistant simply sounds like this.
    private var voiceQualityHint: some View {
        VStack(alignment: .leading, spacing: 7) {
            Label("Only the compact voice is installed", systemImage: "waveform")
            Text("Settings › Accessibility › Spoken Content › Voices has the natural ones. Download one for your language and the assistant will use it automatically.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private var notificationRow: some View {
        switch notifications.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            Button {
                notifications.openSystemSettings()
            } label: {
                notificationStatusLabel(title: "Assistant notifications", value: "On", icon: "bell.badge.fill")
            }
        case .denied:
            Button {
                notifications.openSystemSettings()
            } label: {
                notificationStatusLabel(title: "Assistant notifications", value: "Off", icon: "bell.slash")
            }
        case .notDetermined:
            VStack(alignment: .leading, spacing: 7) {
                Button {
                    Task { await notifications.requestAuthorization() }
                } label: {
                    if notifications.isRequestingAuthorization {
                        Label("Turning on notifications", systemImage: "bell.badge")
                    } else {
                        Label("Turn on notifications", systemImage: "bell.badge")
                    }
                }
                .disabled(notifications.isRequestingAuthorization)

                if let error = notifications.authorizationError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        @unknown default:
            EmptyView()
        }
    }

    private func notificationStatusLabel(title: String, value: String, icon: String) -> some View {
        HStack {
            Label(title, systemImage: icon)
            Spacer(minLength: 12)
            Text(value)
                .foregroundStyle(.secondary)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title), \(value)")
        .accessibilityHint("Opens iOS notification settings")
    }

    @ViewBuilder
    private var assistantIdentity: some View {
        HStack(spacing: 12) {
            AssistantGlyph(systemName: "slider.horizontal.3", tint: AssistantTheme.accent(for: colorScheme))
            VStack(alignment: .leading, spacing: 4) {
                Text(model.agentName)
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Language, time zone, and signature")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
        }
    }

    private var usesAccessibilityLayout: Bool { dynamicTypeSize.isAccessibilitySize }

    // Labels arrive with the payload from the server's own dictionaries, so
    // the phone and the web dashboard describe the same job the same way.
    @ViewBuilder
    private func scheduleRow(_ schedule: WorkspaceSchedule) -> some View {
        let detail = VStack(alignment: .leading, spacing: 3) {
            Text(schedule.displayName)
            Text(
                schedule.enabled
                    ? schedule.nextRunAt.map { "Next \(relative($0))" } ?? "Preparing next run"
                    : "Paused"
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }

        Toggle(
            isOn: Binding(
                get: { schedule.enabled },
                set: { enabled in
                    performSettingsAction(schedule.id) { await model.setSchedule(schedule, enabled: enabled) }
                }
            )
        ) { detail }
        .disabled(settingsActionInFlight != nil || model.workspace == nil)
    }

    @ViewBuilder
    private func policyRow(_ policy: WorkspacePolicy) -> some View {
        if policy.toolName == "phone.call" {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Call · \(policy.phoneCallRecipient ?? "Saved scope unavailable")")
                        .font(.body.weight(.medium))
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Text(policy.phoneCallState ?? "Saved scope unavailable")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(policy.phoneCallLimitLine ?? "Saved scope unavailable · duration and expiry unavailable")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                policyScopeDetails(policy)
                if needsNewPhonePermissionReview(policy) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Button("Review a new permission") { model.present(.approvals) }
                            .buttonStyle(.borderless)
                        Text("from a pending owner call. This saved rule stays unchanged.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 44, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    if policy.enabled {
                        Button {
                            performSettingsAction(policy.id) {
                                await model.setPolicy(policy, enabled: false)
                            }
                        } label: {
                            Text("Pause rule")
                                .frame(minHeight: 44)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .buttonStyle(.bordered)
                        .disabled(settingsActionInFlight != nil || model.workspace == nil)
                    }
                    policyActions(policy)
                }
            }
        } else if usesAccessibilityLayout {
            VStack(alignment: .leading, spacing: 8) {
                Text(policy.displayName)
                    .font(.body.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                Text("Allow automatically")
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 8) {
                    policyToggle(policy) { Text("Allow automatically") }
                        .labelsHidden()
                    Spacer(minLength: 0)
                    policyActions(policy)
                }
                policyScopeDetails(policy)
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 8) {
                    policyToggle(policy) {
                        Text(policy.displayName)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    policyActions(policy)
                }
                policyScopeDetails(policy)
            }
        }
    }

    @ViewBuilder
    private func policyScopeDetails(_ policy: WorkspacePolicy) -> some View {
        if let presentation = policy.phoneCallPresentation, presentation.kind == "same_brief" {
            PhoneCallPolicyScopePresentation(
                policyId: policy.id,
                presentation: presentation,
                savedLabel: policy.label
            )
        } else if policy.toolName == "phone.call" {
            DisclosureGroup("Permission details") {
                VStack(alignment: .leading, spacing: 6) {
                    if policy.phonePermissionKind == "owner_number" {
                        Text(policy.scope ?? "Saved scope unavailable.")
                        if policy.templateKey == "phone.call.owner_action.v2" {
                            Text("Only eligible direct requests from you to call this number, within these limits, can use this permission. Future eligible calls may cover different topics or use different scripts and may share personal information from available context. Anyone may answer.")
                        } else {
                            Text("Requests that add a topic, script, or other instructions still need approval for that call.")
                        }
                        Text("The saved number match does not verify who controls it or who answers the call.")
                    } else {
                        Text("Saved scope unavailable. This rule cannot be interpreted.")
                        if let raw = policy.opaqueDetails ?? policy.phoneCallPresentation?.details {
                            Text(raw).font(.caption.monospaced()).textSelection(.enabled)
                        }
                    }
                }
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            }
            .font(.caption)
        } else {
            Text(policy.scope ?? policy.toolName.sentenceCaseIdentifier)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func needsNewPhonePermissionReview(_ policy: WorkspacePolicy) -> Bool {
        !policy.enabled || ["Expired", "Unavailable", "Saved scope unavailable"].contains(policy.phoneCallState ?? "")
    }

    private func policyToggle<Label: View>(
        _ policy: WorkspacePolicy,
        @ViewBuilder label: () -> Label
    ) -> some View {
        Toggle(isOn: Binding(
            get: { policy.enabled },
            set: { enabled in
                performSettingsAction(policy.id) { await model.setPolicy(policy, enabled: enabled) }
            }
        ), label: label)
        .accessibilityLabel(policy.displayName)
        .accessibilityHint(policyAccessibilityHint(policy))
        .disabled(settingsActionInFlight != nil || model.workspace == nil)
    }

    private func policyAccessibilityHint(_ policy: WorkspacePolicy) -> String {
        guard let presentation = policy.phoneCallPresentation else {
            return policy.scope ?? policy.toolName.sentenceCaseIdentifier
        }
        guard presentation.kind == "same_brief" else {
            return "Saved phone-call scope is not interpreted. Expand to read the saved rule data."
        }
        let duration = presentation.maxMinutes.map { "up to \($0) minutes" } ?? "duration unavailable"
        let context = presentation.mayShare ?? "Not specified"
        let goal = presentation.goal ?? "Not specified"
        let mayAgreeTo = presentation.mayAgreeTo ?? "Not specified"
        let instructions = presentation.mustNot ?? "Not specified"
        let language = presentation.language ?? "Not specified"
        let voicemail: String
        switch presentation.voicemailMode {
        case "leave_message": voicemail = "leave a voicemail"
        case "hang_up": voicemail = "hang up on voicemail"
        default: voicemail = "voicemail condition unavailable"
        }
        let savedMessage: String
        if presentation.voicemailMode == "hang_up",
           let message = presentation.voicemailMessage,
           !message.isEmpty
        {
            savedMessage = " Saved voicemail message (not used when hanging up): \(message)."
        } else {
            savedMessage = ""
        }
        return "\(presentation.recipient ?? "Recipient unavailable"), \(duration), exact approved brief. Goal: \(goal). Context from the approved brief: \(context). May agree to: \(mayAgreeTo). Instructions in approved brief: \(instructions). Language: \(language). Voicemail: \(voicemail).\(savedMessage)"
    }

    private func policyActions(_ policy: WorkspacePolicy) -> some View {
        Menu {
            Button(policy.toolName == "phone.call" ? "Remove permission" : "Delete rule", systemImage: "trash", role: .destructive) {
                policyPendingDeletion = policy
            }
        } label: {
            AssistantActionMenuLabel(isUpdating: settingsActionInFlight == policy.id)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(policy.toolName == "phone.call" ? "Permission actions for \(policy.phoneCallRecipient ?? "saved phone scope")" : "Actions for \(policy.displayName)")
        .disabled(settingsActionInFlight != nil || model.workspace == nil)
    }

}

struct PhoneCallPolicyScopePresentation: View {
    let policyId: String
    let presentation: WorkspacePhoneCallPolicyPresentation
    let savedLabel: String?
    @State private var callBriefExpanded: Bool

    init(
        policyId: String,
        presentation: WorkspacePhoneCallPolicyPresentation,
        savedLabel: String? = nil,
        initiallyExpanded: Bool = false
    ) {
        self.policyId = policyId
        self.presentation = presentation
        self.savedLabel = savedLabel
        _callBriefExpanded = State(initialValue: initiallyExpanded)
    }

    private func value(_ field: String?) -> String {
        guard let field, !field.isEmpty else { return "Not specified" }
        return field
    }

    private var voicemailLabel: String {
        switch presentation.voicemailMode {
        case "leave_message": "Leave a voicemail"
        case "hang_up": "Hang up on voicemail"
        default: "Voicemail condition unavailable"
        }
    }

    var body: some View {
        Group {
            if presentation.kind == "same_brief" {
                DisclosureGroup("Permission details", isExpanded: $callBriefExpanded) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("This rule repeats one exact approved call brief. A different topic or script requires a new review.")
                            .font(.caption)
                        Text("The saved number is the destination; a number match does not verify who answers.")
                            .font(.caption)
                        if let savedLabel, savedLabel != "Repeat approved call" {
                            policyCondition("Saved title", savedLabel)
                        }
                        if let contactName = presentation.contactName, !contactName.isEmpty {
                            policyCondition("Saved recipient label", contactName)
                        }
                        policyCondition("Recipient", value(presentation.recipient))
                        policyCondition("Goal", value(presentation.goal))
                        policyCondition("Maximum duration", presentation.maxMinutes.map { "\($0) minutes" } ?? "Unavailable")
                        policyCondition("Context from the approved brief", value(presentation.mayShare))
                        policyCondition("May agree to", value(presentation.mayAgreeTo))
                        policyCondition("Instructions in approved brief", value(presentation.mustNot))
                        policyCondition("Language", value(presentation.language))
                        policyCondition("Voicemail", voicemailLabel)
                        if presentation.voicemailMode == "leave_message" {
                            policyCondition("Exact voicemail message", value(presentation.voicemailMessage))
                        } else if presentation.voicemailMode == "hang_up",
                                  !(presentation.voicemailMessage?.isEmpty ?? true) {
                            policyCondition(
                                "Saved voicemail message (not used when hanging up)",
                                value(presentation.voicemailMessage)
                            )
                        }
                    }
                    .padding(.top, 6)
                }
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("assistant.settings.policy.\(policyId).callBrief")
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Saved phone-call scope (not interpreted)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                    DisclosureGroup("Show saved rule data") {
                        Text(presentation.details ?? "No saved rule data is available.")
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                    }
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: 44, alignment: .leading)
                    .accessibilityIdentifier("assistant.settings.policy.\(policyId).opaqueDetails")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func policyCondition(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label).font(.caption2.weight(.semibold))
            Text(value).font(.caption).textSelection(.enabled)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AppearanceSettingsScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(AssistantAppearance.defaultsKey) private var appearance = AssistantAppearance.light

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: "Appearance") {
            Text("Choose the appearance used in the app.").assistantTextStyle(.supporting)
            HStack(spacing: 0) {
                ForEach(AssistantAppearance.allCases) { option in
                    Button { appearance = option } label: {
                        Text(option.label)
                            .font(.subheadline.weight(appearance == option ? .semibold : .regular))
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .foregroundStyle(appearance == option ? Color.white : AssistantTheme.inkMuted(for: colorScheme))
                            .background(appearance == option ? AssistantTheme.accent(for: colorScheme) : .clear, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(appearance == option ? .isSelected : [])
                }
            }
            .padding(4)
            .background(AssistantTheme.fieldBackground(for: colorScheme), in: RoundedRectangle(cornerRadius: 24))
            Text("Current appearance: \(appearance.label)")
                .assistantTextStyle(.supporting)
            Text("System follows this iPhone’s appearance setting.")
                .assistantTextStyle(.supporting).foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Appearance")
        .assistantSubmenuChrome()
    }
}

private struct RemindersView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var removalInFlight: String?
    @State private var isLoading = false
    @State private var loadFailed = false
    @State private var removalFailed = false

    private var reminders: [WorkspaceReminder] {
        model.workspace?.settings.reminders ?? []
    }

    var body: some View {
        AssistantEditor {
            if loadFailed {
                AssistantLoadFailureState(
                    title: "Couldn’t refresh reminders",
                    message: model.workspace == nil ? "Try again to check your active reminders." : "Previous reminders are shown. Refresh before removing one.",
                    retry: { Task { await load() } }
                )
            }
            if removalFailed {
                AssistantInlineFailure(message: "Couldn’t confirm removal. Refresh to check whether the reminder is still active.")
            }
            if model.workspace?.isSectionAvailable("settings") == false {
                    WorkspaceAvailabilityNotice(title: "Reminders")
            } else if (model.workspace == nil || (isLoading && reminders.isEmpty)) && !loadFailed {
                ProgressView("Loading reminders")
            } else if reminders.isEmpty && !loadFailed {
                AssistantGroupedSection(title: "Upcoming and recurring", systemImage: "bell") {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("No active reminders").assistantTextStyle(.title)
                        Text("Ask in chat to be reminded once, daily, or on selected days.")
                            .assistantTextStyle(.supporting)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            } else if !reminders.isEmpty {
                AssistantGroupedSection(title: "Upcoming and recurring", systemImage: "bell", padded: false) {
                    ForEach(Array(reminders.enumerated()), id: \.element.id) { index, reminder in
                        if index > 0 { AssistantDivider() }
                        reminderRow(reminder)
                    }
                }
                Text("Removing a reminder stops queued and future alerts. Earlier chat messages stay in the conversation.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .scrollContentBackground(.hidden)
        .navigationTitle("Reminders")
        .assistantSubmenuChrome()
        .refreshable { await load() }
        // Reminders are often created in Chat immediately before this route is
        // opened. Always refresh on appearance so the projection reflects the
        // server mutation rather than the last workspace snapshot.
        .task { await load() }

    }

    private func reminderRow(_ reminder: WorkspaceReminder) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: reminder.repeats ? "repeat" : "bell")
                    .font(.system(size: 20))
                    .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    Text(reminder.text)
                        .font(.body.weight(.medium))
                        .fixedSize(horizontal: false, vertical: true)
                    Text(reminderDetail(reminder))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            // Trailing-aligned to match the standing-approvals row: a
            // compact secondary action rather than a left-hugging control
            // stranded under the full row width.
            AssistantConfirmationButton("Remove", hint: "Stops queued and future reminder alerts.", compact: true) {
                guard removalInFlight == nil, !isLoading, !loadFailed else { return }
                removalInFlight = reminder.id
                removalFailed = !(await model.deleteReminder(reminder))
                removalInFlight = nil
            }
            .disabled(removalInFlight != nil || isLoading || loadFailed)
            .accessibilityLabel("Remove reminder: \(reminder.text)")
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(24)
    }

    private func load() async {
        guard !isLoading, removalInFlight == nil else { return }
        isLoading = true
        let refreshed = await model.refreshWorkspace()
        isLoading = false
        guard !Task.isCancelled else { return }
        loadFailed = !refreshed
        if refreshed { removalFailed = false }
    }

    private func reminderDetail(_ reminder: WorkspaceReminder) -> String {
        if reminder.isDelivering { return "Delivering now · \(reminder.repeats ? "Repeats" : "Once")" }
        let cadence = reminder.repeats ? "Repeats" : "Once"
        guard let nextRunAt = reminder.nextRunAt else { return cadence }
        return "\(cadence) · Next \(relative(nextRunAt))"
    }
}

private struct AgentSettingsEditor: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var timezone: String
    @State private var locale: String
    @State private var signature: String
    @State private var isSaving = false
    @State private var saveFailed = false

    init(settings: WorkspaceAgentSettings) {
        _timezone = State(initialValue: settings.timezone)
        _locale = State(initialValue: settings.locale)
        _signature = State(initialValue: settings.signature)
    }

    var body: some View {
        AssistantEditor {
            AssistantGroupedSection(title: "Assistant settings", padded: false) {
                SearchableSettingsPicker("Time zone", kind: .timeZone, selection: $timezone)
                    .padding(24)
                AssistantDivider()
                SearchableSettingsPicker("Language and region", kind: .languageRegion, selection: $locale)
                    .padding(24)
                AssistantDivider()
                VStack(alignment: .leading, spacing: 24) {
                    Button("Use this iPhone’s settings", systemImage: "iphone") {
                        timezone = TimeZone.current.identifier
                        locale = Locale.current.identifier(.bcp47)
                    }
                    .frame(minHeight: 44, alignment: .leading)
                    AssistantField("Email signature") {
                        AssistantTextField("Email signature", text: $signature, axis: .vertical)
                            .lineLimit(2...6)
                    }
                }
                .padding(24)
            }
            if saveFailed {
                AssistantInlineFailure(message: "Couldn’t save your preferences. Your entries are kept; try again.")
            }
        }
        .disabled(isSaving)
        .navigationTitle("Assistant settings")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(isSaving)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel("Cancel")
                    .disabled(isSaving)
            }.sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: { Image(systemName: "checkmark") }
                    .buttonStyle(AssistantToolbarButtonStyle())
                    .accessibilityLabel(isSaving ? "Saving" : "Save")
                    .disabled(isSaving || timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || locale.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.sharedBackgroundVisibility(.hidden)
        }
    }

    private func save() {
        guard !isSaving else { return }
        isSaving = true
        saveFailed = false
        Task {
            let saved = await model.updateAgentSettings(
                .init(timezone: timezone.trimmingCharacters(in: .whitespacesAndNewlines), locale: locale.trimmingCharacters(in: .whitespacesAndNewlines), signature: signature)
            )
            isSaving = false
            saveFailed = !saved
            if saved { dismiss() }
        }
    }
}

private struct McpOAuthViewIdentity: Hashable {
    let connection: McpSignInOptionsIdentity
    let ownerVersion: Int
}

/// Owner-managed remote tool servers. Connection discovery is intentionally
/// separate from tool use: a server can describe its tools here, but every
/// later invocation follows the owner's normal approval and autonomy policy.
struct MCPConnectionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var name = ""
    @State private var endpoint = ""
    @State private var bearerToken = ""
    @State private var isAdding = false
    @State private var workingConnectionID: String?
    @State private var showingAddConnection = false
    @State private var isLoading = false
    @State private var loadFailed = false
    @State private var hasLoaded = false
    @State private var actionFailed = false
    @State private var actionNotice: String?
    @FocusState private var focusedField: MCPField?

    private var usesAccessibilityLayout: Bool { dynamicTypeSize.isAccessibilitySize }

    var body: some View {
        GeometryReader { viewport in
            let safeAreaViewportWidth = max(
                0,
                viewport.size.width - viewport.safeAreaInsets.leading - viewport.safeAreaInsets.trailing
            )
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    AssistantGroupedSection { introduction }
                    if loadFailed {
                        AssistantLoadFailureState(
                            title: "Couldn’t refresh connected tools",
                            message: hasLoaded || !model.mcpConnections.isEmpty ? "Previous connections are shown. Refresh before changing them." : "Try again to check your connections.",
                            retry: { Task { await load() } }
                        )
                    }
                    if let actionNotice {
                        Text(actionNotice).font(.footnote).foregroundStyle(.secondary)
                            .assistantPanel(in: colorScheme)
                    }
                    if actionFailed {
                        AssistantInlineFailure(message: "Couldn’t confirm that change. Your entries are kept. Try again or pull to refresh.")
                            .assistantPanel(in: colorScheme)
                    }
                    if isLoading && !hasLoaded && model.mcpConnections.isEmpty {
                        AssistantLoadingState(title: "Loading connected tools")
                    } else if model.mcpConnections.isEmpty && !loadFailed && hasLoaded {
                        AssistantEmptyState(
                            "No connected tools",
                            systemImage: "point.3.connected.trianglepath.dotted",
                            description: "Connect a tool service for your assistant to use."
                        )
                    } else {
                        AssistantGroupedSection(title: "Connected", padded: false) {
                            ForEach(Array(model.mcpConnections.enumerated()), id: \.element.id) { index, connection in
                                if index > 0 { AssistantDivider() }
                                connectionCard(connection, viewportWidth: safeAreaViewportWidth)
                            }
                        }
                    }
                    addConnection
                }
                .padding(16)
                .padding(.bottom, 28)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            .background(AssistantTheme.canvas(for: colorScheme).ignoresSafeArea())
            .refreshable { await load() }
        }
        .navigationTitle("Connected tools")
        .assistantSubmenuChrome()
        .task { await load() }
    }

    private var introduction: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Connect services the assistant can use", systemImage: "checkmark.shield")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
            Text("MCP connects external tools to your assistant. Tool use follows your approval rules and autonomy settings.")
                .assistantTextStyle(.supporting)
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var addConnection: some View {
        AssistantGroupedSection {
        DisclosureGroup(isExpanded: $showingAddConnection) {
            VStack(alignment: .leading, spacing: 13) {

                mcpField("Name", placeholder: "e.g. Home Assistant", text: $name, field: .name)
                mcpField("MCP endpoint", placeholder: "https://example.com/mcp", text: $endpoint, field: .endpoint)
                AssistantField("Bearer token (optional)") { AssistantSecureField("Bearer token (optional)", text: $bearerToken)
                    .textContentType(.password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($focusedField, equals: .bearer)
                    .onSubmit(add)
                }

                Button(action: add) {
                    HStack(spacing: 8) {
                        if isAdding { ProgressView().controlSize(.small) }
                        Text(isAdding ? "Checking connection…" : "Add and inspect")
                        Spacer()
                        Image(systemName: "arrow.right")
                            .font(.caption.weight(.bold))
                    }
                    .frame(minHeight: 40)
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .primary))
                .tint(AssistantTheme.accent(for: colorScheme))
                .disabled(isAdding || workingConnectionID != nil || ((isLoading || loadFailed) && !hasLoaded) || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .buttonStyle(AssistantTactileButtonStyle(reduceMotion: reduceMotion, pressedScale: 0.99))

                Text("Only public HTTPS endpoints are accepted in production. Bearer tokens are encrypted on the server and never shown again.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 8)
            .disabled(isAdding)
        } label: {
            Label("Add a connection", systemImage: "plus.circle")
                .font(.headline)
        }
        .disclosureGroupStyle(AssistantEvidenceDisclosureStyle())
        }
    }

    private func mcpField(
        _ label: String,
        placeholder: String,
        text: Binding<String>,
        field: MCPField
    ) -> some View {
        AssistantField(label) {
            AssistantTextField(placeholder, text: text)
                .textContentType(field == .endpoint ? .URL : .organizationName)
                .keyboardType(field == .endpoint ? .URL : .default)
                .textInputAutocapitalization(field == .endpoint ? .never : .words)
                .autocorrectionDisabled(field == .endpoint)
                .submitLabel(.next)
                .focused($focusedField, equals: field)
                .onSubmit {
                    if field == .name { focusedField = .endpoint }
                    else { focusedField = .bearer }
                }
        }
    }

    private func connectionCard(_ connection: McpConnection, viewportWidth: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 0) {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: connection.statusIcon)
                    .font(.system(size: 20))
                    .foregroundStyle(statusColor(connection))
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(connection.name)
                        .font(.headline)
                    Text(connection.serverName.map { version in
                        connection.serverVersion.map { "\(version) · \($0)" } ?? version
                    } ?? connection.endpoint)
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                    .lineLimit(usesAccessibilityLayout ? nil : 1)
                }
                Spacer(minLength: 6)
                statusTag(connection)
            }

            if connection.status == "ready" {
                HStack(spacing: 10) {
                    Label("\(connection.tools.count) \(connection.tools.count == 1 ? "tool" : "tools")", systemImage: "wrench.and.screwdriver")
                    if let checked = connection.lastCheckedAt { Text(checkedAtLabel(checked)) }
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))

                if !connection.tools.isEmpty {
                    FlowLayout(spacing: 6) {
                        ForEach(connection.tools.prefix(5)) { tool in
                            Text(tool.name)
                                .font(.caption2.monospaced().weight(.medium))
                                .foregroundStyle(AssistantTheme.accent(for: colorScheme))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 7)
                                .background(AssistantTheme.accent(for: colorScheme).opacity(0.1), in: Capsule())
                        }
                        if connection.tools.count > 5 {
                            Text("+\(connection.tools.count - 5)")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 7)
                                .background(AssistantTheme.sunken(for: colorScheme), in: Capsule())
                        }
                    }
                }
            } else if let error = connection.lastError, !error.isEmpty {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.errorInk(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            McpSignInOptionsControl(connection: connection,
                disabled: workingConnectionID != nil || isAdding || isLoading || loadFailed)
            if model.mcpOAuthConfigured && connection.enabled {
                McpOAuthControl(connection: connection,
                                disabled: workingConnectionID != nil || isAdding || isLoading || loadFailed)
                    .id(McpOAuthViewIdentity(connection: McpSignInOptionsIdentity(connection),
                                             ownerVersion: model.activityConnectionVersion))
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { AssistantDivider() }
        connectionActions(connection, viewportWidth: viewportWidth)
            .padding(24)
        }
    }

    private func checkedAtLabel(_ value: String) -> String {
        guard let date = value.assistantDate else { return "Checked recently" }
        let seconds = max(0, Date().timeIntervalSince(date))
        if seconds < 60 { return "Checked just now" }
        return "Checked \(relative(value))"
    }

    @ViewBuilder
    private func connectionActions(_ connection: McpConnection, viewportWidth: CGFloat) -> some View {
        let isWorking = workingConnectionID == connection.id
        ConnectedToolActionRow(
            connection: connection,
            viewportWidth: viewportWidth,
            usesAccessibilityLayout: usesAccessibilityLayout,
            working: isWorking,
            disabled: workingConnectionID != nil || isAdding || ((isLoading || loadFailed) && !hasLoaded),
            onAction: { perform(connection, action: $0) },
            onRemove: {
                guard workingConnectionID == nil, !isAdding,
                      !(isLoading && !hasLoaded), !(loadFailed && !hasLoaded) else { return }
                workingConnectionID = connection.id
                actionNotice = nil
                actionFailed = !(await model.deleteMcpConnection(id: connection.id))
                workingConnectionID = nil
            }
        )
    }

    private func statusTag(_ connection: McpConnection) -> some View {
        Text(connection.statusLabel)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(statusColor(connection))
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(statusColor(connection).opacity(0.11), in: Capsule())
    }

    private func statusColor(_ connection: McpConnection) -> Color {
        switch connection.status {
        case "ready": AssistantTheme.success(for: colorScheme)
        case "checking": AssistantTheme.accent(for: colorScheme)
        case "disabled": AssistantTheme.inkMuted(for: colorScheme)
        case "error": AssistantTheme.errorInk(for: colorScheme)
        default: AssistantTheme.warning(for: colorScheme)
        }
    }

    private func add() {
        let candidateName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidateEndpoint = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isAdding, workingConnectionID == nil, !(isLoading && !hasLoaded), !(loadFailed && !hasLoaded), !candidateName.isEmpty, !candidateEndpoint.isEmpty else { return }
        focusedField = nil
        isAdding = true
        actionFailed = false
        actionNotice = nil
        Task {
            let added = await model.createMcpConnection(name: candidateName, endpoint: candidateEndpoint, bearerToken: bearerToken.isEmpty ? nil : bearerToken)
            if added {
                name = ""
                endpoint = ""
                bearerToken = ""
                showingAddConnection = false
            }
            actionFailed = !added
            isAdding = false
        }
    }

    private func perform(_ connection: McpConnection, action: String) {
        guard workingConnectionID == nil, !isAdding, !(isLoading && !hasLoaded), !(loadFailed && !hasLoaded) else { return }
        actionFailed = false
        actionNotice = nil
        workingConnectionID = connection.id
        Task {
            let result = await model.updateMcpConnection(id: connection.id, action: action)
            actionFailed = !result.updated
            if result.requiresReconnect {
                actionNotice = "To refresh this service’s tools, reconnect its browser sign-in. Saved authorization is kept."
            }
            workingConnectionID = nil
        }
    }

    private func load() async {
        guard !isLoading, !isAdding, workingConnectionID == nil else { return }
        hasLoaded = hasLoaded || model.mcpConnectionsLoaded
        isLoading = true
        let refreshed = await model.refreshMcpConnections()
        isLoading = false
        guard !Task.isCancelled else { return }
        loadFailed = !refreshed
        if refreshed {
            if !hasLoaded && model.mcpConnections.isEmpty { showingAddConnection = true }
            hasLoaded = true
            actionFailed = false
        }
    }
}

struct ConnectedToolActionRow: View {
    @ScaledMetric(relativeTo: .subheadline) private var iconTextSpacing: CGFloat = 8
    let connection: McpConnection
    let viewportWidth: CGFloat
    let usesAccessibilityLayout: Bool
    let working: Bool
    let disabled: Bool
    let onAction: (String) -> Void
    let onRemove: () async -> Void
#if DEBUG
    let layoutReporter: (@MainActor ([String: CGRect]) -> Void)?
    let initiallyArmedForLayoutReview: Bool
    let confirmationLabelReporter: (@MainActor (String) -> Void)?

    init(
        connection: McpConnection,
        viewportWidth: CGFloat,
        usesAccessibilityLayout: Bool,
        working: Bool,
        disabled: Bool,
        onAction: @escaping (String) -> Void,
        onRemove: @escaping () async -> Void,
        layoutReporter: (@MainActor ([String: CGRect]) -> Void)? = nil,
        initiallyArmedForLayoutReview: Bool = false,
        confirmationLabelReporter: (@MainActor (String) -> Void)? = nil
    ) {
        self.connection = connection
        self.viewportWidth = viewportWidth
        self.usesAccessibilityLayout = usesAccessibilityLayout
        self.working = working
        self.disabled = disabled
        self.onAction = onAction
        self.onRemove = onRemove
        self.layoutReporter = layoutReporter
        self.initiallyArmedForLayoutReview = initiallyArmedForLayoutReview
        self.confirmationLabelReporter = confirmationLabelReporter
    }
#else
    init(
        connection: McpConnection,
        viewportWidth: CGFloat,
        usesAccessibilityLayout: Bool,
        working: Bool,
        disabled: Bool,
        onAction: @escaping (String) -> Void,
        onRemove: @escaping () async -> Void
    ) {
        self.connection = connection
        self.viewportWidth = viewportWidth
        self.usesAccessibilityLayout = usesAccessibilityLayout
        self.working = working
        self.disabled = disabled
        self.onAction = onAction
        self.onRemove = onRemove
    }
#endif

    var body: some View {
        Group {
            if usesAccessibilityLayout || viewportWidth <= 360 {
                VStack(spacing: 8) {
                    actionButton("Refresh", icon: "arrow.clockwise", action: "refresh", prominent: true, checksIntrinsicWidth: false)
                    toggleButton(checksIntrinsicWidth: false)
                    deleteButton(checksIntrinsicWidth: false)
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        actionButton("Refresh", icon: "arrow.clockwise", action: "refresh", prominent: true, checksIntrinsicWidth: true)
                            .frame(maxWidth: .infinity)
                        toggleButton(checksIntrinsicWidth: true)
                            .frame(maxWidth: .infinity)
                        deleteButton(checksIntrinsicWidth: true)
                            .frame(maxWidth: .infinity)
                    }

                    VStack(spacing: 8) {
                        actionButton("Refresh", icon: "arrow.clockwise", action: "refresh", prominent: true, checksIntrinsicWidth: false)
                        toggleButton(checksIntrinsicWidth: false)
                        deleteButton(checksIntrinsicWidth: false)
                    }
                }
            }
        }
#if DEBUG
        .background {
            if layoutReporter != nil { measureFrame("row.container") }
        }
        .onPreferenceChange(ConnectedToolActionLayoutPreferenceKey.self) { layoutReporter?($0) }
#endif
    }

    @ViewBuilder
    private func actionButton(
        _ title: String,
        icon: String,
        action: String,
        prominent: Bool,
        checksIntrinsicWidth: Bool
    ) -> some View {
        let id = prominent ? "refresh" : "toggle"
        let button = Button { onAction(action) } label: {
            actionButtonLabel(title, icon: icon, id: id, checksIntrinsicWidth: checksIntrinsicWidth)
        }
        .buttonStyle(AssistantActionButtonStyle(kind: prominent ? .primary : .secondary, fillsWidth: true, minimumHeight: 48))
        .tint(prominent ? AssistantTheme.accent(for: colorScheme) : AssistantTheme.inkMuted(for: colorScheme))
        .disabled(working || disabled)
        .accessibilityIdentifier("connected-tools.\(id)")
#if DEBUG
        measured(button, id: "\(id).button")
#else
        button
#endif
    }

    @ViewBuilder
    private func toggleButton(checksIntrinsicWidth: Bool) -> some View {
        actionButton(
            connection.enabled ? "Pause" : "Enable",
            icon: connection.enabled ? "pause.fill" : "play.fill",
            action: connection.enabled ? "disable" : "enable",
            prominent: false,
            checksIntrinsicWidth: checksIntrinsicWidth
        )
    }

    private func actionButtonLabel(_ title: String, icon: String, id: String, checksIntrinsicWidth: Bool) -> some View {
        ZStack {
            ForEach(Array([
                ("arrow.clockwise", "Refresh"),
                ("pause.fill", "Pause"),
                ("play.fill", "Enable"),
                ("arrow.clockwise", "Working…"),
                ("trash", "Remove"),
                ("checkmark", "Confirm?")
            ].enumerated()), id: \.offset) { reservation in
                HStack(spacing: iconTextSpacing) {
                    AssistantIntrinsicActionGlyph(systemImage: reservation.element.0, working: reservation.element.1 == "Working…")
                    Text(reservation.element.1)
                }
                .hidden()
            }
            let glyph = AssistantIntrinsicActionGlyph(systemImage: icon, working: working)
#if DEBUG
                .reportingIntrinsicLayout(layoutReporter.map { report in
                    { symbol, frame in report(["\(id).intrinsic.\(symbol)": frame]) }
                })
#endif
            let text = Text(working ? "Working…" : title)
                .fixedSize(horizontal: checksIntrinsicWidth, vertical: true)
#if DEBUG
            let measuredGlyph = measured(glyph, id: "\(id).glyph")
            let measuredText = measured(text, id: "\(id).text")
#else
            let measuredGlyph = glyph
            let measuredText = text
#endif
            let visibleGroup = HStack(spacing: iconTextSpacing) {
                measuredGlyph
                measuredText
            }
#if DEBUG
            measured(visibleGroup, id: "\(id).group")
#else
            visibleGroup
#endif
        }
        .fixedSize(horizontal: checksIntrinsicWidth, vertical: false)
    }

    private func deleteButton(checksIntrinsicWidth: Bool) -> some View {
        let button = AssistantConfirmationButton(
            "Remove",
            hint: "Deletes \(connection.name), its tools, and saved credential.",
            fillsWidth: true,
            minimumHeight: 48,
            reservedWidthLabels: ["Refresh", "Pause", "Enable", "Working…"],
            checksIntrinsicWidth: checksIntrinsicWidth,
            centersReservedGroup: true
        ) {
            await onRemove()
        }
#if DEBUG
        let seededButton = initiallyArmedForLayoutReview ? button.initiallyArmedForLayoutReview() : button
        let observedButton = seededButton
            .reportingConfirmationLabel(confirmationLabelReporter)
            .reportingLayout(layoutReporter.map { report in
                { component, frame in report(["remove.\(component)": frame]) }
            })
#else
        let observedButton = button
#endif
        let control = observedButton
            .disabled(working || disabled)
            .accessibilityIdentifier("connected-tools.remove")
#if DEBUG
        return measured(control, id: "remove.button")
#else
        return control
#endif
    }

    @Environment(\.colorScheme) private var colorScheme

#if DEBUG
    private func measureFrame(_ id: String) -> some View {
        GeometryReader { proxy in
            Color.clear.preference(
                key: ConnectedToolActionLayoutPreferenceKey.self,
                value: [id: proxy.frame(in: .global)]
            )
        }
    }

    @ViewBuilder
    private func measured<Content: View>(_ content: Content, id: String) -> some View {
        if layoutReporter != nil {
            content.background { measureFrame(id) }
        } else {
            content
        }
    }
#endif
}

#if DEBUG
private struct ConnectedToolActionLayoutPreferenceKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]

    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, latest in latest })
    }
}
#endif

private enum MCPField: Hashable {
    case name
    case endpoint
    case bearer
}

/// A wrapping row for compact tool names. Unlike a horizontal scroller, all
/// discovered capabilities remain visible at once and retain their reading
/// order when Dynamic Type grows.
private struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let width = proposal.width ?? .greatestFiniteMagnitude
        var cursorX: CGFloat = 0
        var cursorY: CGFloat = 0
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            let nextX = cursorX > 0 ? cursorX + spacing + size.width : size.width
            if cursorX > 0, nextX > width {
                cursorX = 0
                cursorY += lineHeight + spacing
                lineHeight = 0
            }
            cursorX = cursorX > 0 ? cursorX + spacing + size.width : size.width
            lineHeight = max(lineHeight, size.height)
        }
        return CGSize(width: proposal.width ?? cursorX, height: cursorY + lineHeight)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var cursorX = bounds.minX
        var cursorY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if cursorX > bounds.minX, cursorX + size.width > bounds.maxX {
                cursorX = bounds.minX
                cursorY += lineHeight + spacing
                lineHeight = 0
            }
            subview.place(at: CGPoint(x: cursorX, y: cursorY), proposal: .unspecified)
            cursorX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

#if DEBUG
// Real private destinations exposed only to the isolated native screenshot suite.
extension MoreView {
    @MainActor static func visualReviewScreen(_ name: String, workspace: WorkspaceResponse) -> AnyView? {
        switch name {
        case "reminders": return AnyView(RemindersView())
        case "assistant-settings": return AnyView(AgentSettingsEditor(settings: workspace.settings.agent))
        case "connected-tools": return AnyView(MCPConnectionsView())
        default: return nil
        }
    }
}
#endif


struct NoticingHealthView: View {
    @Environment(AppModel.self) private var model
    @State private var health: NoticingHealth?
    @State private var loadFailed = false
    @FocusState private var editingDailyLimit: Bool

    var body: some View {
        AssistantSettingsList {
            QuietHoursSection(heldCount: health?.quietHoursHeld24h)
            DailyAlertLimitSection(
                heldCount: health?.dailyCapHeld24h,
                editingLimit: $editingDailyLimit
            )
            Section {
                NavigationLink("Pulse moment kinds") { PulseKindSettingsView() }
            }
            if let health {
                Section {
                    if let healthy = health.healthy {
                        Label {
                            Text(healthy ? "Checks are healthy" : "Checks need attention")
                        } icon: {
                            Image(systemName: healthy ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                                .foregroundStyle(healthy ? Color.green : Color.red)
                        }
                    } else {
                        Label("Overall status unavailable", systemImage: "questionmark.circle")
                    }
                }
                Section("Mail received in the last 7 days") {
                    LabeledContent("Received", value: String(health.mailReceived7d))
                    LabeledContent("Available to the assistant", value: String(health.mailScored7d))
                    LabeledContent("Finished processing", value: String(health.mailProcessed7d))
                    if let delayed = health.mailAwaitingAdmissionOver6h7d {
                        LabeledContent("In intake over 6 hours", value: String(delayed))
                    }
                    LabeledContent("Awaiting extraction over 6 hours", value: String(health.mailPendingOver6h7d))
                    if let lastMail = health.lastMailDate {
                        LabeledContent("Latest available mail") { observationTime(lastMail) }
                    }
                }
                Section("Morning brief") {
                    evidenceRow("Last run", status: health.briefing?.label ?? "Status unavailable",
                                date: health.briefing?.observationDate, timestampLabel: "Recorded")
                }
                if let checks = health.canaries {
                    Section("Checks and sources") {
                        evidenceRow("Pulse check", status: checks.pulse.label,
                                    date: checks.pulse.observationDate, timestampLabel: "Last completed")
                        evidenceRow("Google Calendar", status: checks.googleCalendar.label,
                                    date: checks.googleCalendar.observationDate, timestampLabel: "Recorded")
                        evidenceRow("Phone calendar", status: checks.phoneCalendar.label,
                                    date: checks.phoneCalendar.observationDate, timestampLabel: "Captured")
                        evidenceRow("Cached weather", status: checks.weather.label,
                                    date: checks.weather.observationDate, timestampLabel: "Fetched")
                        evidenceRow("Urgent texts", status: checks.urgentSms.label,
                                    date: checks.urgentSms.observationDate, timestampLabel: "Recorded")
                    }
                }
                Section("Budget") {
                    LabeledContent("Daily budget holds", value: health.dailyBudgetHoldsLabel)
                }
                Section("Last 24 hours") {
                    LabeledContent("Mail processing", value: health.mailExtraction24hLabel)
                    if let intake = health.mailEligibleIntake24h {
                        LabeledContent("Eligible mail received", value: String(intake))
                    }
                    if let completed = health.mailExtractionCompleted24h {
                        LabeledContent("Eligible mail processed", value: String(completed))
                    }
                    LabeledContent("Pulse notices saved", value: String(health.momentsDelivered24h))
                    LabeledContent("Phone alerts held", value: String(health.pingsHeld24h))
                }
                if !health.warnings.isEmpty {
                    Section("Needs attention") {
                        ForEach(health.warnings, id: \.self) { Text($0) }
                    }
                }
            } else if loadFailed {
                Section {
                    Text("Couldn’t load the noticing status.")
                    Button("Try again") { Task { await load() } }
                }
            } else {
                ProgressView("Checking noticing status")
            }
        }
        .navigationTitle("Noticing")
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editingDailyLimit = false }
            }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func evidenceRow(_ title: String, status: String, date: Date?, timestampLabel: String) -> some View {
        LabeledContent(title) {
            VStack(alignment: .trailing, spacing: 3) {
                Text(status)
                if let date { observationTime(date, label: timestampLabel) }
            }
            .multilineTextAlignment(.trailing)
        }
    }

    private func observationTime(_ date: Date, label: String? = nil) -> some View {
        let elapsed = AssistantFormatters.relative.localizedString(for: date, relativeTo: .now)
        let exact = date.formatted(date: .abbreviated, time: .shortened)
        return VStack(alignment: .trailing, spacing: 2) {
            Text(label.map { "\($0) \(elapsed)" } ?? elapsed)
            Text(exact)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.trailing)
        .accessibilityElement(children: .combine)
    }

    @MainActor private func load() async {
        do {
            let result = try await model.loadNoticingHealth()
            guard !Task.isCancelled else { return }
            health = result
            loadFailed = false
        } catch {
            guard !Task.isCancelled else { return }
            health = nil
            loadFailed = true
        }
    }
}

private struct QuietHoursSection: View {
    @Environment(AppModel.self) private var model
    let heldCount: Int?

    @State private var settings: QuietHoursSettings?
    @State private var enabled = false
    @State private var start = 22 * 60
    @State private var end = 7 * 60
    @State private var loadFailed = false
    @State private var saving = false
    @State private var saveMessage: String?
    @State private var saved = false

    private var draft: QuietHoursWindow {
        QuietHoursWindow(quietStartMin: enabled ? start : nil, quietEndMin: enabled ? end : nil)
    }

    var body: some View {
        Section {
            if let settings {
                Toggle("Quiet hours", isOn: $enabled)
                    .disabled(saving)
                if enabled {
                    // These values are wall-clock times. Use a fixed offset in
                    // the picker so DST and the phone's zone cannot shift them.
                    DatePicker("Starts", selection: clockTime($start), displayedComponents: .hourAndMinute)
                        .environment(\.timeZone, .gmt)
                        .disabled(saving)
                    DatePicker("Ends", selection: clockTime($end), displayedComponents: .hourAndMinute)
                        .environment(\.timeZone, .gmt)
                        .disabled(saving)
                    if start > end {
                        Text("Ends the next day.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else if start == end {
                        Text("Choose different start and end times.")
                            .font(.footnote)
                    }
                }
                LabeledContent("Time zone", value: settings.timezone.localizedName(
                    for: .generic, locale: .current
                ) ?? settings.timezone.identifier)
                Button {
                    Task { await save() }
                } label: {
                    if saving {
                        ProgressView("Saving quiet hours")
                    } else {
                        Text("Save quiet hours")
                    }
                }
                .disabled(saving || draft == settings.window || (enabled && start == end))
                if let saveMessage {
                    Text(saveMessage)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityAddTraits(.updatesFrequently)
                } else if saved {
                    Text("Quiet hours saved.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            } else if loadFailed {
                Text("Couldn’t load quiet hours.")
                Button("Try again") { Task { await load() } }
            } else {
                ProgressView("Loading quiet hours")
            }
            if let heldCount {
                LabeledContent("Alerts held by quiet hours (last 24 hours)", value: String(heldCount))
            }
        } footer: {
            Text("Quiet hours use your assistant’s time zone. Routine alerts can still appear in the app.")
        }
        .task { await load() }
        .onChange(of: draft) {
            if !saving {
                saved = false
                saveMessage = nil
            }
        }
    }

    private func clockTime(_ minutes: Binding<Int>) -> Binding<Date> {
        Binding {
            Date(timeIntervalSince1970: TimeInterval(minutes.wrappedValue * 60))
        } set: { value in
            let seconds = Int(value.timeIntervalSince1970.rounded())
            minutes.wrappedValue = ((seconds % 86400 + 86400) % 86400) / 60
        }
    }

    @MainActor private func load() async {
        loadFailed = false
        do {
            let result = try await model.loadQuietHours()
            guard !Task.isCancelled else { return }
            enabled = result.window.quietStartMin != nil
            if let startMin = result.window.quietStartMin, let endMin = result.window.quietEndMin {
                start = startMin
                end = endMin
            }
            settings = result
        } catch {
            guard !Task.isCancelled else { return }
            loadFailed = true
        }
    }

    @MainActor private func save() async {
        guard !saving, let settings, draft != settings.window, !enabled || start != end else { return }
        let submitted = draft
        saving = true
        saved = false
        saveMessage = nil
        defer { saving = false }
        do {
            let result = try await model.saveQuietHours(submitted)
            guard result.window == submitted else {
                saveMessage = "The server returned different quiet hours. Review your times and try again."
                return
            }
            self.settings = result
            saved = true
        } catch let APIError.server(status, _) where (400..<500).contains(status) {
            saveMessage = "The server rejected the change. You can try again."
        } catch {
            saveMessage = "Save couldn’t be confirmed. You can try again."
        }
    }
}

private struct DailyAlertLimitSection: View {
    @Environment(AppModel.self) private var model
    let heldCount: Int?
    let editingLimit: FocusState<Bool>.Binding

    @State private var settings: DailyAlertLimitSettings?
    @State private var draft = ""
    @State private var loadFailed = false
    @State private var saving = false
    @State private var feedback: String?

    private var newLimit: Int? {
        guard let value = Int(draft.trimmingCharacters(in: .whitespacesAndNewlines)),
              (1...100).contains(value) else { return nil }
        return value
    }

    var body: some View {
        Section {
            if let settings {
                switch settings.ambientDailyCap {
                case nil:
                    LabeledContent("Saved limit", value: "No custom limit")
                case 0:
                    LabeledContent("Saved limit", value: "Routine alerts paused")
                case let cap?:
                    LabeledContent("Saved limit", value: cap.formatted())
                }
                LabeledContent("Maximum per day") {
                    TextField("1–100", text: Binding(
                        get: { draft },
                        set: { draft = $0; feedback = nil }
                    ))
                    .keyboardType(.numberPad)
                    .multilineTextAlignment(.trailing)
                    .accessibilityLabel("Maximum routine alerts per day")
                    .accessibilityIdentifier("assistant.noticing.dailyAlertLimit")
                    .focused(editingLimit)
                    .disabled(saving)
                }
                if !draft.isEmpty && newLimit == nil {
                    Text("Enter a whole number from 1 to 100.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if saving {
                    ProgressView("Saving daily alert limit")
                } else {
                    Button("Save daily alert limit") {
                        guard let newLimit else { return }
                        Task { await save(newLimit) }
                    }
                    .disabled(newLimit == nil || newLimit == settings.ambientDailyCap)
                    if settings.ambientDailyCap != nil {
                        Button("Remove limit") { Task { await save(nil) } }
                    }
                }
                if let feedback {
                    Text(feedback)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            } else if loadFailed {
                Text("Couldn’t load the daily alert limit.")
                Button("Try loading the daily limit again") { Task { await load() } }
            } else {
                ProgressView("Loading daily alert limit")
            }
            if let heldCount {
                LabeledContent("Alerts held by the daily limit (last 24 hours)", value: heldCount.formatted())
            }
        } header: {
            Text("Daily alert limit")
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Limits routine phone alerts like briefs and reminders. Lower limits can also reduce Pulse notices in the app.")
                if let settings {
                    let zone = settings.timezone.localizedName(for: .generic, locale: .current)
                        ?? settings.timezone.identifier
                    Text("The allowance resets at midnight in \(zone).")
                }
            }
        }
        .task { await load() }
    }

    @MainActor private func load() async {
        loadFailed = false
        do {
            let result = try await model.loadDailyAlertLimit()
            guard !Task.isCancelled else { return }
            apply(result)
        } catch {
            guard !Task.isCancelled else { return }
            loadFailed = true
        }
    }

    @MainActor private func save(_ cap: Int?) async {
        guard !saving, let settings, settings.ambientDailyCap != cap else { return }
        editingLimit.wrappedValue = false
        saving = true
        feedback = nil
        defer { saving = false }
        do {
            let result = try await model.saveDailyAlertLimit(cap)
            guard result.ambientDailyCap == cap else {
                feedback = "The server returned a different limit. You can try again."
                return
            }
            apply(result)
            feedback = cap == nil ? "Daily alert limit removed." : "Daily alert limit saved."
        } catch let APIError.server(status, _) where (400..<500).contains(status) {
            feedback = "The server rejected the change. You can try again."
        } catch {
            feedback = "Save couldn’t be confirmed. You can try again."
        }
    }

    private func apply(_ result: DailyAlertLimitSettings) {
        settings = result
        draft = result.ambientDailyCap.flatMap { $0 > 0 ? String($0) : nil } ?? ""
    }
}

private struct PulseKindSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var settings: PulseKindSettings?
    @State private var changes: [String: Bool] = [:]
    @State private var loadFailed = false
    @State private var saving = false
    @State private var feedback: String?

    var body: some View {
        AssistantSettingsList {
            if let settings {
                Section {
                    ForEach(settings.kinds) { kind in
                        Toggle(kind.title, isOn: Binding(
                            get: { changes[kind.id] ?? kind.enabled },
                            set: { enabled in
                                changes[kind.id] = enabled == kind.enabled ? nil : enabled
                                feedback = nil
                            }
                        ))
                        .accessibilityIdentifier("assistant.pulse-kind.\(kind.id)")
                        .disabled(saving)
                    }
                } footer: {
                    Text("Turning a kind off stops new Pulse notices in the app and their phone alerts. Existing notices remain. Security incident notices, briefs, mail arrival alerts, and recovery notices have separate rules.")
                }
                Section {
                    if saving {
                        ProgressView("Saving Pulse moment kinds")
                    } else {
                        Button("Save Pulse moment kinds") { Task { await save() } }
                            .disabled(changes.isEmpty)
                    }
                    if let feedback {
                        Text(feedback)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .accessibilityAddTraits(.updatesFrequently)
                    }
                }
            } else if loadFailed {
                Section {
                    Text("Couldn’t load Pulse moment kinds.")
                    Button("Try loading again") { Task { await load() } }
                }
            } else {
                Section { ProgressView("Loading Pulse moment kinds") }
            }
        }
        .navigationTitle("Pulse moment kinds")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    @MainActor private func load() async {
        loadFailed = false
        do {
            let result = try await model.loadPulseKinds()
            guard !Task.isCancelled else { return }
            settings = result
            changes = [:]
            feedback = nil
        } catch {
            guard !Task.isCancelled else { return }
            loadFailed = true
        }
    }

    @MainActor private func save() async {
        guard !saving, !changes.isEmpty else { return }
        let submitted = changes
        saving = true
        feedback = nil
        defer { saving = false }
        do {
            let result = try await model.savePulseKinds(submitted)
            guard submitted.allSatisfy({ id, enabled in
                result.kinds.first(where: { $0.id == id })?.enabled == enabled
            }) else {
                feedback = "Save couldn’t be confirmed. Your changes are still here. Try again."
                return
            }
            settings = result
            changes = [:]
            feedback = "Pulse moment kinds saved."
        } catch let APIError.server(status, _) where (400..<500).contains(status) {
            feedback = "The server rejected the change. Your changes are still here. Try again."
        } catch {
            feedback = "Save couldn’t be confirmed. Your changes are still here. Try again."
        }
    }
}
