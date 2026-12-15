#if DEBUG
import SwiftUI

extension DerivedHealthKind {
    var title: String {
        switch self {
        case .sleepWake: "Sleep & wake"
        case .steps: "Steps"
        case .workouts: "Workouts"
        }
    }

    var disclosure: String {
        switch self {
        case .sleepWake: "Shares daily sleep and wake times and minutes asleep, when available."
        case .steps: "Shares a daily step count."
        case .workouts: "Shares a daily workout count and total minutes."
        }
    }
}

struct DerivedHealthSummary: Codable, Equatable {
    var kind: DerivedHealthKind
    var count: Int?
    var minutes: Int?
    var sleepStartMinute: Int?
    var sleepEndMinute: Int?
    var asleepMinutes: Int?
    var wakeMinute: Int?

    private enum CodingKeys: String, CodingKey {
        case kind, count, minutes, sleepStartMinute, sleepEndMinute, asleepMinutes, wakeMinute
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(kind, forKey: .kind)
        switch kind {
        case .sleepWake:
            try values.encode(sleepStartMinute, forKey: .sleepStartMinute)
            try values.encode(sleepEndMinute, forKey: .sleepEndMinute)
            try values.encode(asleepMinutes, forKey: .asleepMinutes)
            try values.encode(wakeMinute, forKey: .wakeMinute)
        case .steps:
            try values.encode(count, forKey: .count)
        case .workouts:
            try values.encode(count, forKey: .count)
            try values.encode(minutes, forKey: .minutes)
        }
    }

    static func example(_ kind: DerivedHealthKind, day: PhoneHealthDay, asOf: Date) -> Self? {
        switch kind {
        case .sleepWake:
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = day.timeZone
            func time(_ hour: Int, _ minute: Int) -> Date? {
                calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day.start)
            }
            func localMinute(_ instant: Date) -> Int {
                let components = calendar.dateComponents([.hour, .minute], from: instant)
                return (components.hour ?? 0) * 60 + (components.minute ?? 0)
            }

            guard let start = time(0, 25), let firstEnd = time(4, 0),
                  let secondStart = time(4, 52), let wake = time(6, 42),
                  let awakeEnd = time(6, 52), start < firstEnd, firstEnd < secondStart,
                  secondStart < wake, wake < awakeEnd, day.contains(wake) else { return nil }
            // Fictional samples only. Use the same explicit awake evidence
            // as the phone-only summary without asking HealthKit for data.
            let asleep = [
                DateInterval(start: start, end: firstEnd),
                DateInterval(start: secondStart, end: wake)
            ]
            let samples = asleep.map {
                PhoneSleepSample(interval: $0, source: "local-preview", state: .asleep)
            } + [PhoneSleepSample(interval: DateInterval(start: wake, end: awakeEnd),
                                  source: "local-preview", state: .awake)]
            guard let observed = PhoneSleepSummary.derive(from: samples, day: day, asOf: asOf) else {
                return nil
            }
            let minutesAsleep = asleep.filter { $0.end <= asOf }.reduce(0) { $0 + Int($1.duration / 60) }
            return Self(kind: kind, sleepStartMinute: localMinute(observed.window.start),
                        sleepEndMinute: localMinute(observed.window.end), asleepMinutes: minutesAsleep,
                        wakeMinute: observed.estimatedWake.map(localMinute))
        case .steps:
            return Self(kind: kind, count: 0)
        case .workouts:
            return Self(kind: kind, count: 2, minutes: 35)
        }
    }

    var displayValues: [String] {
        func time(_ minute: Int) -> String {
            Date(timeIntervalSince1970: TimeInterval(minute * 60)).formatted(
                Date.FormatStyle(date: .omitted, time: .shortened, timeZone: TimeZone(secondsFromGMT: 0)!)
            )
        }

        switch kind {
        case .sleepWake:
            return [
                sleepStartMinute.map { "Sleep start \(time($0))" },
                sleepEndMinute.map { "Sleep end \(time($0))" },
                asleepMinutes.map { "\($0) min asleep" },
                wakeMinute.map { "Wake time \(time($0))" } ?? "Wake time unavailable"
            ].compactMap { $0 }
        case .steps:
            return count.map { ["\($0) steps"] } ?? []
        case .workouts:
            guard let count, let minutes else { return [] }
            return ["\(count) workouts · \(minutes) min"]
        }
    }
}

struct DerivedHealthRead: Decodable {
    struct Entry: Decodable {
        let date: String
        let expiresAt: Date?
        let summary: DerivedHealthSummary

        private enum CodingKeys: String, CodingKey { case date, expiresAt, summary }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            date = try values.decode(String.self, forKey: .date)
            summary = try values.decode(DerivedHealthSummary.self, forKey: .summary)
            // The server emits UTC ISO strings with milliseconds. A bad deadline
            // invalidates just this summary, never another kind's consent controls.
            let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            if let wire = try? values.decode(String.self, forKey: .expiresAt),
               let deadline = try? format.parse(wire), format.format(deadline) == wire {
                expiresAt = deadline
            } else {
                expiresAt = nil
            }
        }
    }

    struct Kind: Decodable, Identifiable {
        let kind: DerivedHealthKind
        let enabled: Bool
        let operationId: String?
        let revision: String?
        var latest: Entry?
        let briefingEnabled: Bool?
        var id: DerivedHealthKind { kind }
    }

    let ownerId: String
    let scope: String
    let timeZone: String
    let revision: String?
    private(set) var kinds: [Kind]
    let suggestLighterDay: Bool?
    let suggestionExpiresAt: String?

    var nextSummaryExpiry: Date? {
        kinds.compactMap { $0.latest?.expiresAt }.min()
    }

    func retainingCurrentSummaries(at now: Date) -> Self {
        var result = self
        for index in kinds.indices {
            let item = kinds[index]
            guard item.enabled, let latest = item.latest, latest.summary.kind == item.kind,
                  let deadline = latest.expiresAt, now < deadline else {
                result.kinds[index].latest = nil
                continue
            }
        }
        return result
    }

    func command(kind: DerivedHealthKind, enabled: Bool, operation: String,
                 cancelling: String?, briefingEnabled: Bool? = nil) -> DerivedHealthConsent {
        DerivedHealthConsent(ownerId: ownerId, scope: scope, revision: revision, operationId: operation,
                             cancelOperationId: cancelling, kind: kind, enabled: enabled, briefingEnabled: briefingEnabled)
    }

    func sample(for kind: Kind, now: Date = .now) -> DerivedHealthUpload? {
        guard kind.enabled, let revision = kind.revision, let zone = TimeZone(identifier: timeZone) else { return nil }
        let calendar = Calendar(identifier: .iso8601)
        let parts = calendar.dateComponents(in: zone, from: now)
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        let date = String(format: "%04d-%02d-%02d", year, month, day)
        let ownerDay = PhoneHealthDay(at: now, timeZone: zone)
        guard let summary = DerivedHealthSummary.example(kind.kind, day: ownerDay, asOf: now) else { return nil }
        return DerivedHealthUpload(ownerId: ownerId, scope: scope, revision: revision, date: date,
                                   summary: summary)
    }
}

enum DerivedHealthSuggestion: Equatable {
    case lighterDay(until: Date)
    case unavailable

    static func verified(in fresh: DerivedHealthRead, matching previous: DerivedHealthRead,
                         now: Date) -> Self? {
        guard fresh.ownerId == previous.ownerId, fresh.scope == previous.scope,
              fresh.timeZone == previous.timeZone, fresh.revision == previous.revision,
              let sleep = fresh.kinds.first(where: { $0.kind == .sleepWake }),
              sleep.enabled, sleep.briefingEnabled == true else { return nil }
        guard fresh.suggestLighterDay == true else { return .unavailable }
        guard let value = fresh.suggestionExpiresAt,
              let deadline = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value),
              now < deadline else { return nil }
        return .lighterDay(until: deadline)
    }

    var message: String {
        switch self {
        case .lighterDay: "Consider moving one flexible item to another day."
        case .unavailable: "No suggestion available today."
        }
    }

    func isCurrent(at now: Date) -> Bool {
        guard case let .lighterDay(deadline) = self else { return true }
        return now < deadline
    }
}

struct DerivedHealthConsent: Encodable {
    let ownerId: String
    let scope: String
    let revision: String?
    let operationId: String
    let cancelOperationId: String?
    let kind: DerivedHealthKind
    let enabled: Bool
    let briefingEnabled: Bool?

    private enum CodingKeys: String, CodingKey { case ownerId, scope, revision, operationId, cancelOperationId, kind, enabled, briefingEnabled }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(ownerId, forKey: .ownerId)
        try values.encode(scope, forKey: .scope)
        try values.encode(revision, forKey: .revision)
        try values.encode(operationId, forKey: .operationId)
        try values.encodeIfPresent(cancelOperationId, forKey: .cancelOperationId)
        try values.encode(kind, forKey: .kind)
        try values.encode(enabled, forKey: .enabled)
        try values.encodeIfPresent(briefingEnabled, forKey: .briefingEnabled)
    }
}

struct DerivedHealthConsentReceipt: Decodable {
    let operationId: String
    let revision: String
}

struct DerivedHealthUpload: Encodable {
    let ownerId: String
    let scope: String
    let revision: String
    let date: String
    let summary: DerivedHealthSummary
}

struct DerivedHealthUploadReceipt: Decodable { let saved: Bool }

@MainActor
struct DerivedHealthView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var readback: DerivedHealthRead?
    @State private var confirmation: DerivedHealthKind?
    @State private var readbackScope: DerivedHealthWithdrawals.Scope?
    @State private var withdrawalsPending: Set<DerivedHealthKind> = []
    @State private var pending: [DerivedHealthKind: DerivedHealthConsent] = [:]
    @State private var changing = false
    @State private var uploading: DerivedHealthKind?
    @State private var error: String?
    @State private var requestVersion = 0
    @State private var checkingAdvice = false
    @State private var advice: DerivedHealthSuggestion?

    private let withdrawals = DerivedHealthWithdrawals()

    private var currentReadback: DerivedHealthRead? {
        guard let readback, let readbackScope,
              model.derivedHealthWithdrawalScope(for: readback) == readbackScope else { return nil }
        return readback.retainingCurrentSummaries(at: .now)
    }

    private func hasPendingChange(_ kind: DerivedHealthKind) -> Bool {
        withdrawalsPending.contains(kind) || pending[kind] != nil
    }

    var body: some View {
        AssistantSettingsList {
            Section {
                Text("This preview uses sample data made on this iPhone. Shared summaries expire within 30 days.")
                    .foregroundStyle(.secondary)
                if let error { AssistantInlineFailure(message: error) }
                if let readback = currentReadback {
                    ForEach(readback.kinds) { item in
                        Section {
                            Text(status(for: item))
                                .accessibilityIdentifier("health-status-\(item.kind.rawValue)")
                            if scenePhase == .active, !hasPendingChange(item.kind), let entry = item.latest {
                                Text(entry.date).foregroundStyle(.secondary)
                                ForEach(entry.summary.displayValues, id: \.self) { Text($0) }
                            }
                            if item.enabled && !hasPendingChange(item.kind) {
                                Button("Send sample") { Task { await publish(item.kind) } }
                                    .frame(minHeight: 44)
                                    .disabled(changing || uploading != nil)
                            }
                            if item.kind == .sleepWake, item.enabled, !hasPendingChange(item.kind) {
                                let briefingEnabled = item.briefingEnabled == true
                                Button(briefingEnabled ? "Stop using for morning briefings" : "Use for morning briefings") {
                                    Task { await change(.sleepWake, enabled: true, briefingEnabled: !briefingEnabled) }
                                }
                                .frame(minHeight: 44)
                                .disabled(changing || uploading != nil)
                                Text("Uses shared sleep summaries to time the morning briefing and, if you’ve enabled it, offer a lighter-day suggestion here.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                if briefingEnabled {
                                    Button("Check today’s suggestion") { Task { await checkAdvice() } }
                                        .frame(minHeight: 44)
                                        .disabled(checkingAdvice || changing)
                                    if let advice, scenePhase == .active {
                                        switch advice {
                                        case let .lighterDay(deadline):
                                            TimelineView(.explicit([deadline])) { _ in
                                                if advice.isCurrent(at: .now) {
                                                    Text(advice.message)
                                                }
                                            }
                                        case .unavailable:
                                            Text(advice.message)
                                        }
                                    }
                                }
                            }
                            if item.enabled || hasPendingChange(item.kind) {
                                Button("Stop sharing", role: .destructive) {
                                    Task { await change(item.kind, enabled: false) }
                                }
                                .frame(minHeight: 44)
                                .disabled(changing)
                            } else {
                                Button("Share \(item.kind.title)") { confirmation = item.kind }
                                    .frame(minHeight: 44)
                                    .disabled(changing)
                            }
                        } header: { Text(item.kind.title) }
                    }
                } else if error == nil {
                    ProgressView("Checking sharing")
                }
            }
        }
        .navigationTitle("Health summaries")
        .refreshable { await refresh() }
        .task { await refresh() }
        .task(id: readback?.nextSummaryExpiry) {
            guard let deadline = readback?.nextSummaryExpiry else { return }
            while deadline > .now {
                do { try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow))) }
                catch { return }
            }
            guard !Task.isCancelled else { return }
            discardExpiredSummaries()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.significantTimeChangeNotification)) { _ in
            discardExpiredSummaries()
        }
        .onChange(of: scenePhase) { _, phase in
            discardExpiredSummaries()
            advice = nil
            if phase == .active { Task { await refresh() } }
            else { requestVersion += 1 }
        }
        .onChange(of: model.activityConnectionVersion) { _, _ in
            requestVersion += 1
            readback = nil
            pending = [:]
            withdrawalsPending = []
            advice = nil
            Task { await refresh() }
        }
        .onDisappear {
            requestVersion += 1
            advice = nil
        }
        .alert("Share \(confirmation?.title ?? "summary")?", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { kind in
            Button("Share") { Task { await change(kind, enabled: true) } }
            Button("Cancel", role: .cancel) {}
        } message: { kind in
            Text("\(kind.disclosure) Sample summaries stay on your assistant server for up to 30 days. You can stop sharing anytime.")
        }
    }

    private func discardExpiredSummaries() {
        readback = readback?.retainingCurrentSummaries(at: .now)
    }

    private func status(for item: DerivedHealthRead.Kind) -> String {
        if withdrawalsPending.contains(item.kind) || pending[item.kind]?.enabled == false {
            return "Uploads paused · removal pending"
        }
        if pending[item.kind] != nil { return "Sharing change unconfirmed" }
        if !item.enabled { return "Off" }
        return item.latest == nil ? "No summary available" : "Sharing"
    }

    private func refresh() async {
        guard !changing else { return }
        advice = nil
        requestVersion += 1
        let version = requestVersion
        do {
            let fresh = try await model.readDerivedHealth()
            guard requestVersion == version else { return }
            try apply(fresh)
            error = nil
        } catch {
            guard requestVersion == version else { return }
            readback = nil
            if case APIError.unauthorized = error {
                self.error = "Sign in again and pair this iPhone before sharing health summaries."
            } else {
                self.error = "Couldn’t verify sharing. Pull to refresh."
            }
        }
    }

    private func apply(_ fresh: DerivedHealthRead) throws {
        readback = nil
        guard let scope = model.derivedHealthWithdrawalScope(for: fresh) else { throw APIError.unauthorized }
        var unresolved: Set<DerivedHealthKind> = []
        for item in fresh.kinds {
            if try withdrawals.reconcile(item.kind, in: scope, enabled: item.enabled,
                                         operationId: item.revision == nil ? nil : item.operationId) {
                unresolved.insert(item.kind)
            }
            if let command = pending[item.kind],
               command.scope != fresh.scope || (command.operationId == item.operationId && command.enabled == item.enabled) {
                pending[item.kind] = nil
            }
        }
        withdrawalsPending = unresolved
        readbackScope = scope
        readback = fresh.retainingCurrentSummaries(at: .now)
    }

    private func change(_ kind: DerivedHealthKind, enabled: Bool, briefingEnabled: Bool? = nil) async {
        guard let readback = currentReadback, let scope = readbackScope, !changing else { return }
        advice = nil
        let outstanding = pending[kind]
        let operation: UUID
        do {
            if enabled {
                guard try withdrawals.pending(kind, in: scope) == nil, !hasPendingChange(kind) else { return }
                operation = UUID()
            } else {
                operation = try withdrawals.begin(kind, in: scope, operation: UUID())
                withdrawalsPending.insert(kind)
            }
        } catch {
            self.readback = nil
            self.error = "Couldn’t prepare the sharing change on this iPhone. Pull to refresh and try again."
            return
        }
        let command = readback.command(kind: kind, enabled: enabled, operation: operation.uuidString.lowercased(),
                                       cancelling: outstanding?.enabled == true && !enabled ? outstanding?.operationId : nil,
                                       briefingEnabled: briefingEnabled)
        pending[kind] = command
        changing = true
        requestVersion += 1
        let version = requestVersion
        defer { changing = false }
        do {
            let result = try await model.changeDerivedHealth(command)
            guard version == requestVersion else { return }
            try apply(result.readback)
            let entry = result.readback.kinds.first { $0.kind == kind }
            guard entry?.operationId == command.operationId,
                  entry?.enabled == enabled,
                  briefingEnabled.map({ $0 == (entry?.briefingEnabled == true) }) ?? true,
                  result.receipt.map({ $0.operationId == command.operationId && $0.revision == entry?.revision }) ?? true else {
                self.error = "Couldn’t confirm that sharing change."
                return
            }
            error = nil
        } catch {
            guard version == requestVersion else { return }
            self.error = "Couldn’t confirm that sharing change. Pull to refresh."
        }
    }

    private func checkAdvice() async {
        guard let previous = currentReadback, scenePhase == .active,
              !checkingAdvice, !changing, !hasPendingChange(.sleepWake) else { return }
        checkingAdvice = true
        advice = nil
        defer { checkingAdvice = false }
        let version = requestVersion
        do {
            let fresh = try await model.readDerivedHealth()
            guard requestVersion == version, scenePhase == .active else { return }
            try apply(fresh)
            guard !hasPendingChange(.sleepWake) else { return }
            advice = DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: .now)
        } catch {
            guard requestVersion == version, scenePhase == .active else { return }
            readback = nil
            self.error = "Couldn’t verify sharing. Pull to refresh."
        }
    }

    private func publish(_ kind: DerivedHealthKind) async {
        guard uploading == nil, !changing, let readback = currentReadback, let scope = readbackScope,
              !hasPendingChange(kind), let item = readback.kinds.first(where: { $0.kind == kind }) else { return }
        do {
            if try withdrawals.pending(kind, in: scope) != nil {
                withdrawalsPending.insert(kind)
                return
            }
        } catch {
            self.readback = nil
            self.error = "Couldn’t verify sharing on this iPhone. Pull to refresh."
            return
        }
        guard let command = readback.sample(for: item) else {
            error = "Today’s sample isn’t available yet."
            return
        }
        uploading = kind
        let version = requestVersion
        defer { uploading = nil }
        do {
            try await model.uploadDerivedHealth(command)
            guard requestVersion == version else { return }
            await refresh()
        } catch {
            guard requestVersion == version else { return }
            self.error = "Couldn’t confirm the sample was saved."
        }
    }
}
#endif
