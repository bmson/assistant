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

extension PhoneHealthSettings {
    // One device-level choice and request lifecycle, even if Settings opens again.
    static let live = PhoneHealthSettings(reader: PhoneHealthKitReader(), defaults: .standard)
}
