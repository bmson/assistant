import SwiftUI
import UIKit

@MainActor
struct GoogleCalendarConnectionView: View {
    @Environment(AppModel.self) private var model
    @State private var coordinator = GoogleCalendarConnectionCoordinator()
    @State private var window: UIWindow?
    @State private var confirmingDisconnect = false
    @State private var isVisible = false

    var body: some View {
        AssistantSettingsList {
            Section("Google Calendar") {
                Text("Optionally connect your Google Calendar to read events when answering calendar questions. Event creation, when available, needs separate permission and your approval. Gmail and Drive aren’t included.")
                    .font(.subheadline).foregroundStyle(.secondary)
                Text("Once connected, your personal Google account becomes the default for ordinary calendar questions. If personal access fails, Assistant won’t automatically fall back to the assistant account.")
                    .font(.subheadline).foregroundStyle(.secondary)
                if let status = coordinator.status {
                    if let account = status.account {
                        Text("Personal Google account").font(.caption).foregroundStyle(.secondary)
                        Text(account.email).textSelection(.enabled)
                        Text(status.isReady && !coordinator.couldNotCheck
                             ? (status.canCreateEvents ? "Connected · Read access and event creation" : "Connected · Read-only")
                             : statusLabel(status))
                            .font(.subheadline).foregroundStyle(.secondary)
                    } else {
                        Text(statusLabel(status)).font(.subheadline).foregroundStyle(.secondary)
                    }
                    if status.configured {
                        Button(status.account == nil ? "Connect Google Calendar" : "Reconnect Google Calendar") {
                            guard let window else { return }
                            Task { await coordinator.connect(anchor: window) }
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: status.isReady ? .secondary : .primary, fillsWidth: true, minimumHeight: 44))
                        .disabled(coordinator.isBusy || window == nil || coordinator.couldNotCheck)
                        if status.canRequestEventCreation && !coordinator.couldNotCheck {
                            Text("Allow event creation for \(status.account?.email ?? "this personal account"). Read access works without this permission. You’ll still review each event’s calendar, title, time and guests before it’s created.")
                                .font(.subheadline).foregroundStyle(.secondary)
                            Button("Allow event creation") {
                                guard let window else { return }
                                Task { await coordinator.upgradeWriteAccess(anchor: window) }
                            }
                            .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true, minimumHeight: 44))
                            .disabled(coordinator.isBusy || window == nil)
                            .accessibilityIdentifier("google-calendar-allow-event-creation")
                        }
                        if status.canCreateEvents && !coordinator.couldNotCheck {
                            Text("Event creation is allowed for this personal account. Each event still needs your approval in Assistant.")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                        if status.isReady && !coordinator.couldNotCheck {
                            Text("Ask your assistant about upcoming events or your agenda. Calendar answers use this Google account.")
                                .font(.subheadline).foregroundStyle(.secondary)
                            Button("Open chat") { model.returnToChat() }
                                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 44))
                        } else if status.canRetryCalendarInChat && !coordinator.couldNotCheck {
                            Text("Ask a calendar question in chat to retry existing access without another sign-in. Refresh connection status only checks the saved status.")
                                .font(.subheadline).foregroundStyle(.secondary)
                            Button("Try Calendar in chat") { model.returnToChat() }
                                .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 44))
                                .disabled(coordinator.isBusy)
                        }
                        if status.account != nil && !coordinator.couldNotCheck {
                            NavigationLink("Household calendar") {
                                GoogleHouseholdCalendarView()
                            }
                        }
                    } else {
                        Text("Google Calendar connection isn’t configured on your assistant server yet. You can keep using Assistant without it.")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    if status.account != nil {
                        Button("Disconnect Google Calendar", role: .destructive) { confirmingDisconnect = true }
                            .buttonStyle(AssistantActionButtonStyle(kind: .destructive, fillsWidth: true, minimumHeight: 44))
                            .disabled(coordinator.isBusy || coordinator.couldNotCheck)
                    } else {
                        Text("You can still explicitly ask to read the assistant account’s calendar. Assistant won’t automatically fall back to that account.")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                } else if coordinator.isBusy {
                    ProgressView("Checking Google Calendar")
                } else if model.googleCalendarRequestContext() == nil {
                    Text("Connect to your assistant server to manage this optional connection.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                if coordinator.isBusy && coordinator.status != nil {
                    ProgressView("Checking connection…")
                }
                if coordinator.couldNotCheck {
                    AssistantInlineFailure(message: "Couldn’t check your Google Calendar connection. Any previous account shown was last confirmed earlier.")
                }
                if let notice = coordinator.notice {
                    Text(notice).font(.subheadline).foregroundStyle(.secondary).accessibilityIdentifier("google-calendar-notice")
                }
                Button("Refresh connection status") { Task { await coordinator.refresh() } }
                    .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 44))
                    .disabled(coordinator.isBusy || model.googleCalendarRequestContext() == nil)
            }
        }
        .navigationTitle("Google Calendar")
        .assistantSubmenuChrome()
        .background(AssistantWindowReader(window: $window).frame(width: 0, height: 0))
        .task(id: model.activityConnectionVersion) {
            isVisible = true
            let context = model.googleCalendarRequestContext()
            coordinator.bind(service: context?.client) {
                guard let context else { return false }
                return isVisible && model.googleCalendarConnectionIsCurrent(context)
            }
            await coordinator.refresh()
        }
        .refreshable { await coordinator.refresh() }
        .onChange(of: coordinator.notice) { _, notice in
            if isVisible, let notice { AccessibilityNotification.Announcement(notice).post() }
        }
        .onChange(of: coordinator.couldNotCheck) { _, failed in
            if isVisible, failed {
                AccessibilityNotification.Announcement("Couldn’t check your Google Calendar connection. Refresh to check again.").post()
            }
        }
        .onDisappear {
            isVisible = false
            coordinator.unbind()
        }
        .confirmationDialog(
            "Disconnect \(coordinator.status?.account?.email ?? "Google Calendar")?",
            isPresented: $confirmingDisconnect,
            titleVisibility: .visible
        ) {
            Button("Disconnect", role: .destructive) { Task { await coordinator.disconnect() } }
        } message: {
            Text("This stops new calendar reads and event creation from this account. Your assistant account and iPhone calendar sharing stay as they are. You can still explicitly ask to read the assistant account’s calendar; there is no automatic fallback.")
        }
    }

    private func statusLabel(_ status: GoogleCalendarStatus) -> String {
        if coordinator.couldNotCheck { return "Couldn’t check connection" }
        switch status.state {
        case "unconfigured": return "Not configured"
        case "disconnected": return "Not connected"
        case "reconnect_required": return "Reconnect required"
        case "provider_unavailable": return "Google Calendar is temporarily unavailable"
        default: return "Connection could not be verified"
        }
    }
}

struct AssistantWindowReader: UIViewRepresentable {
    @Binding var window: UIWindow?

    final class Probe: UIView {
        var changed: ((UIWindow?) -> Void)?
        override func didMoveToWindow() { super.didMoveToWindow(); changed?(window) }
    }

    func makeUIView(context: Context) -> Probe {
        let probe = Probe()
        probe.isUserInteractionEnabled = false
        probe.changed = { value in
            DispatchQueue.main.async { window = value }
        }
        return probe
    }

    func updateUIView(_ view: Probe, context: Context) {}
}

@MainActor
private struct GoogleHouseholdCalendarView: View {
    private struct SharingRefresh: Equatable {
        let connectionVersion: Int
        let scenePhase: ScenePhase
    }

    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var setup: GoogleHouseholdCalendarSetup?
    @State private var draft: [String: GoogleHouseholdCalendarPurpose] = [:]
    @State private var subjectDraft: [String: [String]] = [:]
    @State private var attendeeDraft: [String: [GoogleHouseholdCalendarAttendee]] = [:]
    @State private var clearBindings: Set<String> = []
    @State private var driverEdits: [String: GoogleHouseholdUsualDriver.Edit] = [:]
    @State private var preview: GoogleHouseholdCalendarPreview?
    @State private var notice: String?
    @State private var operation: UUID?
    @State private var rotaCandidate: GoogleHouseholdCalendarSetup.Source?
    @State private var confirmRota = false
    @State private var rotaReadback: GoogleOnCallReadback?
    @State private var loadedConnectionVersion: Int?
    @State private var sharing: GoogleHouseholdCalendarSetup.ParticipantSharing?
    @State private var sharingConnectionVersion: Int?

    var body: some View {
        AssistantSettingsList {
            if let sharing, sharingConnectionVersion == model.activityConnectionVersion {
                Section("Other adult’s calendar sharing") {
                    if sharing.state == "unavailable" {
                        Text("Couldn’t check sharing")
                            .accessibilityIdentifier("household-participant-sharing-state")
                    } else {
                        LabeledContent("Settings preview", value: sharing.settings.readback)
                            .accessibilityIdentifier("household-participant-sharing-state")
                        if let agenda = sharing.agenda {
                            LabeledContent("Agenda", value: agenda.readback)
                                .accessibilityIdentifier("household-participant-sharing-agenda")
                        }
                        if let briefing = sharing.briefing {
                            LabeledContent("Scheduled briefing", value: briefing.readback)
                                .accessibilityIdentifier("household-participant-sharing-briefing")
                        }
                        LabeledContent("Caregiver coverage", value: sharing.coverageReadback)
                            .accessibilityIdentifier("household-participant-sharing-coverage")
                    }
                    if let url = model.googleCalendarRequestContext()?.client.householdCalendarSharingSettingsURL {
                        Link("Manage sharing in web Settings", destination: url)
                    }
                    Text("Only the adult who owns the calendar can choose what to share for each use. Caregiver coverage can share busy times only.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }

            Section {
                if let notice {
                    AssistantInlineFailure(message: notice)
                }
                if let setup {
                    if let remaining = setup.remaining {
                        Text(countLabel(remaining, total: setup.calendars.count))
                            .accessibilityIdentifier("household-calendar-remaining")
                    } else {
                        Text("The full calendar list is unavailable. Reload to continue.")
                    }
                    ForEach(setup.calendars) { source in
                        Picker(source.name, selection: Binding(
                            get: { draft[source.id] },
                            set: { purpose in
                                draft[source.id] = purpose
                                subjectDraft.removeValue(forKey: source.id)
                                attendeeDraft.removeValue(forKey: source.id)
                                driverEdits.removeValue(forKey: source.id)
                            }
                        )) {
                            Text("Unclassified").tag(nil as GoogleHouseholdCalendarPurpose?)
                            if source.canShowDetails {
                                Text("Household").tag(Optional(GoogleHouseholdCalendarPurpose.household))
                                if setup.extendedPurposesAvailable == true || source.purpose == .school {
                                    Text("School").tag(Optional(GoogleHouseholdCalendarPurpose.school))
                                }
                                if setup.extendedPurposesAvailable == true || source.purpose == .activity {
                                    Text("Activity").tag(Optional(GoogleHouseholdCalendarPurpose.activity))
                                }
                                if setup.extendedPurposesAvailable == true || source.purpose == .holidays {
                                    Text("Holidays").tag(Optional(GoogleHouseholdCalendarPurpose.holidays))
                                }
                            }
                            if source.canShowBusy {
                                Text("Work · Free/busy only").tag(Optional(GoogleHouseholdCalendarPurpose.workFreeBusy))
                            }
                            if source.purpose == .onCall {
                                Text("On-call rota").tag(Optional(GoogleHouseholdCalendarPurpose.onCall))
                            }
                            Text("Ignore").tag(Optional(GoogleHouseholdCalendarPurpose.ignore))
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("household-calendar-source-\(source.id)")
                        .disabled(setup.remaining == nil || operation != nil || source.purpose == .onCall)
                        if setup.remaining != nil, let people = setup.people,
                           source.canShowDetails, let purpose = draft[source.id],
                           purpose != .workFreeBusy, purpose != .ignore, purpose != .onCall {
                            attributionEditor(
                                for: source, account: setup.accountEmail, people: people,
                                showCalendarID: setup.calendars.filter { $0.name == source.name }.count > 1
                            )
                                .disabled(operation != nil)
                            if let roles = setup.householdRoles {
                                usualDriverEditor(for: source, roles: roles).disabled(operation != nil)
                            }
                        }
                    }
                    if setup.calendars.contains(where: { $0.purpose == .school }),
                       let children = setup.householdRoles?.filter({ $0.role == .child }) {
                        ForEach(children) { child in
                            NavigationLink("School and care for \(child.name)") {
                                SchoolRhythmEditor(childId: child.contactId)
                            }
                        }
                    }
                    ForEach(setup.unavailableBindings ?? []) { source in
                        Toggle(isOn: Binding(
                            get: { clearBindings.contains(source.id) },
                            set: { remove in
                                if remove { clearBindings.insert(source.id) }
                                else { clearBindings.remove(source.id) }
                            }
                        )) {
                            VStack(alignment: .leading) {
                                Text("Remove bindings for \(source.name)")
                                Text("Event details are unavailable. Earlier agenda cards remain in chat history.")
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                        .disabled(operation != nil)
                        if source.hasUsualDriver == true {
                            Button("Clear usual driver for \(source.name)", role: .destructive) {
                                Task { await clearUnavailableDriver(source.id, setup: setup) }
                            }
                            .disabled(operation != nil)
                        }
                    }
                    if setup.remaining != nil || !clearBindings.isEmpty {
                        Button("Save choices") { Task { await save(setup) } }
                            .disabled(operation != nil || !hasChanges(setup))
                    }
                }
                if operation != nil { ProgressView() }
                Button("Reload saved choices") { Task { await reload() } }
                    .disabled(operation != nil)
            } header: {
                Text("Calendar choices")
            } footer: {
                Text("Calendars selected for details show event titles from calendars owned by your Google account. Work shows busy times. Unclassified and ignored calendars stay out of this view.")
            }

            if let setup, setup.onCallAvailable == true || setup.onCall != nil {
                Section("On-call rota") {
                    if let selected = setup.onCall {
                        let selectedSource = setup.calendars.first(where: { $0.id == selected.id })
                        LabeledContent("Selected calendar", value: selectedSource.map { rotaLabel($0, setup) } ?? selected.name)
                            .accessibilityIdentifier("household-on-call-source")
                        if selected.needsConfirmation {
                            Text("Confirm this calendar again before checking duty.")
                            if setup.onCallAvailable == true,
                               let source = selectedSource, source.canSelectOnCall == true {
                                Button("Confirm calendar…") { selectRota(source) }
                            }
                        } else if setup.onCallAvailable == true {
                            Button("Check next review week") { Task { await checkRota(setup) } }
                        }
                        Button("Clear rota access", role: .destructive) { Task { await saveRota(nil, setup) } }
                    } else {
                        let sources = setup.calendars.filter { $0.canSelectOnCall == true }
                        if sources.isEmpty {
                            Text("Add a dedicated rota calendar you own to your connected Google account.")
                        } else {
                            Menu("Choose rota calendar") {
                                ForEach(sources) { source in
                                    Button(rotaLabel(source, setup)) { selectRota(source) }
                                }
                            }
                            .disabled(setup.remaining == nil)
                        }
                    }
                    if let rotaReadback {
                        TimelineView(.periodic(from: .now, by: 5)) { timeline in
                            if let expiry = rotaReadback.expiresAt.flatMap(rotaDate), expiry <= timeline.date {
                                Text("Rota check expired. Check again for current duty.")
                            } else {
                                rotaStatus(rotaReadback)
                            }
                        }
                    }
                }
                .disabled(operation != nil || hasChanges(setup))
            }

            if let setup, setup.remaining != nil {
                Section("Today’s household calendar") {
                    Button("Preview today") { Task { await loadPreview(setup) } }
                        .disabled(operation != nil || hasChanges(setup))
                    if let preview, !hasChanges(setup) {
                        if !preview.complete {
                            Text("Some calendar data could not be verified.")
                        } else if preview.rows.isEmpty {
                            Text("No events or busy times from the saved choices today.")
                        }
                        ForEach(preview.rows) { row in
                            VStack(alignment: .leading) {
                                Text(row.title)
                                Text("\(row.calendar) · \(row.timeLabel)")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                if let subject = row.subjectLabel {
                                    Text("For: \(subject)").font(.subheadline)
                                }
                                if let driver = row.usualDriverLabel {
                                    Text("Usually asked to drive: \(driver). Confirm for this event.")
                                        .font(.subheadline)
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Household calendar")
        .assistantSubmenuChrome()
        .alert("Allow on-call rota access?", isPresented: $confirmRota, presenting: rotaCandidate) { source in
            Button("Allow rota access") {
                if let setup { Task { await saveRota(source.id, setup) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: { source in
            if let setup {
                Text("Allow the assistant to check duty and shift times from \(source.name) (\(source.id)) on \(setup.accountEmail ?? "your connected Google account").")
            }
        }
        .task(id: model.activityConnectionVersion) {
            let version = model.activityConnectionVersion
            guard loadedConnectionVersion != version || setup == nil else { return }
            operation = nil
            await reload()
            if !Task.isCancelled { loadedConnectionVersion = version }
        }
        .task(id: SharingRefresh(connectionVersion: model.activityConnectionVersion, scenePhase: scenePhase)) {
            guard scenePhase == .active else { return }
            await refreshSharing()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                sharing = nil
                rotaReadback = nil
            }
        }
        .onDisappear {
            operation = nil
            sharing = nil
            preview = nil
            rotaReadback = nil
        }
    }

    private func refreshSharing() async {
        guard let context = model.googleCalendarRequestContext() else {
            sharing = nil
            return
        }
        let readback: GoogleHouseholdCalendarSetup.ParticipantSharing?
        do {
            readback = try await context.client.googleHouseholdCalendarSharing()
        } catch {
            readback = .unavailable
        }
        guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
        sharing = readback
        sharingConnectionVersion = context.version
    }

    private func usualDriverEditor(
        for source: GoogleHouseholdCalendarSetup.Source,
        roles: [GoogleHouseholdCalendarSetup.HouseholdPerson]
    ) -> some View {
        let existing = source.purpose == draft[source.id] ? source.usualDriver : nil
        return DisclosureGroup("Usual driver") {
            UsualDriverPreferenceEditor(
                key: source.id,
                existing: existing,
                eligible: source.usualDriverEligible ?? false,
                roles: roles,
                draft: Binding(get: { driverEdits[source.id] }, set: { driverEdits[source.id] = $0 })
            )
            .id(source.id)
        }
        .accessibilityIdentifier("calendar-usual-driver-\(source.id)")
    }

    private func clearUnavailableDriver(_ sourceId: String, setup: GoogleHouseholdCalendarSetup) async {
        guard let revision = setup.revision else { return }
        let request = GoogleHouseholdCalendarClearBindings(
            connectionId: setup.connectionId, revision: revision,
            clearBindingsFor: [sourceId], driverOnly: true
        )
        await perform(failure: "Removal couldn’t be confirmed. Reload saved choices before trying again.") { client in
            let value = try await client.clearGoogleHouseholdCalendarBindings(request)
            return { apply(value) }
        }
    }

    private func attributionEditor(
        for source: GoogleHouseholdCalendarSetup.Source,
        account: String?,
        people: [GoogleHouseholdCalendarSetup.Person],
        showCalendarID: Bool
    ) -> some View {
        let samePurpose = source.purpose == draft[source.id]
        let savedSubjects = samePurpose ? source.subjectContactIds ?? [] : []
        let savedAttendees = samePurpose ? source.attendeeSubjectContactIds ?? [] : []
        let pinned = samePurpose ? source.attendeeSubjectIdentities ?? [] : []
        let defaults = savedAttendees.map { id in
            pinned.first { $0.contactId == id } ?? .init(contactId: id, emails: [])
        }
        let subjects = subjectDraft[source.id] ?? savedSubjects
        let attendees = attendeeDraft[source.id] ?? defaults
        let peopleById = Dictionary(uniqueKeysWithValues: people.map { ($0.id, $0.name) })
        let selected = Set(subjects + attendees.map(\.contactId))
        let missing = selected.subtracting(peopleById.keys).sorted()
        let labels = people.filter { selected.contains($0.id) }.map(\.name)

        return DisclosureGroup {
            if let account {
                Text("\(source.name) · \(account)")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            if showCalendarID {
                Text("Calendar ID: \(source.id)")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            if people.isEmpty {
                Text("No confirmed household people are available in People.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            Text("Every event on this calendar").font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            ForEach(people) { person in
                Toggle(person.name, isOn: Binding(
                    get: { subjects.contains(person.id) },
                    set: { value in
                        var next = subjects.filter { $0 != person.id }
                        if value { next.append(person.id) }
                        subjectDraft[source.id] = next
                    }
                ))
                .accessibilityIdentifier("calendar-subject-\(source.id)-\(person.id)")
                .disabled(subjects.count >= 12 && !subjects.contains(person.id))
            }
            Text("When an invite matches one of these addresses").font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            ForEach(people) { person in
                let saved = attendees.first { $0.contactId == person.id }
                if !person.emails.isEmpty || saved != nil {
                    Toggle(isOn: Binding(
                        get: { saved != nil },
                        set: { value in
                            var next = attendees.filter { $0.contactId != person.id }
                            if value { next.append(.init(contactId: person.id, emails: person.emails)) }
                            attendeeDraft[source.id] = next
                        }
                    )) {
                        VStack(alignment: .leading) {
                            Text(person.name)
                            if !person.emails.isEmpty {
                                Text(person.emails.joined(separator: ", "))
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("calendar-attendee-\(source.id)-\(person.id)")
                    .disabled(saved == nil && attendees.count >= 12)
                    if let saved, saved.emails != person.emails || saved.emails.isEmpty {
                        if saved.emails.isEmpty {
                            Text("An earlier rule follows this person’s current People addresses.")
                                .font(.subheadline).foregroundStyle(.secondary)
                        } else {
                            Text("Rule paused. Saved addresses: \(saved.emails.joined(separator: ", "))")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                        if !person.emails.isEmpty {
                            Button("Use current addresses for \(person.name)") {
                                attendeeDraft[source.id] = attendees.filter { $0.contactId != person.id } +
                                    [.init(contactId: person.id, emails: person.emails)]
                            }
                            .buttonStyle(.borderless)
                            .frame(minHeight: 44)
                        }
                    }
                }
            }
            ForEach(missing, id: \.self) { id in
                Button("Remove unavailable person", role: .destructive) {
                    subjectDraft[source.id] = subjects.filter { $0 != id }
                    attendeeDraft[source.id] = attendees.filter { $0.contactId != id }
                }
                .buttonStyle(.borderless)
                .frame(minHeight: 44)
            }
            Text("These choices identify who an event is for. RSVP, driving, and availability are separate. Earlier agenda cards remain in chat history.")
                .font(.subheadline).foregroundStyle(.secondary)
        } label: {
            VStack(alignment: .leading) {
                Text("Who it’s for")
                if selected.isEmpty {
                    Text("No person rules").font(.subheadline).foregroundStyle(.secondary)
                } else {
                    Text((labels + (missing.isEmpty ? [] : ["Unavailable person"])).joined(separator: ", "))
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityIdentifier("calendar-attribution-\(source.id)")
    }

    private func countLabel(_ remaining: Int, total: Int) -> String {
        if total == 0 { return "No calendars available" }
        if remaining == 0 { return "All calendars classified" }
        if remaining == 1 { return "1 calendar still needs a choice" }
        return "\(remaining) calendars still need a choice"
    }

    private func savedDraft(_ setup: GoogleHouseholdCalendarSetup) -> [String: GoogleHouseholdCalendarPurpose] {
        Dictionary(uniqueKeysWithValues: setup.calendars.compactMap { source in
            source.purpose.map { (source.id, $0) }
        })
    }

    private func hasChanges(_ setup: GoogleHouseholdCalendarSetup) -> Bool {
        draft != savedDraft(setup) || !subjectDraft.isEmpty || !attendeeDraft.isEmpty || !clearBindings.isEmpty || !driverEdits.isEmpty
    }

    private func apply(_ value: GoogleHouseholdCalendarSetup) {
        setup = value
        draft = savedDraft(value)
        subjectDraft = [:]
        attendeeDraft = [:]
        clearBindings = []
        driverEdits = [:]
        rotaReadback = nil
    }

    private func rotaLabel(_ source: GoogleHouseholdCalendarSetup.Source, _ setup: GoogleHouseholdCalendarSetup) -> String {
        setup.calendars.filter { $0.name == source.name }.count > 1 ? "\(source.name) · \(source.id)" : source.name
    }

    private func selectRota(_ source: GoogleHouseholdCalendarSetup.Source) {
        rotaCandidate = source
        confirmRota = true
    }

    private func saveRota(_ id: String?, _ setup: GoogleHouseholdCalendarSetup) async {
        let input = GoogleOnCallCalendarSave(onCallCalendarId: id, connectionId: setup.connectionId, revision: setup.revision)
        await perform(failure: "The rota change couldn’t be confirmed. Reload saved choices to check again.") { client in
            let revision = try await client.saveGoogleOnCallCalendar(input)
            let value = try await client.googleHouseholdCalendar()
            guard value.connectionId == setup.connectionId, value.revision == revision, value.onCall?.id == id else {
                throw URLError(.cannotParseResponse)
            }
            return { apply(value) }
        }
    }

    private func checkRota(_ setup: GoogleHouseholdCalendarSetup) async {
        var calendar = Calendar(identifier: .iso8601)
        if let zone = model.phoneCalendarSharing.ownerTimeZone.flatMap(TimeZone.init(identifier:)) {
            calendar.timeZone = zone
        }
        guard let thisWeek = calendar.dateInterval(of: .weekOfYear, for: .now),
              let nextWeek = calendar.dateInterval(of: .weekOfYear, for: thisWeek.end) else { return }
        rotaReadback = nil
        await perform(failure: "Couldn’t check on-call duty.", preserveSetup: true) { client in
            let value = try await client.googleOnCallCalendar(week: nextWeek)
            if value.state == "ready" {
                guard value.calendarId == setup.onCall?.id, value.revision == setup.revision,
                      value.window?.timeMin == nextWeek.start.ISO8601Format(),
                      value.window?.timeMax == nextWeek.end.ISO8601Format(),
                      let expiresAt = value.expiresAt, let expiry = rotaDate(expiresAt), expiry > .now else {
                    throw URLError(.cannotParseResponse)
                }
            }
            return { if scenePhase == .active { rotaReadback = value } }
        }
    }

    private func rotaDate(_ value: String) -> Date? {
        (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value)) ??
            (try? Date.ISO8601FormatStyle().parse(value))
    }

    @ViewBuilder
    private func rotaStatus(_ result: GoogleOnCallReadback) -> some View {
        switch result.state {
        case "unsupported": Text("This calendar doesn’t contain a supported rota import.")
        case "off": Text("On-call rota is off. Reload saved choices to check again.")
        case "ready":
            if let shifts = result.shifts, let zone = result.timeZone.flatMap(TimeZone.init(identifier:)) {
                if shifts.isEmpty { Text("No on-call shifts in the checked week.") }
                ForEach(shifts) { shift in
                    if let start = rotaDate(shift.start), let end = rotaDate(shift.end) {
                        LabeledContent(shift.duty == "primary" ? "Primary" : "Secondary", value:
                            rotaInterval(start, end, zone: zone))
                    }
                }
            }
        default: Text("Couldn’t verify on-call duty for the checked week.")
        }
    }

    private func rotaInterval(_ start: Date, _ end: Date, zone: TimeZone) -> String {
        let formatter = DateIntervalFormatter()
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        formatter.timeZone = zone
        return "\(formatter.string(from: start, to: end)) · \(zone.identifier)"
    }

    private func reload() async {
        setup = nil
        draft = [:]
        subjectDraft = [:]
        attendeeDraft = [:]
        clearBindings = []
        driverEdits = [:]
        await perform(failure: "The calendar list is unavailable. Reload to try again.") { client in
            let value = try await client.googleHouseholdCalendar()
            return { apply(value) }
        }
    }

    private func save(_ setup: GoogleHouseholdCalendarSetup) async {
        if !clearBindings.isEmpty, let revision = setup.revision {
            let input = GoogleHouseholdCalendarClearBindings(
                connectionId: setup.connectionId, revision: revision,
                clearBindingsFor: clearBindings.sorted()
            )
            await perform(failure: "Removal couldn’t be confirmed. Reload saved choices before trying again.") { client in
                let value = try await client.clearGoogleHouseholdCalendarBindings(input)
                return { apply(value) }
            }
            return
        }
        let input = GoogleHouseholdCalendarSave(
            connectionId: setup.connectionId,
            revision: setup.revision,
            choices: setup.calendars.compactMap { source in
                draft[source.id].map { purpose in
                    let attendees = attendeeDraft[source.id]
                    return .init(
                        id: source.id, purpose: purpose,
                        subjectContactIds: subjectDraft[source.id]?.sorted(),
                        attendeeSubjectContactIds: attendees?.filter { $0.emails.isEmpty }.map(\.contactId).sorted(),
                        attendeeSubjectIdentities: attendees?.filter { !$0.emails.isEmpty }.sorted { $0.contactId < $1.contactId },
                        usualDriver: driverEdits[source.id]
                    )
                }
            }
        )
        await perform(failure: "Saving couldn’t be confirmed. Reload saved choices before making another change.") { client in
            let value = try await client.saveGoogleHouseholdCalendar(input)
            return { apply(value) }
        }
    }

    private func loadPreview(_ setup: GoogleHouseholdCalendarSetup) async {
        guard let day = Calendar.autoupdatingCurrent.dateInterval(of: .day, for: .now) else { return }
        await perform(failure: "The household calendar is unavailable. Reload saved choices to check again.") { client in
            let value = try await client.googleHouseholdCalendarPreview(setup: setup, day: day)
            return { preview = value }
        }
    }

    private func perform(
        failure: String,
        preserveSetup: Bool = false,
        request: (APIClient) async throws -> (@MainActor () -> Void)
    ) async {
        guard operation == nil, let context = model.googleCalendarRequestContext() else { return }
        let id = UUID()
        operation = id
        preview = nil
        notice = nil
        defer {
            if operation == id { operation = nil }
        }
        do {
            let apply = try await request(context.client)
            guard operation == id, !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            apply()
        } catch {
            guard operation == id, !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            if !preserveSetup {
                setup = nil
                draft = [:]
            }
            notice = failure
        }
    }
}


private struct UsualDriverPreferenceEditor: View {
    let key: String
    let existing: GoogleHouseholdUsualDriver?
    let eligible: Bool
    let roles: [GoogleHouseholdCalendarSetup.HouseholdPerson]
    @Binding var draft: GoogleHouseholdUsualDriver.Edit?
    @State private var subject: String?
    @State private var driver: String?

    private var preference: GoogleHouseholdUsualDriver? {
        switch draft {
        case .set(let value): value
        case .clear: nil
        case nil: existing
        }
    }

    var body: some View {
        VStack(alignment: .leading) {
            if let preference {
                let subjectName = roles.first { $0.id == preference.subjectId }?.name ?? "Unavailable person"
                let driverName = roles.first { $0.id == preference.driverId }?.name ?? "Unavailable person"
                Text("\(driverName) for \(subjectName)")
                if draft == nil && !eligible {
                    Text("This preference is unavailable. Review the household roles in People.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
            Text("Choose a person and the adult you usually ask to drive on this calendar. Confirm each trip separately.")
                .font(.subheadline).foregroundStyle(.secondary)
            Picker("Who needs a ride", selection: $subject) {
                Text("Choose a person").tag(nil as String?)
                ForEach(roles) { person in Text(person.name).tag(Optional(person.id)) }
            }
            .accessibilityIdentifier("usual-driver-subject-\(key)")
            Picker("Usually asked to drive", selection: $driver) {
                Text("Choose an adult").tag(nil as String?)
                ForEach(roles.filter { $0.role != .child && $0.id != subject }) { person in
                    Text(person.name).tag(Optional(person.id))
                }
            }
            .accessibilityIdentifier("usual-driver-adult-\(key)")
            Button("Use as usual driver") {
                guard let subject, let driver else { return }
                draft = .set(.init(subjectId: subject, driverId: driver))
            }
            .buttonStyle(.borderless)
            .frame(minHeight: 44)
            .disabled(subject == nil || !roles.contains { $0.id == driver && $0.role != .child && $0.id != subject })
            if preference != nil {
                Button("Clear usual driver", role: .destructive) { draft = .clear }
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
            }
        }
    }
}

struct SchoolRhythmEditor: View {
    let childId: String

    @Environment(AppModel.self) private var model
    @State private var setup: SchoolRhythmSetup?
    @State private var draft = SchoolRhythmSettings()
    @State private var busy = false
    @State private var needsReload = false
    @State private var confirmClear = false
    @State private var notice: String?

    var body: some View {
        AssistantForm {
            if let setup {
                if !setup.eligible || setup.sources.isEmpty {
                    Section {
                        Text("Confirm the child’s household role in People and choose a School calendar in Calendar Settings.")
                    }
                } else {
                    Section("School") {
                        AssistantField("School name") {
                            TextField("School name", text: $draft.schoolName)
                        }
                        Picker("School calendar", selection: $draft.calendarId) {
                            Text("Choose a calendar").tag("")
                            if !draft.calendarId.isEmpty, !setup.sources.contains(where: { $0.id == draft.calendarId }) {
                                Text("Previous calendar unavailable").tag(draft.calendarId)
                            }
                            ForEach(setup.sources) { source in
                                let duplicate = setup.sources.filter { $0.name == source.name }.count > 1
                                Text(duplicate ? "\(source.name) · \(source.id)" : source.name).tag(source.id)
                            }
                        }
                        Picker("Saved school place", selection: $draft.placeId) {
                            Text("None").tag(nil as String?)
                            if let place = draft.placeId, !setup.places.contains(where: { $0.id == place }) {
                                Text("Previous place unavailable").tag(Optional(place))
                            }
                            ForEach(setup.places) { Text($0.name).tag(Optional($0.id)) }
                        }
                        AssistantField("Time zone") {
                            TextField("e.g. America/Los_Angeles", text: $draft.timeZone)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                        }
                    }
                    Section {
                        clockField("Care starts", text: $draft.careStart)
                        clockField("Ordinary dismissal", text: $draft.dismissal)
                        clockField("Care ends", text: $draft.careEnd)
                        ForEach(1...7, id: \.self) { day in
                            Toggle(Calendar.current.weekdaySymbols[day % 7], isOn: Binding(
                                get: { draft.weekdays.contains(day) },
                                set: { enabled in
                                    if enabled { draft.weekdays.append(day) }
                                    else { draft.weekdays.removeAll { $0 == day } }
                                }
                            ))
                            .frame(minHeight: 44)
                        }
                    } header: {
                        Text("Ordinary week")
                    } footer: {
                        Text("Use 24-hour times in the school’s time zone. Choose the days that need care.")
                    }
                    Section("Date adjustments") {
                        ForEach(draft.adjustments.indices, id: \.self) { index in
                            let adjustment = $draft.adjustments[index]
                            AssistantField("Date") {
                                TextField("YYYY-MM-DD", text: adjustment.date)
                                    .keyboardType(.numbersAndPunctuation)
                            }
                            Picker("Adjustment", selection: adjustment.kind) {
                                ForEach(SchoolRhythmSettings.Adjustment.Kind.allCases, id: \.self) {
                                    Text($0.label).tag($0)
                                }
                            }
                            if adjustment.kind.wrappedValue == .earlyDismissal {
                                clockField("Early dismissal", text: Binding(
                                    get: { adjustment.dismissal.wrappedValue ?? "" },
                                    set: { adjustment.dismissal.wrappedValue = $0 }
                                ))
                            }
                            Button("Remove adjustment", role: .destructive) {
                                draft.adjustments.remove(at: index)
                            }
                            .frame(minHeight: 44)
                        }
                        Button("Add date adjustment") {
                            draft.adjustments.append(.init(date: "", kind: .closed))
                        }
                        .frame(minHeight: 44)
                        .disabled(draft.adjustments.count >= 100)
                    }
                    Section {
                        Button("Save school settings") { Task { await save(clear: false) } }
                            .frame(minHeight: 44)
                            .disabled(needsReload || !canSave(setup))
                    }
                }
                if setup.active, let settings = setup.settings, let timeZone = TimeZone(identifier: settings.timeZone) {
                    Section {
                        NavigationLink("Weekly care plan") {
                            WeeklyCarePlanEditor(childId: childId, timeZone: timeZone)
                        }
                    }
                }
                if setup.settings != nil {
                    Section {
                        if !setup.active {
                            Text("Review the school calendar before using these saved hours for care planning.")
                        }
                        Button("Clear school settings", role: .destructive) { confirmClear = true }
                            .frame(minHeight: 44)
                            .disabled(needsReload)
                    }
                }
            } else if busy {
                ProgressView("Loading school settings")
            }
            if let notice {
                Section {
                    Text(notice)
                    if needsReload {
                        Button("Reload saved settings") { Task { await load() } }
                            .frame(minHeight: 44)
                    }
                }
            }
        }
        .disabled(busy)
        .navigationTitle("School and care")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: model.activityConnectionVersion) { await load() }
        .confirmationDialog("Clear this child’s school settings?", isPresented: $confirmClear, titleVisibility: .visible) {
            Button("Clear settings", role: .destructive) { Task { await save(clear: true) } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func clockField(_ label: String, text: Binding<String>) -> some View {
        AssistantField(label) {
            TextField("HH:MM", text: text)
                .keyboardType(.numbersAndPunctuation).monospacedDigit()
        }
    }

    private func canSave(_ setup: SchoolRhythmSetup) -> Bool {
        setup.sources.contains(where: { $0.id == draft.calendarId })
            && (draft.placeId == nil || setup.places.contains { $0.id == draft.placeId })
            && !draft.schoolName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && TimeZone(identifier: draft.timeZone) != nil
            && !draft.weekdays.isEmpty
            && !draft.careStart.isEmpty && !draft.dismissal.isEmpty && !draft.careEnd.isEmpty
            && draft.adjustments.allSatisfy { !$0.date.isEmpty && ($0.kind == .closed || $0.dismissal?.isEmpty == false) }
    }

    @MainActor private func load() async {
        setup = nil
        guard let context = model.googleCalendarRequestContext() else {
            notice = "Connect to your Assistant server to open school settings."
            needsReload = true
            return
        }
        busy = true
        defer { busy = false }
        do {
            let result = try await context.client.schoolRhythm(childId: childId)
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            setup = result
            draft = result.settings ?? SchoolRhythmSettings()
            notice = nil
            needsReload = false
        } catch {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            notice = "School settings couldn’t be loaded."
            needsReload = true
        }
    }

    @MainActor private func save(clear: Bool) async {
        guard !busy, let setup, let context = model.googleCalendarRequestContext() else { return }
        busy = true
        defer { busy = false }
        var settings = draft
        settings.weekdays.sort()
        settings.adjustments = settings.adjustments.map { adjustment in
            adjustment.kind == .closed ? .init(date: adjustment.date, kind: .closed) : adjustment
        }
        do {
            let result = try await context.client.saveSchoolRhythm(.init(
                schoolChildId: childId, expectedRevision: setup.revision,
                expectedAuthority: setup.authorityRevision, settings: clear ? nil : settings
            ))
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            self.setup = result
            draft = result.settings ?? SchoolRhythmSettings()
            notice = clear ? "School settings cleared." : result.active ? "School settings saved." : "Saved. Review the calendar before using these settings."
        } catch APIError.server(400, _) {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            notice = "Check the hours, time zone, and dates. Use one adjustment per date."
        } catch {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            notice = "The change couldn’t be confirmed. Reload the saved settings before trying again."
            needsReload = true
        }
    }
}

private struct WeeklyCarePlanEditor: View {
    let childId: String
    let timeZone: TimeZone

    @Environment(AppModel.self) private var model
    @State private var pickedDate = Date()
    @State private var loadedWeek: String?
    @State private var setup: WeeklyCareSetup?
    @State private var days: [String: WeeklyCareDay] = [:]
    @State private var busy = false
    @State private var notice: String?
    @State private var confirmWithdrawal = false

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .iso8601)
        calendar.timeZone = timeZone
        return calendar
    }

    private var dates: [String] {
        guard let start = calendar.dateInterval(of: .weekOfYear, for: pickedDate)?.start else { return [] }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        return (0..<7).compactMap { day in
            calendar.date(byAdding: .day, value: day, to: start).map(formatter.string(from:))
        }
    }

    var body: some View {
        AssistantForm {
            Section {
                DatePicker("Choose a date in the week", selection: $pickedDate, displayedComponents: .date)
                    .environment(\.timeZone, timeZone)
                Button("Open week") { Task { await openWeek() } }.frame(minHeight: 44)
            }
            if let week = dates.first, loadedWeek == week, let setup {
                if setup.editable {
                    Section {
                        Text("Mark a day Confirmed only when you know the full care arrangement. A confirmed day with no hours means no care is arranged. Leave incomplete days Unknown.")
                    }
                    ForEach(dates, id: \.self) { date in
                        Section(date) {
                            Picker("Care status", selection: Binding(
                                get: { days[date]?.kind },
                                set: { kind in
                                    days[date] = kind.map { WeeklyCareDay(date: date, kind: $0) }
                                }
                            )) {
                                Text("Unknown").tag(nil as WeeklyCareDay.Kind?)
                                Text("Confirmed").tag(Optional(WeeklyCareDay.Kind.confirmed))
                                Text("Care not required").tag(Optional(WeeklyCareDay.Kind.exempt))
                            }
                            if days[date]?.kind == .confirmed {
                                hours("Confirmed camp", date: date, source: \.camp)
                                hours("My confirmed care", date: date, source: \.ownerCare)
                                hours("Out of office and unavailable for care", date: date, source: \.ownerOutOfOffice)
                                caregiverHours(date, coverage: setup.caregiverCoverage)
                                if setup.primaryDutyPolicyEnabled == true, days[date]?.ownerCare != nil {
                                    Toggle("Primary on-call duty blocks my care", isOn: Binding(
                                        get: { days[date]?.primaryDutyBlocksCare == true },
                                        set: { days[date]?.primaryDutyBlocksCare = $0 ? true : nil }
                                    ))
                                    .frame(minHeight: 44)
                                }
                            }
                        }
                    }
                    Section {
                        Button("Save weekly care plan") { Task { await save(week: week, withdraw: false) } }
                            .frame(minHeight: 44)
                    }
                } else {
                    Section { Text("This week is closed or the school settings need review.") }
                }
                if setup.revision != nil {
                    Section {
                        Button("Withdraw care plan", role: .destructive) { confirmWithdrawal = true }
                            .frame(minHeight: 44)
                    }
                }
            }
            if busy { ProgressView() }
            if let notice { Section { Text(notice) } }
        }
        .disabled(busy)
        .navigationTitle("Weekly care plan")
        .task { await openWeek() }
        .confirmationDialog("Withdraw this week’s care plan?", isPresented: $confirmWithdrawal) {
            Button("Withdraw care plan", role: .destructive) {
                if let week = loadedWeek { Task { await save(week: week, withdraw: true) } }
            }
        }
    }

    private func hours(
        _ label: String, date: String, source: WritableKeyPath<WeeklyCareDay, WeeklyCareDay.Hours?>
    ) -> some View {
        VStack(alignment: .leading) {
            Toggle(label, isOn: Binding(
                get: { days[date]?[keyPath: source] != nil },
                set: { enabled in
                    days[date]?[keyPath: source] = enabled ? .init() : nil
                    if !enabled, source == \.ownerCare { days[date]?.primaryDutyBlocksCare = nil }
                }
            ))
            if days[date]?[keyPath: source] != nil {
                TextField("Start (HH:MM)", text: Binding(
                    get: { days[date]?[keyPath: source]?.start ?? "" },
                    set: { value in days[date]?[keyPath: source]?.start = value }
                )).keyboardType(.numbersAndPunctuation)
                TextField("End (HH:MM)", text: Binding(
                    get: { days[date]?[keyPath: source]?.end ?? "" },
                    set: { value in days[date]?[keyPath: source]?.end = value }
                )).keyboardType(.numbersAndPunctuation)
            }
        }
    }

    @ViewBuilder
    private func caregiverHours(_ date: String, coverage: WeeklyCareSetup.CaregiverCoverage?) -> some View {
        if let prior = days[date]?.caregiver,
           prior.consentRevision != coverage?.revision || prior.sourceId != coverage?.sourceId {
            Text("Caregiver sharing changed. Remove the previous choice before saving.")
                .foregroundStyle(.secondary)
            Button("Remove previous caregiver choice") { days[date]?.caregiver = nil }
                .frame(minHeight: 44)
        } else if let coverage {
            Toggle("Use the caregiver’s confirmed availability", isOn: Binding(
                get: { days[date]?.caregiver != nil },
                set: { enabled in
                    days[date]?.caregiver = enabled
                        ? .init(consentRevision: coverage.revision, sourceId: coverage.sourceId, hours: .init())
                        : nil
                }
            ))
            .frame(minHeight: 44)
            if days[date]?.caregiver != nil {
                TextField("Care start (HH:MM)", text: Binding(
                    get: { days[date]?.caregiver?.hours.start ?? "" },
                    set: { value in days[date]?.caregiver?.hours.start = value }
                )).keyboardType(.numbersAndPunctuation)
                TextField("Care end (HH:MM)", text: Binding(
                    get: { days[date]?.caregiver?.hours.end ?? "" },
                    set: { value in days[date]?.caregiver?.hours.end = value }
                )).keyboardType(.numbersAndPunctuation)
            }
        }
    }

    @MainActor private func openWeek() async {
        guard !busy, let week = dates.first, let context = model.googleCalendarRequestContext() else { return }
        busy = true
        defer { busy = false }
        setup = nil
        do {
            let result = try await context.client.weeklyCare(childId: childId, week: week)
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            setup = result
            loadedWeek = week
            days = Dictionary(uniqueKeysWithValues: (result.days ?? []).map { ($0.date, $0) })
            notice = nil
        } catch {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            notice = "This week couldn’t be opened."
        }
    }

    @MainActor private func save(week: String, withdraw: Bool) async {
        guard !busy, loadedWeek == week, dates.first == week, let setup,
              let context = model.googleCalendarRequestContext() else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await context.client.saveWeeklyCare(.init(
                schoolChildId: childId, careWeek: week, expectedRevision: setup.revision,
                schoolRevision: setup.schoolRevision, days: withdraw ? nil : dates.compactMap { days[$0] }
            ))
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            self.setup = result
            days = Dictionary(uniqueKeysWithValues: (result.days ?? []).map { ($0.date, $0) })
            notice = withdraw ? "Care plan withdrawn." : "Care plan saved."
        } catch APIError.server(400, _) {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            notice = "Check that care hours use HH:MM and end after they start."
        } catch {
            guard !Task.isCancelled, model.googleCalendarConnectionIsCurrent(context) else { return }
            self.setup = nil
            notice = "The change couldn’t be confirmed. Open the saved week to check it."
        }
    }
}
