import Foundation
import Observation

enum PhoneHealthKind: String, CaseIterable, Identifiable {
    case sleepWake, steps, workouts

    var id: Self { self }

    var title: String {
        switch self {
        case .sleepWake: "Sleep & wake"
        case .steps: "Steps"
        case .workouts: "Workouts"
        }
    }

    var disclosure: String {
        switch self {
        case .sleepWake: "Read sleep analysis to show your overnight sleep window and estimated wake time."
        case .steps: "Read step count to show your daily total."
        case .workouts: "Read workouts to show how many you started and finished today and their total duration."
        }
    }
}

struct PhoneHealthDay: Equatable {
    let timeZone: TimeZone
    let start: Date
    let end: Date
    let cutoff: Date
    let sleepSearch: DateInterval

    init(at date: Date, timeZone: TimeZone) {
        self.timeZone = timeZone
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let day = calendar.dateInterval(of: .day, for: date)!
        start = day.start
        end = day.end
        cutoff = calendar.date(bySettingHour: 7, minute: 0, second: 0, of: day.start)!
        let previousDay = calendar.date(byAdding: .day, value: -1, to: day.start)!
        let evening = calendar.date(bySettingHour: 18, minute: 0, second: 0, of: previousDay)!
        let noon = calendar.date(bySettingHour: 12, minute: 0, second: 0, of: day.start)!
        sleepSearch = DateInterval(start: evening, end: noon)
    }

    func contains(_ date: Date) -> Bool { start <= date && date < end }
}

struct PhoneSleepSample {
    enum State { case asleep, awake }
    let interval: DateInterval
    // Used only while summarizing to avoid pairing one source's sleep with another's wake.
    let source: String
    let state: State
}

struct PhoneSleepSummary: Equatable {
    let window: DateInterval
    let estimatedWake: Date?

    static func derive(from samples: [PhoneSleepSample], day: PhoneHealthDay, asOf: Date) -> Self? {
        let usable = samples.filter {
            $0.interval.duration > 0 &&
            $0.interval.start >= day.sleepSearch.start &&
            $0.interval.end <= min(day.sleepSearch.end, asOf)
        }
        let sources = Dictionary(grouping: usable, by: \.source)

        // Group sleep from one source at a time. Pick the episode with the most
        // observed sleep that reaches this morning. Overlapping stages count once.
        var episodes: [(summary: Self, asleep: TimeInterval)] = []
        for records in sources.values {
            let asleep = records.filter { $0.state == .asleep }.map(\.interval)
            let awake = records.filter { $0.state == .awake }.map(\.interval)
            var group: [DateInterval] = []
            for interval in asleep.sorted(by: { $0.start < $1.start }) {
                if let last = group.last {
                    if interval.start <= last.end {
                        group[group.count - 1] = DateInterval(start: last.start, end: max(last.end, interval.end))
                        continue
                    }
                    if interval.start.timeIntervalSince(last.end) > 90 * 60 {
                        if let episode = episode(group, awake: awake, day: day) { episodes.append(episode) }
                        group.removeAll()
                    }
                }
                group.append(interval)
            }
            if let episode = episode(group, awake: awake, day: day) { episodes.append(episode) }
        }
        let sorted = episodes.sorted {
            if $0.asleep != $1.asleep { return $0.asleep > $1.asleep }
            if $0.summary.window.start != $1.summary.window.start {
                return $0.summary.window.start < $1.summary.window.start
            }
            return $0.summary.window.end < $1.summary.window.end
        }
        guard let best = sorted.first else { return nil }
        // Equally ranked sources must agree on wake before we show an estimate.
        let tied = sorted.prefix { $0.asleep == best.asleep && $0.summary.window == best.summary.window }
        let wake = tied.allSatisfy { $0.summary.estimatedWake == best.summary.estimatedWake }
            ? best.summary.estimatedWake : nil
        return Self(window: best.summary.window, estimatedWake: wake)
    }

    private static func episode(
        _ asleep: [DateInterval], awake: [DateInterval], day: PhoneHealthDay
    ) -> (summary: Self, asleep: TimeInterval)? {
        guard let start = asleep.first?.start, let end = asleep.last?.end, end > day.start else { return nil }
        // Require a sustained explicit awake segment at the end of observed sleep.
        // An in-bed sample or a final asleep timestamp alone cannot establish wake.
        let wake = awake.contains { $0.start == end && $0.duration >= 10 * 60 } ? end : nil
        return (Self(window: DateInterval(start: start, end: end), estimatedWake: wake),
                asleep.reduce(0) { $0 + $1.duration })
    }
}

enum PhoneHealthSummary: Equatable {
    case sleep(PhoneSleepSummary)
    case steps(Int)
    case workouts(count: Int, duration: TimeInterval)
}

struct PhoneHealthObservation: Equatable {
    struct WakeEvidence: Equatable {
        let day: PhoneHealthDay
        let estimate: Date
        let firstAvailableAt: Date

        var knownByCutoff: Bool { firstAvailableAt <= day.cutoff }
    }

    let summary: PhoneHealthSummary
    let availableAt: Date
    private let wakeEvidence: WakeEvidence?

    init(summary: PhoneHealthSummary, availableAt: Date, wakeEvidence: WakeEvidence? = nil) {
        self.summary = summary
        self.availableAt = availableAt
        self.wakeEvidence = wakeEvidence
    }

    /// A timing result belongs to this estimate, owner-local day and zone.
    /// An unavailable estimate cannot establish that a deadline was missed.
    func wakeTiming(on day: PhoneHealthDay) -> WakeEvidence? {
        guard case .sleep(let sleep) = summary, let wake = sleep.estimatedWake,
              day.contains(wake), day.contains(availableAt) else { return nil }
        let evidence = wakeEvidence ?? WakeEvidence(day: day, estimate: wake, firstAvailableAt: availableAt)
        guard evidence.day == day, evidence.estimate == wake,
              wake <= evidence.firstAvailableAt, evidence.firstAvailableAt <= availableAt else { return nil }
        return evidence
    }

    func wakeKnownByCutoff(on day: PhoneHealthDay) -> Bool {
        wakeTiming(on: day)?.knownByCutoff == true
    }
}

@MainActor
protocol PhoneHealthReading {
    var isAvailable: Bool { get }
    func requestReadAccess(for kind: PhoneHealthKind) async throws
    func summary(for kind: PhoneHealthKind, day: PhoneHealthDay, asOf: Date) async throws -> PhoneHealthSummary?
}

@MainActor
@Observable
final class PhoneHealthSettings {
    enum Status: Equatable {
        case off, requesting, loading, unavailable, failed
        case summary(PhoneHealthObservation)
    }

    private(set) var statuses: [PhoneHealthKind: Status] = [:]
    private static let wakeOnOpenKey = "phoneHealth.refreshSleepOnOpen"
    private(set) var refreshesSleepOnOpen: Bool
    private var automaticWakeRevision: UUID?
    private let reader: any PhoneHealthReading
    private let defaults: UserDefaults
    private let now: () -> Date
    private var currentTimeZone: TimeZone? {
        didSet {
            if oldValue != currentTimeZone { wakeEvidence = nil }
        }
    }
    private var wakeEvidence: PhoneHealthObservation.WakeEvidence?
    private var requests: [PhoneHealthKind: Task<Void, Never>] = [:]
    private var revisions: [PhoneHealthKind: UUID] = [:]

    init(reader: any PhoneHealthReading, defaults: UserDefaults, now: @escaping () -> Date = Date.init) {
        self.reader = reader
        self.defaults = defaults
        refreshesSleepOnOpen = defaults.bool(forKey: Self.wakeOnOpenKey)
            && defaults.bool(forKey: Self.preferenceKey(.sleepWake))
        self.now = now
    }

    var isAvailable: Bool { reader.isAvailable }

    func isEnabled(_ kind: PhoneHealthKind) -> Bool { defaults.bool(forKey: Self.preferenceKey(kind)) }

    func enable(_ kind: PhoneHealthKind, timeZone: TimeZone) async {
        guard isAvailable, !isEnabled(kind), statuses[kind] != .requesting else { return }
        currentTimeZone = timeZone
        await run(kind, status: .requesting) { revision in
            do {
                try await self.reader.requestReadAccess(for: kind)
                guard self.isCurrent(kind, revision) else { return }
                self.defaults.set(true, forKey: Self.preferenceKey(kind))
                await self.read(kind, timeZone: self.currentTimeZone ?? timeZone, revision: revision)
            } catch {
                if self.isCurrent(kind, revision) { self.statuses[kind] = .failed }
            }
        }
    }

    func setRefreshSleepOnOpen(_ enabled: Bool) {
        guard !enabled || isEnabled(.sleepWake) else { return }
        refreshesSleepOnOpen = enabled
        if enabled {
            defaults.set(true, forKey: Self.wakeOnOpenKey)
        } else {
            defaults.removeObject(forKey: Self.wakeOnOpenKey)
            cancelAutomaticWakeRead()
        }
    }

    // Only an active scene supplies a zone. This path cannot request authorization.
    func refreshWakeOnOpen(timeZone: TimeZone?) async {
        guard !Task.isCancelled else { return }
        guard let timeZone else {
            cancelAutomaticWakeRead()
            return
        }
        guard refreshesSleepOnOpen, isEnabled(.sleepWake) else { return }
        if currentTimeZone == timeZone, requests[.sleepWake]?.isCancelled == false { return }
        currentTimeZone = timeZone
        await run(.sleepWake, status: .loading, automatic: true) { revision in
            await self.read(.sleepWake, timeZone: timeZone, revision: revision)
        }
    }

    private func cancelAutomaticWakeRead() {
        guard let revision = automaticWakeRevision, revisions[.sleepWake] == revision else { return }
        automaticWakeRevision = nil
        revisions[.sleepWake] = nil
        requests.removeValue(forKey: .sleepWake)?.cancel()
        statuses[.sleepWake] = .unavailable
    }

    func disable(_ kind: PhoneHealthKind) {
        if kind == .sleepWake { setRefreshSleepOnOpen(false) }
        defaults.removeObject(forKey: Self.preferenceKey(kind))
        revisions[kind] = nil
        requests.removeValue(forKey: kind)?.cancel()
        if kind == .sleepWake { wakeEvidence = nil }
        statuses[kind] = .off
    }

    func refresh(timeZone: TimeZone) async {
        if currentTimeZone != timeZone { cancelAutomaticWakeRead() }
        currentTimeZone = timeZone
        await withTaskGroup(of: Void.self) { group in
            for kind in PhoneHealthKind.allCases where isEnabled(kind) {
                group.addTask { await self.refresh(kind, timeZone: timeZone) }
            }
        }
    }

    private func refresh(_ kind: PhoneHealthKind, timeZone: TimeZone) async {
        guard isEnabled(kind) else { return }
        // Settings and the app can become active together. Share that sleep read.
        if kind == .sleepWake, automaticWakeRevision != nil, let request = requests[kind], !request.isCancelled {
            await request.value
            return
        }
        await run(kind, status: .loading) { revision in
            await self.read(kind, timeZone: self.currentTimeZone ?? timeZone, revision: revision)
        }
    }

    private func read(_ kind: PhoneHealthKind, timeZone: TimeZone, revision: UUID) async {
        statuses[kind] = .loading
        let asOf = now()
        let day = PhoneHealthDay(at: asOf, timeZone: timeZone)
        do {
            let summary = isAvailable ? try await reader.summary(for: kind, day: day, asOf: asOf) : nil
            guard isCurrent(kind, revision) else { return }
            let availableAt = now()
            guard let summary, day.contains(availableAt), currentTimeZone == timeZone else {
                if kind == .sleepWake { wakeEvidence = nil }
                statuses[kind] = .unavailable
                return
            }
            if kind == .sleepWake {
                rememberWake(in: summary, day: day, availableAt: availableAt)
            }
            statuses[kind] = .summary(.init(
                summary: summary, availableAt: availableAt, wakeEvidence: kind == .sleepWake ? wakeEvidence : nil
            ))
        } catch {
            guard isCurrent(kind, revision) else { return }
            if kind == .sleepWake { wakeEvidence = nil }
            statuses[kind] = .failed
        }
    }

    private func rememberWake(in summary: PhoneHealthSummary, day: PhoneHealthDay, availableAt: Date) {
        guard case .sleep(let sleep) = summary, let wake = sleep.estimatedWake,
              day.contains(wake), wake <= availableAt else {
            wakeEvidence = nil
            return
        }
        if wakeEvidence?.day == day, wakeEvidence?.estimate == wake { return }
        wakeEvidence = .init(day: day, estimate: wake, firstAvailableAt: availableAt)
    }

    private func run(
        _ kind: PhoneHealthKind, status: Status, automatic: Bool = false,
        operation: @escaping @MainActor (UUID) async -> Void
    ) async {
        requests[kind]?.cancel()
        let revision = UUID()
        revisions[kind] = revision
        if kind == .sleepWake { automaticWakeRevision = automatic ? revision : nil }
        statuses[kind] = status
        let task = Task {
            guard isCurrent(kind, revision) else { return }
            await operation(revision)
        }
        requests[kind] = task
        if automatic {
            // SwiftUI may cancel the active scene task without starting an inactive one.
            // Cancel only its read, even if a new scene is already refreshing the same day.
            await withTaskCancellationHandler {
                await task.value
            } onCancel: {
                task.cancel()
            }
        } else {
            await task.value
        }
        if revisions[kind] == revision {
            if automatic, task.isCancelled, statuses[kind] == .loading { statuses[kind] = .unavailable }
            requests[kind] = nil
            if automaticWakeRevision == revision { automaticWakeRevision = nil }
        }
    }

    private func isCurrent(_ kind: PhoneHealthKind, _ revision: UUID) -> Bool {
        revisions[kind] == revision && !Task.isCancelled
    }

    private static func preferenceKey(_ kind: PhoneHealthKind) -> String { "phoneHealth.enabled.\(kind.rawValue)" }
}
