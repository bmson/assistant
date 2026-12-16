import SwiftUI

#if DEBUG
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
#endif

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

    // The same aggregate and encoder are used by the local check and the
    // fictional preview. Match dailyHealthSummary in packages/persistence.
    static func aggregate(_ summary: PhoneHealthSummary, for kind: DerivedHealthKind,
                          day: PhoneHealthDay, asOf: Date) -> Self? {
        guard day.contains(asOf) else { return nil }
        switch (kind, summary) {
        case (.steps, .steps(let count)):
            guard (0...100_000).contains(count) else { return nil }
            return Self(kind: kind, count: count)
        case (.workouts, .workouts(let count, let duration)):
            guard (0...100).contains(count), duration.isFinite, (0...86_400).contains(duration),
                  (count == 0) == (duration == 0) else { return nil }
            let minutes = Int(duration / 60)
            guard count == 0 || minutes > 0 else { return nil }
            return Self(kind: kind, count: count, minutes: minutes)
        case (.sleepWake, .sleep(let sleep)):
            let window = sleep.window
            guard window.start >= day.sleepSearch.start, window.end > day.start,
                  window.end <= min(day.sleepSearch.end, asOf),
                  let asleep = sleep.asleepDuration, asleep.isFinite, asleep > 0,
                  asleep <= window.duration, asleep <= 86_400,
                  sleep.estimatedWake == nil || sleep.estimatedWake == window.end else { return nil }
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = day.timeZone
            func minute(_ date: Date) -> Int {
                calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
            }
            return Self(kind: kind, sleepStartMinute: minute(window.start), sleepEndMinute: minute(window.end),
                        asleepMinutes: Int(asleep / 60), wakeMinute: sleep.estimatedWake.map(minute))
        default:
            return nil
        }
    }
}

// No owner, credentials, transport, or new HealthKit reads. Only a status
// leaves this check. Even the encoded summary is discarded on return.
enum DerivedHealthCheck: Equatable {
    case verified, unavailable, invalid

    @MainActor
    static func run(_ kind: PhoneHealthKind, settings: PhoneHealthSettings,
                    timeZone: TimeZone, now: Date) -> Self {
        let day = PhoneHealthDay(at: now, timeZone: timeZone)
        guard settings.isEnabled(kind), settings.currentTimeZone == timeZone,
              case .summary(let observation) = settings.statuses[kind],
              day.contains(observation.availableAt), observation.availableAt <= now else { return .unavailable }
        guard let target = DerivedHealthKind(rawValue: kind.rawValue),
              let summary = DerivedHealthSummary.aggregate(observation.summary, for: target,
                                                            day: day, asOf: observation.availableAt),
              let data = try? JSONEncoder().encode(summary),
              let fields = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              fields["kind"] as? String == target.rawValue,
              (try? JSONDecoder().decode(DerivedHealthSummary.self, from: data)) == summary else { return .invalid }
        let allowed: Set<String> = switch target {
        case .sleepWake: ["kind", "sleepStartMinute", "sleepEndMinute", "asleepMinutes", "wakeMinute"]
        case .steps: ["kind", "count"]
        case .workouts: ["kind", "count", "minutes"]
        }
        return Set(fields.keys) == allowed ? .verified : .invalid
    }

    var message: String {
        switch self {
        case .verified: "Summary format verified on this iPhone. Nothing was sent."
        case .unavailable: "Refresh today’s summary to check it. Nothing was sent."
        case .invalid: "Couldn’t verify the summary format. Nothing was sent."
        }
    }
}

@MainActor
struct DerivedHealthCheckButton: View {
    let kind: PhoneHealthKind
    let settings: PhoneHealthSettings
    let timeZone: TimeZone
    @Environment(\.scenePhase) private var scenePhase
    @State private var result: DerivedHealthCheck?

    var body: some View {
        if case .summary(_) = settings.statuses[kind] {
            Button("Check summary format on this iPhone") {
                guard scenePhase == .active else { return }
                result = DerivedHealthCheck.run(kind, settings: settings, timeZone: timeZone,
                                                now: settings.localCheckTime)
            }
            .frame(minHeight: 44)
            .accessibilityIdentifier("phone-health.check-\(kind.rawValue)")
            .onChange(of: settings.statuses[kind]) { _, _ in result = nil }
            .onChange(of: timeZone) { _, _ in result = nil }
            .onDisappear { result = nil }
            if let result {
                Text(result.message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("phone-health.check-result-\(kind.rawValue)")
            }
        }
    }
}

#if DEBUG
extension DerivedHealthSummary {
    static func example(_ kind: DerivedHealthKind, day: PhoneHealthDay, asOf: Date) -> Self? {
        switch kind {
        case .sleepWake:
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = day.timeZone
            func time(_ hour: Int, _ minute: Int) -> Date? {
                calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day.start)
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
            return aggregate(.sleep(observed), for: kind, day: day, asOf: asOf)
        case .steps:
            return aggregate(.steps(0), for: kind, day: day, asOf: asOf)
        case .workouts:
            return aggregate(.workouts(count: 2, duration: 35 * 60), for: kind, day: day, asOf: asOf)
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
        guard kind.enabled, let revision = kind.revision,
              let current = kinds.first(where: { $0.kind == kind.kind }),
              current.enabled, current.revision == revision, current.operationId == kind.operationId,
              let zone = TimeZone(identifier: timeZone) else { return nil }
        let calendar = Calendar(identifier: .iso8601)
        let parts = calendar.dateComponents(in: zone, from: now)
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        let date = String(format: "%04d-%02d-%02d", year, month, day)
        let ownerDay = PhoneHealthDay(at: now, timeZone: zone)
        guard let summary = DerivedHealthSummary.example(kind.kind, day: ownerDay, asOf: now) else { return nil }
        return DerivedHealthUpload(ownerId: ownerId, scope: scope, revision: revision, date: date,
                                   summary: summary)
    }

    func confirms(_ upload: DerivedHealthUpload, at now: Date) -> Bool {
        guard ownerId == upload.ownerId, scope == upload.scope,
              let item = kinds.first(where: { $0.kind == upload.summary.kind }),
              item.enabled, item.revision == upload.revision,
              let latest = item.latest, let expiry = latest.expiresAt, expiry > now else { return false }
        return latest.date == upload.date && latest.summary == upload.summary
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

// A scene transition invalidates both displayed values and outstanding reads.
// Consent commands and durable withdrawal markers have a separate lifetime.
struct DerivedHealthReadbackSession {
    var readback: DerivedHealthRead?
    private(set) var version = 0
    private(set) var changing = false
    private var refreshAfterChange = false

    mutating func invalidate() {
        version += 1
        readback = nil
        refreshAfterChange = false
    }

    mutating func beginRefresh() -> Int? {
        guard !changing else {
            refreshAfterChange = true
            return nil
        }
        version += 1
        return version
    }

    mutating func beginChange() -> Int {
        changing = true
        version += 1
        return version
    }

    mutating func finishChange() -> Bool {
        changing = false
        defer { refreshAfterChange = false }
        return refreshAfterChange
    }
}

@MainActor
struct DerivedHealthView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var session = DerivedHealthReadbackSession()
    @State private var confirmation: DerivedHealthKind?
    @State private var readbackScope: DerivedHealthWithdrawals.Scope?
    @State private var withdrawalsPending: Set<DerivedHealthKind> = []
    @State private var pending: [DerivedHealthKind: DerivedHealthConsent] = [:]
    @State private var visible = false
    @State private var uploading: DerivedHealthKind?
    @State private var error: String?
    @State private var checkingAdvice = false
    @State private var advice: DerivedHealthSuggestion?

    private let withdrawals = DerivedHealthWithdrawals()

    private var changing: Bool { session.changing }

    private var currentReadback: DerivedHealthRead? {
        guard visible, scenePhase == .active, let readback = session.readback, let readbackScope,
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
        .task {
            visible = true
            await refresh()
        }
        .task(id: session.readback?.nextSummaryExpiry) {
            guard let deadline = session.readback?.nextSummaryExpiry else { return }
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
            if phase == .active { scheduleRefresh() }
            else { invalidateReadback() }
        }
        .onChange(of: model.activityConnectionVersion) { _, _ in
            invalidateReadback()
            pending = [:]
            withdrawalsPending = []
            scheduleRefresh()
        }
        .onDisappear {
            visible = false
            invalidateReadback()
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

    private func invalidateReadback() {
        session.invalidate()
        readbackScope = nil
        advice = nil
        confirmation = nil
    }

    private func discardExpiredSummaries() {
        session.readback = session.readback?.retainingCurrentSummaries(at: .now)
    }

    private func status(for item: DerivedHealthRead.Kind) -> String {
        if withdrawalsPending.contains(item.kind) || pending[item.kind]?.enabled == false {
            return "Uploads paused · removal pending"
        }
        if pending[item.kind] != nil { return "Sharing change unconfirmed" }
        if !item.enabled { return "Off" }
        return item.latest == nil ? "No summary available" : "Sharing"
    }

    private func scheduleRefresh() {
        // The task can start after the scene has already gone inactive again.
        let version = session.version
        Task {
            guard session.version == version else { return }
            await refresh()
        }
    }

    private func refresh(confirming upload: DerivedHealthUpload? = nil) async {
        guard visible, scenePhase == .active, let version = session.beginRefresh() else { return }
        advice = nil
        let previousScope = readbackScope
        do {
            let fresh = try await model.readDerivedHealth()
            guard session.version == version, scenePhase == .active else { return }
            try apply(fresh)
            if let upload, previousScope != readbackScope || hasPendingChange(upload.summary.kind)
                || !fresh.confirms(upload, at: .now) {
                error = "Couldn’t confirm the sample was saved."
                return
            }
            error = nil
        } catch {
            guard session.version == version, scenePhase == .active else { return }
            session.readback = nil
            if case APIError.unauthorized = error {
                self.error = "Sign in again and pair this iPhone before sharing health summaries."
            } else {
                self.error = "Couldn’t verify sharing. Pull to refresh."
            }
        }
    }

    private func apply(_ fresh: DerivedHealthRead) throws {
        session.readback = nil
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
        session.readback = fresh.retainingCurrentSummaries(at: .now)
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
            session.readback = nil
            self.error = "Couldn’t prepare the sharing change on this iPhone. Pull to refresh and try again."
            return
        }
        let command = readback.command(kind: kind, enabled: enabled, operation: operation.uuidString.lowercased(),
                                       cancelling: outstanding?.enabled == true && !enabled ? outstanding?.operationId : nil,
                                       briefingEnabled: briefingEnabled)
        pending[kind] = command
        let version = session.beginChange()
        defer {
            // A foreground refresh may have arrived before the write settled.
            // Reconcile its saved operation by reading, never by resubmitting.
            if session.finishChange() { scheduleRefresh() }
        }
        do {
            let result = try await model.changeDerivedHealth(command)
            guard session.version == version, scenePhase == .active else { return }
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
            guard session.version == version, scenePhase == .active else { return }
            self.error = "Couldn’t confirm that sharing change. Pull to refresh."
        }
    }

    private func checkAdvice() async {
        guard let previous = currentReadback, scenePhase == .active,
              !checkingAdvice, !changing, !hasPendingChange(.sleepWake) else { return }
        checkingAdvice = true
        advice = nil
        defer { checkingAdvice = false }
        let version = session.version
        do {
            let fresh = try await model.readDerivedHealth()
            guard session.version == version, scenePhase == .active else { return }
            try apply(fresh)
            guard !hasPendingChange(.sleepWake) else { return }
            advice = DerivedHealthSuggestion.verified(in: fresh, matching: previous, now: .now)
        } catch {
            guard session.version == version, scenePhase == .active else { return }
            session.readback = nil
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
            session.readback = nil
            self.error = "Couldn’t verify sharing on this iPhone. Pull to refresh."
            return
        }
        guard let command = readback.sample(for: item) else {
            error = "Today’s sample isn’t available yet."
            return
        }
        uploading = kind
        advice = nil
        let version = session.version
        defer { uploading = nil }
        do {
            try await model.uploadDerivedHealth(command)
            guard session.version == version, scenePhase == .active else { return }
            await refresh(confirming: command)
        } catch {
            guard session.version == version, scenePhase == .active else { return }
            self.error = "Couldn’t confirm the sample was saved."
        }
    }
}
#endif
