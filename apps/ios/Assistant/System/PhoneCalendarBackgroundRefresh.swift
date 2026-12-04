import Foundation

struct PhoneCalendarBackgroundBinding: Codable, Equatable, Sendable {
    let ownerID: String
    let scope: String
    let publisherID: String
    let generation: Int
}

/// The app delegate adapts BGTaskScheduler to this small lifecycle so it can
/// be exercised without waiting for iOS to choose a background launch.
@MainActor
final class PhoneCalendarBackgroundRefresh {
    static let identifier = "com.baldvinsmarason.assistant.phone-calendar-refresh"

    private let hasPendingRequest: () async -> Bool
    private let submit: (Date) -> Void
    private let cancelPendingRequest: () -> Void
    private let now: () -> Date
    private var registrationAttempted = false
    private var registered = false
    private var schedule: (id: UUID, task: Task<Void, Never>)?
    private var active: (id: UUID, task: Task<Void, Never>, complete: (Bool) -> Void)?
    var run: (() async -> Bool)?

    init(
        hasPendingRequest: @escaping () async -> Bool,
        submit: @escaping (Date) -> Void,
        cancelPendingRequest: @escaping () -> Void,
        now: @escaping () -> Date = { Date() }
    ) {
        self.hasPendingRequest = hasPendingRequest
        self.submit = submit
        self.cancelPendingRequest = cancelPendingRequest
        self.now = now
    }

    func register(using registerIdentifier: (String) -> Bool) {
        guard !registrationAttempted else { return }
        registrationAttempted = true
        registered = registerIdentifier(Self.identifier)
    }

    func scheduleIfNeeded(isEligible: @escaping () -> Bool) {
        guard registered, schedule == nil, isEligible() else { return }
        let id = UUID()
        schedule = (id, Task { [weak self] in
            guard let self else { return }
            defer { if self.schedule?.id == id { self.schedule = nil } }
            guard await !self.hasPendingRequest(), !Task.isCancelled, isEligible() else { return }
            self.submitNext()
        })
    }

    func scheduleSuccessor() {
        guard registered else { return }
        schedule?.task.cancel()
        schedule = nil
        submitNext()
    }

    private func submitNext() {
        // The OS chooses the launch time. Replacing a request from its own
        // handler gives even a failed or expired run just one later attempt.
        submit(now().addingTimeInterval(6 * 60 * 60))
    }

    func handle(
        setExpirationHandler: (@escaping @Sendable () -> Void) -> Void,
        complete: @escaping (Bool) -> Void
    ) {
        guard active == nil, let run else {
            complete(false)
            return
        }
        let id = UUID()
        let task = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let success = await run()
            self?.finish(id: id, success: success && !Task.isCancelled, cancel: false)
        }
        // The task inherits the main actor and cannot start until this method
        // returns. Cancel directly from the OS callback, even if the main actor
        // is still preparing the snapshot.
        setExpirationHandler { [weak self] in
            task.cancel()
            Task { @MainActor in self?.finish(id: id, success: false, cancel: true) }
        }
        active = (id, task, complete)
    }

    func cancel() {
        schedule?.task.cancel()
        schedule = nil
        cancelPendingRequest()
        if let id = active?.id { finish(id: id, success: false, cancel: true) }
    }

    private func finish(id: UUID, success: Bool, cancel: Bool) {
        guard let active, active.id == id else { return }
        self.active = nil
        if cancel { active.task.cancel() }
        active.complete(success)
    }
}
