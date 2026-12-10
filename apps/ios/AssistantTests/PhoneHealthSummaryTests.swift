import XCTest
@testable import Assistant

final class PhoneHealthSummaryTests: XCTestCase {
    private let zone = TimeZone(identifier: "America/Los_Angeles")!

    func testWakeCoverageUsesAvailabilityTimeAndInclusiveOwnerLocalCutoff() throws {
        let day = PhoneHealthDay(at: date("2026-11-19T14:55:00Z"), timeZone: zone)
        let wake = date("2026-11-19T14:42:00Z")
        let evidence = [
            sleep("2026-11-19T07:00:00Z", "2026-11-19T14:42:00Z"),
            sleep("2026-11-19T14:42:00Z", "2026-11-19T14:55:00Z", state: .awake)
        ]

        for (clock, expected) in [("14:55:00", true), ("15:00:00", true),
                                  ("15:00:00.001", false), ("15:01:00", false)] {
            let availableAt = date("2026-11-19T\(clock)Z")
            let summary = try XCTUnwrap(PhoneSleepSummary.derive(from: evidence, day: day, asOf: availableAt))
            XCTAssertEqual(summary.estimatedWake, wake)
            XCTAssertEqual(PhoneHealthObservation(summary: .sleep(summary), availableAt: availableAt)
                .wakeKnownByCutoff(on: day), expected, clock)
        }
    }

#if DEBUG
    func testSharingPreviewUsesExplicitFictionalWakeEvidence() throws {
        let available = date("2026-11-19T14:55:00Z")
        let day = PhoneHealthDay(at: available, timeZone: zone)
        let incomplete = try XCTUnwrap(DerivedHealthSummary.example(
            .sleepWake, day: day, asOf: date("2026-11-19T14:51:00Z")
        ))
        XCTAssertNil(incomplete.wakeMinute)

        let observed = try XCTUnwrap(DerivedHealthSummary.example(.sleepWake, day: day, asOf: available))
        XCTAssertEqual(observed.wakeMinute, 402)
        XCTAssertEqual(observed.asleepMinutes, 325)
    }
#endif

    func testSleepWindowEndingAtCutoffDoesNotEstablishWake() throws {
        let day = PhoneHealthDay(at: date("2026-11-19T15:00:00Z"), timeZone: zone)
        let evidence = [sleep("2026-11-19T07:00:00Z", "2026-11-19T15:00:00Z")]
        let summary = try XCTUnwrap(PhoneSleepSummary.derive(from: evidence, day: day, asOf: day.cutoff))
        XCTAssertEqual(summary.window.end, day.cutoff)
        XCTAssertNil(summary.estimatedWake)
        XCTAssertFalse(PhoneHealthObservation(summary: .sleep(summary), availableAt: day.cutoff)
            .wakeKnownByCutoff(on: day))
    }

    func testEarlyAwakeStageOtherSourceAndFutureDataDoNotEstablishWake() throws {
        let day = PhoneHealthDay(at: date("2026-11-19T14:55:00Z"), timeZone: zone)
        let evidence = [
            sleep("2026-11-19T07:00:00Z", "2026-11-19T10:15:00Z"),
            sleep("2026-11-19T10:15:00Z", "2026-11-19T10:30:00Z", state: .awake),
            sleep("2026-11-19T10:30:00Z", "2026-11-19T14:42:00Z"),
            sleep("2026-11-19T14:42:00Z", "2026-11-19T14:54:00Z", source: "other", state: .awake),
            sleep("2026-11-19T14:42:00Z", "2026-11-19T15:01:00Z", state: .awake)
        ]
        let summary = try XCTUnwrap(PhoneSleepSummary.derive(
            from: evidence, day: day, asOf: date("2026-11-19T14:55:00Z")
        ))
        XCTAssertEqual(summary.window.end, date("2026-11-19T14:42:00Z"))
        XCTAssertNil(summary.estimatedWake)
    }

    func testGapAndRepeatedHourUseCalendarDaysAndAbsoluteWakeEvidence() throws {
        for (dayString, midnightUTC, wakeUTC, observedUTC, cutoffUTC, seconds) in [
            ("2026-03-08", "08:00:00", "13:42:00", "13:55:00", "14:00:00", 23 * 3600),
            ("2026-11-01", "07:00:00", "14:42:00", "14:55:00", "15:00:00", 25 * 3600)
        ] {
            let awake = date("\(dayString)T\(wakeUTC)Z")
            let observed = date("\(dayString)T\(observedUTC)Z")
            let day = PhoneHealthDay(at: observed, timeZone: zone)
            XCTAssertEqual(day.start, date("\(dayString)T\(midnightUTC)Z"))
            XCTAssertEqual(day.end.timeIntervalSince(day.start), TimeInterval(seconds))
            XCTAssertEqual(day.cutoff, date("\(dayString)T\(cutoffUTC)Z"))
            let evidence = [
                PhoneSleepSample(interval: DateInterval(start: day.start, end: awake),
                                 source: "synthetic", state: .asleep),
                PhoneSleepSample(interval: DateInterval(start: awake, end: observed),
                                 source: "synthetic", state: .awake)
            ]
            let summary = try XCTUnwrap(PhoneSleepSummary.derive(from: evidence, day: day, asOf: observed))
            XCTAssertTrue(PhoneHealthObservation(summary: .sleep(summary), availableAt: observed)
                .wakeKnownByCutoff(on: day))
        }
    }

    @MainActor func testCategoriesStartOffAndMissingDataDoesNotEraseMeasuredZero() async {
        let reader = SyntheticPhoneHealthReader()
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults())
        await settings.refresh(timeZone: zone)
        XCTAssertTrue(PhoneHealthKind.allCases.allSatisfy { !settings.isEnabled($0) })
        XCTAssertEqual(reader.authorizations, [])
        XCTAssertEqual(reader.reads, [])

        await settings.enable(.steps, timeZone: zone)
        await settings.enable(.workouts, timeZone: zone)
        XCTAssertEqual(reader.authorizations, [.steps, .workouts])
        XCTAssertEqual(reader.reads, [.steps, .workouts])
        guard case .summary(let steps) = settings.statuses[.steps] else {
            return XCTFail("Expected the measured zero step count")
        }
        XCTAssertEqual(steps.summary, .steps(0))
        XCTAssertEqual(settings.statuses[.workouts], .unavailable)
        settings.disable(.steps)
        XCTAssertEqual(settings.statuses[.steps], .off)
        XCTAssertFalse(settings.isEnabled(.steps))
        XCTAssertTrue(settings.isEnabled(.workouts))
    }

    @MainActor func testSlowReadUsesWhenSummaryBecameAvailable() async throws {
        let reader = SyntheticPhoneHealthReader()
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let early = date("2026-11-19T14:55:00Z")
        let late = date("2026-11-19T15:01:00Z")
        var clock = early
        let day = PhoneHealthDay(at: early, timeZone: zone)
        let summary = try XCTUnwrap(PhoneSleepSummary.derive(from: [
            sleep("2026-11-19T07:00:00Z", "2026-11-19T14:42:00Z"),
            sleep("2026-11-19T14:42:00Z", "2026-11-19T14:55:00Z", state: .awake)
        ], day: day, asOf: early))
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        let enable = Task { await settings.enable(.sleepWake, timeZone: zone) }
        var updates = began.makeAsyncIterator()
        _ = await updates.next()
        clock = late
        reader.pendingRead?.resume(returning: .sleep(summary))
        await enable.value
        guard case .summary(let observation) = settings.statuses[.sleepWake] else {
            return XCTFail("Expected a wake result after the delayed read")
        }
        XCTAssertEqual(observation.availableAt, late)
        XCTAssertEqual(observation.summary, .sleep(summary))
        XCTAssertFalse(observation.wakeKnownByCutoff(on: day))
    }

    @MainActor func testPendingReadCannotRestoreWithdrawnSummary() async {
        let reader = SyntheticPhoneHealthReader()
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults())
        let enable = Task { await settings.enable(.steps, timeZone: zone) }
        var updates = began.makeAsyncIterator()
        _ = await updates.next()

        XCTAssertEqual(settings.statuses[.steps], .loading)
        settings.disable(.steps)
        reader.pendingRead?.resume(returning: .steps(123))
        await enable.value

        XCTAssertEqual(settings.statuses[.steps], .off)
        XCTAssertFalse(settings.isEnabled(.steps))
        await settings.refresh(timeZone: zone)
        XCTAssertEqual(reader.reads, [.steps])
    }

    @MainActor func testCancelledSetupCannotGrantConsentOrStartRead() async {
        let reader = SyntheticPhoneHealthReader()
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredAuthorization = { signal.yield(()) }
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults())
        let enable = Task { await settings.enable(.steps, timeZone: zone) }
        var updates = began.makeAsyncIterator()
        _ = await updates.next()

        settings.disable(.steps)
        reader.pendingAuthorization?.resume()
        await enable.value
        XCTAssertEqual(settings.statuses[.steps], .off)
        XCTAssertFalse(settings.isEnabled(.steps))
        XCTAssertEqual(reader.reads, [])
    }

    private func date(_ value: String) -> Date {
        let formatter = ISO8601DateFormatter()
        if value.contains(".") { formatter.formatOptions.insert(.withFractionalSeconds) }
        return formatter.date(from: value)!
    }

    private func sleep(_ start: String, _ end: String, source: String = "synthetic",
                       state: PhoneSleepSample.State = .asleep) -> PhoneSleepSample {
        .init(interval: DateInterval(start: date(start), end: date(end)), source: source, state: state)
    }

    private func freshDefaults() -> UserDefaults {
        let key = "phone-health-test.\(UUID())"
        let defaults = UserDefaults(suiteName: key)!
        addTeardownBlock { UserDefaults(suiteName: key)?.removePersistentDomain(forName: key) }
        return defaults
    }
}

@MainActor private final class SyntheticPhoneHealthReader: PhoneHealthReading {
    let isAvailable = true
    private(set) var authorizations: [PhoneHealthKind] = []
    private(set) var reads: [PhoneHealthKind] = []
    var deferredAuthorization: (() -> Void)?
    var deferredRead: (() -> Void)?
    var pendingAuthorization: CheckedContinuation<Void, Never>?
    var pendingRead: CheckedContinuation<PhoneHealthSummary?, Never>?

    func requestReadAccess(for kind: PhoneHealthKind) async throws {
        authorizations.append(kind)
        if let deferredAuthorization {
            await withCheckedContinuation { continuation in
                pendingAuthorization = continuation
                deferredAuthorization()
            }
        }
    }

    func summary(for kind: PhoneHealthKind, day: PhoneHealthDay, asOf: Date) async throws -> PhoneHealthSummary? {
        reads.append(kind)
        if let deferredRead {
            return await withCheckedContinuation { continuation in
                pendingRead = continuation
                deferredRead()
            }
        }
        return kind == .steps ? .steps(0) : nil
    }
}
