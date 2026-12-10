import SwiftUI

struct PhoneHealthView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var settings: PhoneHealthSettings
    @State private var confirmation: PhoneHealthKind?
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
            Text(observation.availableAt.formatted(
                Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: timeZone)
            ))
            .font(.footnote)
            .foregroundStyle(.secondary)
            summaryRows(observation.summary)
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
    }

    @ViewBuilder private func summaryRows(_ summary: PhoneHealthSummary) -> some View {
        switch summary {
        case .sleep(let sleep):
            Text("Sleep start \(time(sleep.window.start))")
            Text("Sleep end \(time(sleep.window.end))")
            if let wake = sleep.estimatedWake {
                Text("Estimated wake \(time(wake))")
                    .accessibilityIdentifier("phone-health.estimated-wake")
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

    private func time(_ date: Date) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, timeZone: timeZone))
    }
}
