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
            let observation = PhoneHealthObservation(summary: .sleep(summary), availableAt: availableAt)
            let timing = try XCTUnwrap(observation.wakeTiming(on: day))
            XCTAssertEqual(timing.firstAvailableAt, availableAt)
            XCTAssertEqual(timing.estimate, wake)
            XCTAssertEqual(timing.knownByCutoff, expected, clock)
            XCTAssertEqual(observation.wakeKnownByCutoff(on: day), expected, clock)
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
        let observation = PhoneHealthObservation(summary: .sleep(summary), availableAt: day.cutoff)
        XCTAssertNil(observation.wakeTiming(on: day))
        XCTAssertFalse(observation.wakeKnownByCutoff(on: day))
    }

    func testWakeTimingRejectsMismatchedAndOutOfOrderEvidence() {
        let wake = date("2026-11-19T14:42:00Z")
        let read = date("2026-11-19T14:55:00Z")
        let day = PhoneHealthDay(at: read, timeZone: zone)
        let summary = PhoneHealthSummary.sleep(.init(
            window: DateInterval(start: wake.addingTimeInterval(-3600), end: wake), estimatedWake: wake
        ))
        for (estimate, first) in [(wake, wake.addingTimeInterval(-1)), (wake, read.addingTimeInterval(1)),
                                  (wake.addingTimeInterval(-1), read)] {
            let evidence = PhoneHealthObservation.WakeEvidence(day: day, estimate: estimate, firstAvailableAt: first)
            let observation = PhoneHealthObservation(summary: summary, availableAt: read, wakeEvidence: evidence)
            XCTAssertNil(observation.wakeTiming(on: day))
        }
        XCTAssertNil(PhoneHealthObservation(summary: summary, availableAt: day.end).wakeTiming(on: day))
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
        XCTAssertEqual(observation.wakeTiming(on: day)?.firstAvailableAt, late)
        XCTAssertFalse(observation.wakeKnownByCutoff(on: day))
    }

    @MainActor func testUnchangedWakeKeepsFirstAvailabilityAndUpdatesFreshness() async throws {
        let reader = SyntheticPhoneHealthReader()
        let early = date("2026-11-19T14:55:00Z")
        let late = date("2026-11-19T15:01:00Z")
        let wake = date("2026-11-19T14:42:00Z")
        let day = PhoneHealthDay(at: early, timeZone: zone)
        var clock = early
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        reader.sleepResult = syntheticWake(wake)
        await settings.enable(.sleepWake, timeZone: zone)

        clock = late
        reader.sleepResult = syntheticWake(wake, duration: 7 * 3600)
        await settings.refresh(timeZone: zone)
        let refreshed = try wakeObservation(in: settings)
        XCTAssertEqual(refreshed.summary, reader.sleepResult)
        XCTAssertEqual(refreshed.availableAt, late)
        XCTAssertEqual(refreshed.wakeTiming(on: day)?.firstAvailableAt, early)
        XCTAssertTrue(refreshed.wakeKnownByCutoff(on: day))

        // Vancouver shares the same UTC offset and cutoff on this date.
        let otherZone = TimeZone(identifier: "America/Vancouver")!
        let otherDay = PhoneHealthDay(at: late, timeZone: otherZone)
        XCTAssertNil(refreshed.wakeTiming(on: otherDay))
        XCTAssertFalse(refreshed.wakeKnownByCutoff(on: otherDay))
        await settings.refresh(timeZone: otherZone)
        let moved = try wakeObservation(in: settings)
        XCTAssertFalse(moved.wakeKnownByCutoff(on: otherDay))

        await settings.refresh(timeZone: zone)
        let returned = try wakeObservation(in: settings)
        XCTAssertFalse(returned.wakeKnownByCutoff(on: day))
    }

    @MainActor func testWakeEvidenceResetsAfterChangedOrUnavailableResult() async throws {
        let early = date("2026-11-19T14:55:00Z")
        let late = date("2026-11-19T15:01:00Z")
        let wake = date("2026-11-19T14:42:00Z")
        let day = PhoneHealthDay(at: early, timeZone: zone)
        let original = syntheticWake(wake)
        let changed = syntheticWake(wake.addingTimeInterval(-60))
        let noWake = PhoneHealthSummary.sleep(.init(
            window: DateInterval(start: wake.addingTimeInterval(-3600), end: wake), estimatedWake: nil
        ))
        for replacement in [changed, noWake, nil] {
            let reader = SyntheticPhoneHealthReader()
            var clock = early
            let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
            reader.sleepResult = original
            await settings.enable(.sleepWake, timeZone: zone)

            clock = late
            reader.sleepResult = replacement
            await settings.refresh(timeZone: zone)
            if replacement == nil {
                XCTAssertEqual(settings.statuses[.sleepWake], .unavailable)
            } else {
                let result = try wakeObservation(in: settings)
                XCTAssertFalse(result.wakeKnownByCutoff(on: day))
            }

            reader.sleepResult = original
            await settings.refresh(timeZone: zone)
            let restored = try wakeObservation(in: settings)
            XCTAssertEqual(restored.wakeTiming(on: day)?.firstAvailableAt, late)
            XCTAssertFalse(restored.wakeKnownByCutoff(on: day))
        }
    }

    @MainActor func testNewOwnerLocalDayReplacesEarlierWakeEvidence() async throws {
        let reader = SyntheticPhoneHealthReader()
        let early = date("2026-11-19T14:55:00Z")
        let wake = date("2026-11-19T14:42:00Z")
        let day = PhoneHealthDay(at: early, timeZone: zone)
        var clock = early
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        reader.sleepResult = syntheticWake(wake)
        await settings.enable(.sleepWake, timeZone: zone)

        clock = date("2026-11-20T15:01:00Z")
        let tomorrow = PhoneHealthDay(at: clock, timeZone: zone)
        reader.sleepResult = syntheticWake(date("2026-11-20T14:42:00Z"))
        await settings.refresh(timeZone: zone)
        let nextMorning = try wakeObservation(in: settings)
        XCTAssertFalse(nextMorning.wakeKnownByCutoff(on: tomorrow))

        // A clock correction back to the first day cannot revive its evidence.
        clock = date("2026-11-19T15:01:00Z")
        reader.sleepResult = syntheticWake(wake)
        await settings.refresh(timeZone: zone)
        let returned = try wakeObservation(in: settings)
        XCTAssertFalse(returned.wakeKnownByCutoff(on: day))
    }

    @MainActor func testWakeEvidenceDoesNotSurviveWithdrawalOrNewSettingsInstance() async throws {
        let reader = SyntheticPhoneHealthReader()
        let defaults = freshDefaults()
        let early = date("2026-11-19T14:55:00Z")
        let late = date("2026-11-19T15:01:00Z")
        let day = PhoneHealthDay(at: early, timeZone: zone)
        var clock = early
        let settings = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        await settings.enable(.sleepWake, timeZone: zone)

        clock = late
        let reopened = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        XCTAssertTrue(reopened.isEnabled(.sleepWake))
        await reopened.refresh(timeZone: zone)
        let afterRelaunch = try wakeObservation(in: reopened)
        XCTAssertFalse(afterRelaunch.wakeKnownByCutoff(on: day))

        settings.disable(.sleepWake)
        await settings.enable(.sleepWake, timeZone: zone)
        let afterWithdrawal = try wakeObservation(in: settings)
        XCTAssertFalse(afterWithdrawal.wakeKnownByCutoff(on: day))
    }

    @MainActor func testSupersededReadCannotReplaceCurrentWakeEvidence() async throws {
        let reader = SyntheticPhoneHealthReader()
        let early = date("2026-11-19T14:55:00Z")
        let late = date("2026-11-19T15:01:00Z")
        let day = PhoneHealthDay(at: early, timeZone: zone)
        var clock = early
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        await settings.enable(.sleepWake, timeZone: zone)

        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let stale = Task { await settings.refresh(timeZone: zone) }
        var updates = began.makeAsyncIterator()
        _ = await updates.next()
        let staleRead = try XCTUnwrap(reader.pendingRead)
        reader.deferredRead = nil
        clock = late
        await settings.refresh(timeZone: zone)
        staleRead.resume(returning: nil)
        await stale.value

        await settings.refresh(timeZone: zone)
        let current = try wakeObservation(in: settings)
        XCTAssertEqual(current.availableAt, late)
        XCTAssertTrue(current.wakeKnownByCutoff(on: day))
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

    @MainActor func testAppOpenRequiresSeparateConsentAndOnlyRefreshesSleep() async throws {
        let defaults = freshDefaults()
        let reader = SyntheticPhoneHealthReader()
        var clock = date("2026-11-19T14:55:00Z")
        let original = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        original.setRefreshSleepOnOpen(true)
        XCTAssertFalse(original.refreshesSleepOnOpen)
        await original.refreshWakeOnOpen(timeZone: zone)
        XCTAssertTrue(reader.authorizations.isEmpty)
        XCTAssertTrue(reader.reads.isEmpty)
        for kind in PhoneHealthKind.allCases { await original.enable(kind, timeZone: zone) }
        let legacy = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        await legacy.refreshWakeOnOpen(timeZone: zone)
        XCTAssertFalse(legacy.refreshesSleepOnOpen)
        XCTAssertEqual(reader.reads, PhoneHealthKind.allCases)
        original.setRefreshSleepOnOpen(true)

        let reopened = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        XCTAssertTrue(reopened.refreshesSleepOnOpen)
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        let day = PhoneHealthDay(at: clock, timeZone: zone)
        await reopened.refreshWakeOnOpen(timeZone: zone)
        XCTAssertEqual(reader.reads, PhoneHealthKind.allCases + [.sleepWake])
        XCTAssertEqual(reader.authorizations, PhoneHealthKind.allCases)
        XCTAssertEqual(try wakeObservation(in: reopened).wakeTiming(on: day)?.firstAvailableAt, clock)
        clock = date("2026-11-19T15:01:00Z")
        await reopened.refresh(timeZone: zone)
        XCTAssertTrue(try wakeObservation(in: reopened).wakeKnownByCutoff(on: day))

        reopened.disable(.sleepWake)
        XCTAssertFalse(reopened.refreshesSleepOnOpen)
        await reopened.enable(.sleepWake, timeZone: zone)
        let again = PhoneHealthSettings(reader: reader, defaults: defaults) { clock }
        XCTAssertFalse(again.refreshesSleepOnOpen)
        XCTAssertTrue(again.statuses.isEmpty)
        let reads = reader.reads
        await again.refreshWakeOnOpen(timeZone: zone)
        XCTAssertEqual(reader.reads, reads)
    }

    @MainActor func testAppOpenSharesPendingReadAndUsesCompletionForCutoff() async throws {
        let reader = SyntheticPhoneHealthReader()
        var clock = date("2026-11-19T14:55:00Z")
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        await settings.enable(.sleepWake, timeZone: zone)
        settings.setRefreshSleepOnOpen(true)
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let first = Task { await settings.refreshWakeOnOpen(timeZone: zone) }
        var events = began.makeAsyncIterator()
        _ = await events.next()
        reader.deferredRead = nil
        await settings.refreshWakeOnOpen(timeZone: zone)
        XCTAssertEqual(reader.reads, [.sleepWake, .sleepWake])
        clock = date("2026-11-19T15:01:00Z")
        reader.pendingRead?.resume(returning: syntheticWake(date("2026-11-19T14:42:00Z")))
        await first.value
        let day = PhoneHealthDay(at: clock, timeZone: zone)
        let observation = try wakeObservation(in: settings)
        XCTAssertEqual(observation.wakeTiming(on: day)?.firstAvailableAt, clock)
        XCTAssertFalse(observation.wakeKnownByCutoff(on: day))
    }

    @MainActor func testInactiveOrWithdrawnAppOpenIgnoresDelayedSleep() async {
        for action in ["inactive", "cancel task", "disable automatic", "withdraw"] {
            let reader = SyntheticPhoneHealthReader()
            let now = date("2026-11-19T14:55:00Z")
            let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { now }
            await settings.enable(.sleepWake, timeZone: zone)
            settings.setRefreshSleepOnOpen(true)
            let (began, signal) = AsyncStream<Void>.makeStream()
            reader.deferredRead = { signal.yield(()) }
            let pending = Task { await settings.refreshWakeOnOpen(timeZone: zone) }
            var events = began.makeAsyncIterator()
            _ = await events.next()
            switch action {
            case "inactive": await settings.refreshWakeOnOpen(timeZone: nil)
            case "cancel task": pending.cancel()
            case "withdraw": settings.disable(.sleepWake)
            default: settings.setRefreshSleepOnOpen(false)
            }
            reader.pendingRead?.resume(returning: syntheticWake(date("2026-11-19T14:42:00Z")))
            await pending.value
            XCTAssertEqual(settings.statuses[.sleepWake], action == "withdraw" ? .off : .unavailable)
            let remainsEnabled = action == "inactive" || action == "cancel task"
            XCTAssertEqual(settings.refreshesSleepOnOpen, remainsEnabled)
            XCTAssertEqual(settings.isEnabled(.sleepWake), action != "withdraw")
            reader.deferredRead = nil
            await settings.refreshWakeOnOpen(timeZone: zone)
            XCTAssertEqual(reader.reads.count, remainsEnabled ? 3 : 2)
        }
    }

    @MainActor func testAppOpenCanRestartBeforeCancelledReadReturns() async throws {
        let reader = SyntheticPhoneHealthReader()
        let clock = date("2026-11-19T14:55:00Z")
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        await settings.enable(.sleepWake, timeZone: zone)
        settings.setRefreshSleepOnOpen(true)
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let old = Task { await settings.refreshWakeOnOpen(timeZone: zone) }
        var events = began.makeAsyncIterator()
        _ = await events.next()
        old.cancel()
        reader.deferredRead = nil
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        await settings.refreshWakeOnOpen(timeZone: zone)
        reader.pendingRead?.resume(returning: nil)
        await old.value
        XCTAssertEqual(reader.reads, [.sleepWake, .sleepWake, .sleepWake])
        XCTAssertEqual(try wakeObservation(in: settings).summary, reader.sleepResult)
        XCTAssertEqual(reader.authorizations, [.sleepWake])
    }

    @MainActor func testAppOpenZoneChangeDiscardsLateOldZoneResult() async throws {
        let reader = SyntheticPhoneHealthReader()
        let clock = date("2026-11-19T14:55:00Z")
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults()) { clock }
        await settings.enable(.sleepWake, timeZone: zone)
        settings.setRefreshSleepOnOpen(true)
        let (began, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let old = Task { await settings.refreshWakeOnOpen(timeZone: zone) }
        var events = began.makeAsyncIterator()
        _ = await events.next()
        let currentZone = try XCTUnwrap(TimeZone(identifier: "America/Denver"))
        reader.deferredRead = nil
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        await settings.refreshWakeOnOpen(timeZone: currentZone)
        reader.pendingRead?.resume(returning: nil)
        await old.value
        let result = try wakeObservation(in: settings)
        XCTAssertFalse(result.wakeKnownByCutoff(on: PhoneHealthDay(at: clock, timeZone: currentZone)))
        XCTAssertEqual(result.summary, reader.sleepResult)
        XCTAssertEqual(reader.authorizations, [.sleepWake])
    }

    @MainActor func testWakeHistoryZoneChangeReplacesOnlyOldZoneReads() async throws {
        let oldZone = try XCTUnwrap(TimeZone(identifier: "America/Denver"))
        let clock = date("2026-11-19T14:55:00Z")
        let day = PhoneHealthDay(at: clock, timeZone: zone)
        for automatic in [true, false] {
            let reader = SyntheticPhoneHealthReader()
            let url = historyURL()
            let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults(),
                                               delivery: SyntheticSleepDelivery(), historyURL: url) { clock }
            settings.bindOwner(server: "fixture", ownerID: "one")
            await settings.enable(.sleepWake, timeZone: oldZone)
            settings.setRefreshSleepOnOpen(true)
            settings.enableBackgroundSleep(timeZone: oldZone)
            let (began, signal) = AsyncStream<Void>.makeStream()
            reader.deferredRead = { signal.yield(()) }
            let old = Task {
                if automatic { await settings.refreshWakeOnOpen(timeZone: oldZone) }
                else { await settings.refresh(timeZone: oldZone) }
            }
            var events = began.makeAsyncIterator()
            _ = await events.next()
            reader.deferredRead = nil
            reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
            await settings.refreshWakeOnOpen(timeZone: oldZone)
            XCTAssertEqual(reader.reads.count, 2, "An in-flight check in the same zone should be shared")
            await settings.refreshWakeOnOpen(timeZone: zone)
            reader.pendingRead?.resume(returning: nil)
            await old.value

            XCTAssertEqual(reader.reads.count, 3)
            XCTAssertEqual(reader.authorizations, [.sleepWake])
            XCTAssertTrue(try wakeObservation(in: settings).wakeKnownByCutoff(on: day))
            let saved = try JSONDecoder().decode(PhoneWakeHistory.self, from: Data(contentsOf: url))
            XCTAssertEqual(saved.timeZone, zone)
            XCTAssertEqual(saved.coverage(at: day.cutoff), .init(byCutoff: 1))
        }
    }

    @MainActor func testBackgroundRequiresSeparateConsentAndSurvivesRelaunchWithoutSavingReadTimes() async throws {
        let url = historyURL()
        let defaults = freshDefaults()
        let reader = SyntheticPhoneHealthReader()
        let delivery = SyntheticSleepDelivery()
        var clock = date("2026-11-19T14:55:00Z")
        let settings = PhoneHealthSettings(reader: reader, defaults: defaults,
                                           delivery: delivery, historyURL: url) { clock }
        settings.bindOwner(server: "fixture", ownerID: "one")
        settings.enableBackgroundSleep(timeZone: zone)
        await settings.enable(.sleepWake, timeZone: zone)
        settings.setRefreshSleepOnOpen(true)
        settings.resumeBackgroundSleep()
        XCTAssertTrue(delivery.changes.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        settings.enableBackgroundSleep(timeZone: zone)
        settings.setRefreshSleepOnOpen(false)
        let deliver = try XCTUnwrap(delivery.changes.first)
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        clock = date("2026-11-19T15:00:00Z")
        await deliver()
        let data = try Data(contentsOf: url)
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(fields.keys), ["consent", "timeZone", "firstDay", "outcomes"])
        let saved = try JSONDecoder().decode(PhoneWakeHistory.self, from: data)
        XCTAssertEqual(saved.outcomes, [PhoneHealthDay(at: clock, timeZone: zone).start: true])
        let restored = PhoneHealthSettings(reader: reader, defaults: defaults,
                                           delivery: delivery, historyURL: url) { clock }
        restored.resumeBackgroundSleep()
        restored.resumeBackgroundSleep()
        XCTAssertEqual(delivery.changes.count, 2)
        XCTAssertEqual(restored.history, saved)
        clock = date("2026-11-19T15:05:00Z")
        await delivery.changes[1]()
        XCTAssertEqual(restored.history?.coverage(at: clock), .init(byCutoff: 1))
        clock = date("2026-11-20T15:00:01Z")
        reader.sleepResult = syntheticWake(date("2026-11-20T14:42:00Z"))
        await delivery.changes[1]()
        clock = date("2026-11-21T15:00:00Z")
        reader.sleepResult = nil
        await delivery.changes[1]()
        XCTAssertEqual(restored.history?.coverage(at: clock), .init(byCutoff: 1, later: 1, unknown: 1))
        XCTAssertEqual(reader.authorizations, [.sleepWake])
        XCTAssertEqual(reader.reads, Array(repeating: .sleepWake, count: 5))
        clock = date("2026-12-25T15:00:00Z")
        await delivery.changes[1]()
        XCTAssertEqual(restored.history?.coverage(at: clock), .init(unknown: 30))
        XCTAssertTrue(try JSONDecoder().decode(PhoneWakeHistory.self, from: Data(contentsOf: url)).outcomes.isEmpty)
    }

    @MainActor func testSleepChangesDuringForegroundReadCoalesceIntoOneFreshQuery() async throws {
        let reader = SyntheticPhoneHealthReader()
        let delivery = SyntheticSleepDelivery()
        let clock = date("2026-11-19T14:55:00Z")
        let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults(),
                                           delivery: delivery, historyURL: historyURL()) { clock }
        settings.bindOwner(server: "fixture", ownerID: "one")
        await settings.enable(.sleepWake, timeZone: zone)
        settings.enableBackgroundSleep(timeZone: zone)
        let deliver = try XCTUnwrap(delivery.changes.first)
        let (events, signal) = AsyncStream<Void>.makeStream()
        reader.deferredRead = { signal.yield(()) }
        let foreground = Task { await settings.refresh(timeZone: zone) }
        var started = events.makeAsyncIterator()
        _ = await started.next()
        reader.deferredRead = nil
        reader.sleepResult = syntheticWake(date("2026-11-19T14:42:00Z"))
        let first = Task { @MainActor in
            signal.yield(())
            await deliver()
        }
        _ = await started.next()
        await deliver()
        XCTAssertEqual(reader.reads.count, 2)
        reader.pendingRead?.resume(returning: nil)
        await foreground.value
        await first.value
        XCTAssertEqual(reader.reads, [.sleepWake, .sleepWake, .sleepWake])
        XCTAssertEqual(try wakeObservation(in: settings).summary, reader.sleepResult)
        XCTAssertEqual(settings.history?.outcomes, [PhoneHealthDay(at: clock, timeZone: zone).start: true])
    }

    @MainActor func testBackgroundCancellationAndWithdrawalFenceLateReads() async throws {
        for action in ["timeout", "stop", "category", "owner", "signOut", "zone"] {
            let url = historyURL()
            let reader = SyntheticPhoneHealthReader()
            let delivery = SyntheticSleepDelivery()
            let clock = date("2026-11-19T14:55:00Z")
            let settings = PhoneHealthSettings(reader: reader, defaults: freshDefaults(),
                                               delivery: delivery, historyURL: url) { clock }
            settings.bindOwner(server: "fixture", ownerID: "one")
            await settings.enable(.sleepWake, timeZone: zone)
            settings.enableBackgroundSleep(timeZone: zone)
            let deliver = try XCTUnwrap(delivery.changes.first)
            let (began, signal) = AsyncStream<Void>.makeStream()
            reader.deferredRead = { signal.yield(()) }
            let pending = Task { await deliver() }
            var events = began.makeAsyncIterator()
            _ = await events.next()
            switch action {
            case "timeout": pending.cancel()
            case "stop": settings.stopBackgroundSleep()
            case "category": settings.disable(.sleepWake)
            case "owner": settings.bindOwner(server: "fixture", ownerID: "two")
            case "signOut": settings.bindOwner(server: "fixture", ownerID: nil)
            default: await settings.refreshWakeOnOpen(timeZone: TimeZone(identifier: "America/Vancouver"))
            }
            reader.pendingRead?.resume(returning: syntheticWake(date("2026-11-19T14:42:00Z")))
            await pending.value
            if case .summary = settings.statuses[.sleepWake] { XCTFail("Late callback after \(action)") }
            if action == "timeout" || action == "zone" {
                XCTAssertEqual(settings.history?.outcomes, [:])
                XCTAssertEqual(delivery.stops, 0)
                continue
            }
            XCTAssertNil(settings.history)
            XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
            XCTAssertEqual(settings.isEnabled(.sleepWake), action == "stop")
            XCTAssertEqual(delivery.stops, 1)
            reader.deferredRead = nil
            await deliver()
            XCTAssertEqual(reader.reads.count, 2)
        }
    }

    @MainActor func testBackgroundRejectsUntrustedHistoryAndRemovesOrphan() async throws {
        let url = historyURL()
        let defaults = freshDefaults()
        let delivery = SyntheticSleepDelivery()
        let settings = PhoneHealthSettings(reader: SyntheticPhoneHealthReader(), defaults: defaults,
                                           delivery: delivery, historyURL: url)
        let stale = PhoneWakeHistory(at: date("2026-11-19T14:55:00Z"), timeZone: zone)
        try stale.save(to: url)
        settings.resumeBackgroundSleep()
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        settings.bindOwner(server: "fixture", ownerID: "one")
        await settings.enable(.sleepWake, timeZone: zone)
        settings.enableBackgroundSleep(timeZone: zone)
        try stale.save(to: url)
        let reopened = PhoneHealthSettings(reader: SyntheticPhoneHealthReader(), defaults: defaults,
                                           delivery: delivery, historyURL: url)
        reopened.resumeBackgroundSleep()
        XCTAssertNil(reopened.history)
        XCTAssertTrue(reopened.backgroundFailed)
        XCTAssertEqual(delivery.changes.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testBackgroundCoverageSkipsPartialMorningAndCountsAcrossDST() {
        let partial = PhoneWakeHistory(at: date("2026-03-07T15:00:01Z"), timeZone: zone)
        XCTAssertEqual(partial.coverage(at: date("2026-03-08T13:59:59Z")).total, 0)
        XCTAssertEqual(partial.coverage(at: date("2026-03-08T14:00:00Z")).unknown, 1)
        let fall = PhoneWakeHistory(at: date("2026-10-31T13:59:00Z"), timeZone: zone)
        XCTAssertEqual(fall.coverage(at: date("2026-11-01T14:59:59Z")).unknown, 1)
        XCTAssertEqual(fall.coverage(at: date("2026-11-01T15:00:00Z")).unknown, 2)
    }

    private func historyURL() -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder.appending(path: "days.json")
    }

    private func syntheticWake(_ wake: Date, duration: TimeInterval = 8 * 3600) -> PhoneHealthSummary {
        .sleep(.init(window: DateInterval(start: wake.addingTimeInterval(-duration), end: wake), estimatedWake: wake))
    }

    @MainActor private func wakeObservation(in settings: PhoneHealthSettings) throws -> PhoneHealthObservation {
        let result: PhoneHealthObservation? = if case .summary(let observation) = settings.statuses[.sleepWake] {
            observation
        } else {
            nil
        }
        return try XCTUnwrap(result, "Expected a wake observation")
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
    var sleepResult: PhoneHealthSummary?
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
        switch kind {
        case .sleepWake: return sleepResult
        case .steps: return .steps(0)
        case .workouts: return nil
        }
    }
}

@MainActor private final class SyntheticSleepDelivery: PhoneSleepDelivery {
    private(set) var changes: [@MainActor () async -> Void] = []
    private(set) var stops = 0

    func start(onChange: @escaping @MainActor () async -> Void, onFailure: @escaping @MainActor () -> Void) {
        changes.append(onChange)
    }

    func stop() { stops += 1 }
}
