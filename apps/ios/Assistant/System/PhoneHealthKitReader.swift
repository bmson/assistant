import Foundation

import HealthKit

@MainActor
struct PhoneHealthKitReader: PhoneHealthReading {
    private let store = HKHealthStore()

    var isAvailable: Bool { HKHealthStore.isHealthDataAvailable() }

    func requestReadAccess(for kind: PhoneHealthKind) async throws {
        let type: HKObjectType = switch kind {
        case .sleepWake: HKCategoryType(.sleepAnalysis)
        case .steps: HKQuantityType(.stepCount)
        case .workouts: HKObjectType.workoutType()
        }
        try await store.requestAuthorization(toShare: [], read: [type])
    }

    func summary(for kind: PhoneHealthKind, day: PhoneHealthDay, asOf: Date) async throws -> PhoneHealthSummary? {
        switch kind {
        case .sleepWake:
            let end = min(day.sleepSearch.end, asOf)
            let predicate = HKQuery.predicateForSamples(withStart: day.sleepSearch.start, end: end,
                                                        options: [.strictStartDate, .strictEndDate])
            let query = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis),
                                                                            predicate: predicate)],
                                               sortDescriptors: [])
            let samples = try await query.result(for: store)
            try Task.checkCancellation()
            let sleep = samples.compactMap { sample -> PhoneSleepSample? in
                guard let value = HKCategoryValueSleepAnalysis(rawValue: sample.value),
                      sample.endDate > sample.startDate else { return nil }
                let state: PhoneSleepSample.State
                switch value {
                case .awake: state = .awake
                case .asleepUnspecified, .asleepCore, .asleepDeep, .asleepREM: state = .asleep
                default: return nil
                }
                return .init(interval: DateInterval(start: sample.startDate, end: sample.endDate),
                             source: sample.sourceRevision.source.bundleIdentifier, state: state)
            }
            return PhoneSleepSummary.derive(from: sleep, day: day, asOf: asOf).map(PhoneHealthSummary.sleep)
        case .steps:
            let predicate = HKQuery.predicateForSamples(withStart: day.start, end: asOf, options: .strictEndDate)
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = day.timeZone
            let interval = DateComponents(calendar: calendar, timeZone: day.timeZone, day: 1)
            let query = HKStatisticsCollectionQueryDescriptor(
                predicate: .quantitySample(type: HKQuantityType(.stepCount), predicate: predicate),
                options: .cumulativeSum, anchorDate: day.start, intervalComponents: interval
            )
            let result = try await query.result(for: store)
            return result.statistics(for: day.start)?.sumQuantity().map {
                .steps(Int($0.doubleValue(for: .count()).rounded()))
            }
        case .workouts:
            let predicate = HKQuery.predicateForSamples(withStart: day.start, end: asOf,
                                                        options: [.strictStartDate, .strictEndDate])
            let query = HKSampleQueryDescriptor(predicates: [.workout(predicate)], sortDescriptors: [])
            let workouts = try await query.result(for: store)
            guard !workouts.isEmpty else { return nil }
            return .workouts(count: workouts.count, duration: workouts.reduce(0) { $0 + $1.duration })
        }
    }
}

/// HealthKit decides when a sleep change can wake the app. No timer polls Health.
@MainActor
private final class PhoneSleepObserver: PhoneSleepDelivery {
    private let store = HKHealthStore()
    private let type = HKCategoryType(.sleepAnalysis)
    private var observer: HKObserverQuery?
    private var registration: Task<Void, Never>?

    func start(onChange: @escaping @MainActor () async -> Void, onFailure: @escaping @MainActor () -> Void) {
        guard observer == nil else { return }
        let query = HKObserverQuery(sampleType: type, predicate: nil) { [weak self] query, finish, error in
            Task { @MainActor in
                guard self?.observer === query else { finish(); return }
                guard error == nil else { onFailure(); finish(); return }
                // A suspended or uncooperative read must never hold HealthKit's acknowledgement.
                let read = Task { await onChange() }
                let deadline = Task {
                    do { try await Task.sleep(for: .seconds(15)) } catch { return }
                    guard !Task.isCancelled else { return }
                    read.cancel()
                    finish()
                }
                await read.value
                if !read.isCancelled {
                    deadline.cancel()
                    finish()
                }
            }
        }
        observer = query
        store.execute(query)
        // Serialize registration and withdrawal so a late enable cannot undo a stop.
        registration = Task { [registration, store, type] in
            await registration?.value
            do { try await store.enableBackgroundDelivery(for: type, frequency: .immediate) }
            catch { onFailure() }
        }
    }

    func stop() {
        if let observer { store.stop(observer) }
        observer = nil
        registration = Task { [registration, store, type] in
            await registration?.value
            try? await store.disableBackgroundDelivery(for: type)
        }
    }
}

extension PhoneHealthSettings {
    // One device-level choice and request lifecycle, even if Settings opens again.
    static let live = PhoneHealthSettings(
        reader: PhoneHealthKitReader(), defaults: .standard, delivery: PhoneSleepObserver(),
        historyURL: URL.applicationSupportDirectory.appending(path: "LocalWakeCoverage/days.json")
    )
}
