import SwiftUI

struct PhoneHealthView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var settings: PhoneHealthSettings
    @State private var confirmation: PhoneHealthKind?
    @State private var confirmingWakeRefresh = false
    @State private var confirmingBackground = false
    let timeZone: TimeZone

    init(timeZone: TimeZone, settings: PhoneHealthSettings) {
        self.timeZone = timeZone
        _settings = State(initialValue: settings)
    }

    var body: some View {
        AssistantSettingsList {
            Section {
                Text("Summaries stay on this iPhone. Times use \(timeZone.identifier.replacingOccurrences(of: "_", with: " ")).")
                    .foregroundStyle(.secondary)
                if settings.deletionPending {
                    Text("Local sleep history couldn’t be removed. Assistant will retry when you return.")
                }
                if !settings.isAvailable {
                    Text("Apple Health is unavailable on this device.")
                }
            }
            ForEach(PhoneHealthKind.allCases) { kind in
                Section(kind.title) { row(kind) }
            }
        }
        .navigationTitle("Health summaries")
        .task(id: timeZone) { await settings.refresh(timeZone: timeZone) }
        .refreshable { await settings.refresh(timeZone: timeZone) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await settings.refresh(timeZone: timeZone) } }
        }
        .alert("Turn on \(confirmation?.title ?? "health summary")?", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { kind in
            Button("Continue") { Task { await settings.enable(kind, timeZone: timeZone) } }
            Button("Cancel", role: .cancel) {}
        } message: { kind in
            Text("\(kind.disclosure) This summary stays on this iPhone.")
        }
        .alert("Refresh Sleep & wake when Assistant opens?", isPresented: $confirmingWakeRefresh) {
            Button("Turn on") { settings.setRefreshSleepOnOpen(true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Assistant will read sleep analysis when you open or return to the app, even outside Settings. The summary stays on this iPhone.")
        }
        .alert("Refresh sleep in the background?", isPresented: $confirmingBackground) {
            Button("Turn on") { settings.enableBackgroundSleep(timeZone: timeZone) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("When Apple Health reports changes, Assistant may read sleep while closed. This iPhone keeps up to 30 days of daily results from all sleep checks for the 07:00 count. No wake times or samples are saved. Turning this off or changing time zone clears the count. Nothing is sent.")
        }
    }

    @ViewBuilder private func row(_ kind: PhoneHealthKind) -> some View {
        let status = settings.statuses[kind] ?? (settings.isEnabled(kind) ? .loading : .off)
        switch status {
        case .off:
            Text("Off")
        case .requesting:
            Text("Waiting for Apple Health")
        case .loading:
            ProgressView("Checking Apple Health")
        case .unavailable:
            Text("No summary available")
            Text("You can review access in the Health app.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        case .failed:
            Text("Couldn’t read Apple Health.")
            if settings.isEnabled(kind) {
                Text("Pull to refresh or review access in the Health app.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        case .summary(let observation):
            if scenePhase == .active {
                let updated = observation.availableAt.formatted(
                    Date.FormatStyle(date: .abbreviated, time: .standard, timeZone: timeZone)
                )
                Text("Updated \(updated)")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                summaryRows(observation)
            }
        }

        if kind == .sleepWake, settings.isEnabled(kind) {
            Button {
                if settings.refreshesSleepOnOpen {
                    settings.setRefreshSleepOnOpen(false)
                } else {
                    confirmingWakeRefresh = true
                }
            } label: {
                Text(settings.refreshesSleepOnOpen ? "Turn off automatic refresh" : "Turn on automatic refresh")
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .accessibilityIdentifier("phone-health.refresh-on-open")
            Text("Checks sleep when you open or return to Assistant.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }

        if settings.isEnabled(kind) || status == .requesting {
            Button(status == .requesting ? "Cancel \(kind.title) setup" : "Turn off \(kind.title)") {
                settings.disable(kind)
            }
            .frame(minHeight: 44)
        } else {
            Button("Turn on \(kind.title)") { confirmation = kind }
                .frame(minHeight: 44)
                .disabled(!settings.isAvailable)
        }
        if settings.isEnabled(kind) {
            if kind == .sleepWake, settings.supportsBackgroundSleep {
                backgroundRows
            }
            if scenePhase == .active {
                DerivedHealthCheckButton(kind: kind, settings: settings, timeZone: timeZone)
            }
        }
    }

    @ViewBuilder private var backgroundRows: some View {
        Button(settings.history == nil ? "Turn on background refresh" : "Turn off background refresh") {
            if settings.history == nil { confirmingBackground = true }
            else { settings.stopBackgroundSleep() }
        }
        .frame(minHeight: 44)
        .disabled(settings.deletionPending)
        .accessibilityIdentifier("phone-health.background")
        Text("iOS decides when sleep updates arrive. A check before 07:00 isn’t guaranteed.")
            .font(.footnote)
            .foregroundStyle(.secondary)
        if settings.backgroundFailed {
            Text("Background refresh or local storage is unavailable. Review Apple Health access and try again.")
                .font(.footnote)
        }
        if scenePhase == .active, let history = settings.history, history.timeZone == timeZone {
            TimelineView(.periodic(from: .now, by: 60)) { context in
                let days = history.coverage(at: context.date)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Wake estimate by 07:00 on \(days.byCutoff) of \(days.total) mornings")
                    Text("\(days.later) later · \(days.unknown) unknown")
                    Text("Counts any estimate this iPhone saw by 07:00 across sessions. Includes only mornings that reached 07:00 while enabled, up to 30 days.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("phone-health.background-coverage")
            }
        }
    }

    @ViewBuilder private func summaryRows(_ observation: PhoneHealthObservation) -> some View {
        switch observation.summary {
        case .sleep(let sleep):
            Text("Sleep start \(time(sleep.window.start))")
            Text("Sleep end \(time(sleep.window.end))")
            let day = PhoneHealthDay(at: observation.availableAt, timeZone: timeZone)
            if let timing = observation.wakeTiming(on: day) {
                Text("Estimated wake \(wakeTime(timing.estimate))")
                    .accessibilityIdentifier("phone-health.estimated-wake")
                VStack(alignment: .leading, spacing: 4) {
                    Text(timing.knownByCutoff ? "Known by 07:00" : "Known after 07:00")
                        .accessibilityIdentifier("phone-health.cutoff")
                    Text("First available \(wakeTime(timing.firstAvailableAt))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("phone-health.first-available")
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .contain)
            } else {
                Text("Wake time unavailable")
            }
        case .steps(let count):
            Text(count == 1 ? "1 step" : "\(count) steps")
        case .workouts(let count, let duration):
            Text(count == 1 ? "1 workout" : "\(count) workouts")
            Text("\(Int((duration / 60).rounded())) min total")
        }
    }

    private func wakeTime(_ date: Date) -> String {
        // The offset distinguishes repeated local times when daylight saving ends.
        let style = Date.FormatStyle(date: .omitted, time: .standard, timeZone: timeZone)
            .timeZone(.localizedGMT(.long))
        return date.formatted(date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1) == 0
            ? style : style.secondFraction(.fractional(3)))
    }

    private func time(_ date: Date) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, timeZone: timeZone))
    }
}
