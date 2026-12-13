import EventKit
import EventKitUI
import SwiftUI

/// A saved permission deserves its own review, rather than a paragraph-sized button.
struct AssistantAlwaysApproveButton: View {
    let scope: String
    var fillsWidth = false
    let action: () async -> Void

    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.scenePhase) private var scenePhase
    @State private var reviewing = false
    @State private var working = false

    var body: some View {
        Button {
            reviewing = true
        } label: {
            HStack(spacing: 8) {
                ZStack {
                    Image(systemName: "checkmark.shield").opacity(working ? 0 : 1)
                    if working { ProgressView().controlSize(.small) }
                }
                .frame(width: 16)
                Text("Always approve")
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true, fillsWidth: fillsWidth))
        .disabled(working)
        .accessibilityLabel(working ? "Saving approval rule" : "Always approve")
        .accessibilityHint("Reviews the permission before approving this request and saving it for future matching actions.")
        .confirmationDialog("Always approve matching actions?", isPresented: $reviewing, titleVisibility: .visible) {
            Button("Approve and save") {
                guard !working, isEnabled else { return }
                working = true
                Task {
                    await action()
                    working = false
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("\(scope)\n\nThis approves the current request and saves this permission for future matching actions. You can pause or remove it in More → Standing approvals.")
        }
        .onChange(of: isEnabled) { _, enabled in
            if !enabled { reviewing = false }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { reviewing = false }
        }
    }
}

/// A calendar entry a card proposes: the owner sees it in the system sheet,
/// can change anything, and nothing is written unless they tap Add. The
/// sheet runs outside the app, so no calendar permission is asked for.
struct CalendarDraft: Identifiable {
    let id: String
    let title: String
    let start: Date
    let end: Date
    let location: String
    let timeZone: TimeZone

    /// From a card's `add_to_calendar` facts: zoned instants, which the server
    /// has already insisted on. An entry with no end runs an hour.
    init?(identity: String = UUID().uuidString, title: String, start: String, end: String?, location: String?) {
        guard let begin = GeneratedCardValue.instant(start) else { return nil }
        id = identity
        let finish = end.flatMap(GeneratedCardValue.instant)?.date
        self.title = title
        self.start = begin.date
        self.end = max(finish ?? begin.date.addingTimeInterval(3600), begin.date)
        self.location = location ?? ""
        timeZone = begin.zone
    }
}

struct AddToCalendarButton: View {
    let label: String
    let draft: CalendarDraft
    @State private var presented: CalendarDraft?

    var body: some View {
        Button {
            presented = draft
        } label: {
            Label(label, systemImage: "calendar.badge.plus")
        }
        .buttonStyle(CardActionButtonStyle())
        .accessibilityHint("Opens a new calendar event with these details for you to review.")
        .sheet(item: $presented) { draft in
            CalendarEventEditor(draft: draft) { presented = nil }
                .ignoresSafeArea()
        }
    }
}

/// `EKEventEditViewController`, prefilled. On iOS 17 and later it runs out of
/// process, so the app needs no calendar access to offer it.
private struct CalendarEventEditor: UIViewControllerRepresentable {
    let draft: CalendarDraft
    let done: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    func makeUIViewController(context: Context) -> EKEventEditViewController {
        let store = EKEventStore()
        let event = EKEvent(eventStore: store)
        event.title = draft.title
        event.startDate = draft.start
        event.endDate = draft.end
        event.timeZone = draft.timeZone
        event.location = draft.location.isEmpty ? nil : draft.location
        let controller = EKEventEditViewController()
        controller.eventStore = store
        controller.event = event
        controller.editViewDelegate = context.coordinator
        return controller
    }

    func updateUIViewController(_: EKEventEditViewController, context _: Context) {}

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        let done: () -> Void
        init(done: @escaping () -> Void) { self.done = done }

        func eventEditViewController(
            _ controller: EKEventEditViewController,
            didCompleteWith _: EKEventEditViewAction
        ) {
            done()
        }
    }
}

extension GeneratedCardValue {
    /// Apple Maps directions to a place as the card names it.
    static func directionsURL(_ place: String) -> URL? {
        var components = URLComponents(string: "https://maps.apple.com/")
        components?.queryItems = [.init(name: "daddr", value: place)]
        return components?.url
    }

    /// A card as plain text for the share sheet: its title, then each fact on
    /// its own line with times on their own clocks. Sensitive facts stay out —
    /// sharing is not a way around their reveal control.
    static func shareText(
        _ card: MessageResponseCard.GeneratedCard, ownerTimeZoneID: String?, locale: Locale = .autoupdatingCurrent
    ) -> String {
        let facts = card.facts
            .filter { !$0.sensitive }
            .map { fact in
                let value = factLabel(fact.value, ownerTimeZoneID: ownerTimeZoneID, locale: locale)
                return "\(CardText.presentationLabel(fact.label)): \(value)"
            }
        let headings = [card.title, card.subtitle].filter { !$0.isEmpty }.map {
            factLabel($0, ownerTimeZoneID: ownerTimeZoneID, locale: locale)
        }
        return (headings + facts).joined(separator: "\n")
    }
}

enum SavedSnoozeReceiptPresentation {
    static func label(
        _ status: String, until: String?, ownerTimeZoneID: String?, locale: Locale = .autoupdatingCurrent
    ) -> String {
        guard let until,
              let clock = GeneratedCardValue.displayInstant(until, ownerTimeZoneID: ownerTimeZoneID, locale: locale)
        else { return status }
        return "\(status) until \(clock)"
    }
}

struct PulseMailCardContext {
    let cardId: String
    let messageId: String
    let read: (PulseMailCardChoice?, PulseMailFeedbackChoice?) async -> PulseMailCardReadback?
}

struct PulseMailCardActions: View {
    let context: PulseMailCardContext
    let ownerTimeZone: TimeZone?
    @Environment(\.scenePhase) private var scenePhase
    @State private var state: PulseMailCardReadback.State?
    @State private var unavailable = false
    @State private var working = false
    @State private var notice: String?
    @State private var readGeneration = 0
    @State private var supportsFeedback = false
    @State private var feedback: PulseMailFeedbackReceipt?
    @State private var editingFeedback = false
    @State private var reason: PulseMailFeedbackReason?
    @State private var submission: PulseMailFeedbackChoice?

    private var wake: Date? {
        guard state?.status == .snoozed, let value = state?.snoozedUntil else { return nil }
        return ISO8601DateFormatter.assistant.date(from: value)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            switch state?.status {
            case .open:
                AssistantFlowLayout(spacing: 8) {
                    button("Snooze for 1 day", decision: .snooze)
                    button("Done", decision: .resolve)
                }
            case .done:
                Text("Marked done")
                button("Reopen", decision: .reopen)
            case .snoozed:
                Text(SavedSnoozeReceiptPresentation.label(
                    "Snoozed", until: state?.snoozedUntil, ownerTimeZoneID: ownerTimeZone?.identifier
                ))
            case nil:
                if unavailable { Text("This email no longer has an available action.") }
            }
            feedbackControls
            if working { ProgressView("Saving…").controlSize(.small) }
            if let notice { Text(notice) }
        }
        .font(.footnote)
        .task(id: scenePhase) {
            if scenePhase == .active { await refresh() }
        }
        .task(id: wake) {
            guard let wake else { return }
            do {
                try await Task.sleep(for: .seconds(max(0, wake.timeIntervalSinceNow) + 0.1))
                await refresh()
            } catch is CancellationError {
                // The card left the screen or its wake time changed.
            } catch {
                return
            }
        }
    }

    @ViewBuilder
    private var feedbackControls: some View {
        if let feedback {
            Text("Feedback saved · \(feedback.reason.label)")
        } else if supportsFeedback {
            if editingFeedback {
                Text("Why wasn’t this useful?")
                ForEach(PulseMailFeedbackReason.allCases) { option in
                    Button {
                        reason = option
                    } label: {
                        Label(option.label, systemImage: reason == option ? "checkmark.circle.fill" : "circle")
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .neutral))
                    .accessibilityAddTraits(reason == option ? .isSelected : [])
                    .disabled(working)
                }
                AssistantFlowLayout(spacing: 8) {
                    Button("Save feedback") { saveFeedback() }
                        .buttonStyle(AssistantActionButtonStyle(kind: .neutral))
                        .disabled(working || reason == nil)
                    Button("Cancel") {
                        editingFeedback = false
                        reason = nil
                        notice = nil
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .neutral))
                    .disabled(working)
                }
            } else {
                Button("Not useful") { editingFeedback = true }
                    .buttonStyle(AssistantActionButtonStyle(kind: .neutral))
                    .disabled(working)
            }
        }
    }

    private func saveFeedback() {
        guard !working, feedback == nil, let reason else { return }
        let choice = submission.flatMap { $0.reason == reason ? $0 : nil }
            ?? PulseMailFeedbackChoice(reason: reason, operationId: UUID().uuidString.lowercased())
        submission = choice
        working = true
        readGeneration += 1
        notice = nil
        Task {
            if let receipt = await context.read(nil, choice)?.feedback {
                feedback = receipt
                editingFeedback = false
                if receipt.reason != choice.reason || receipt.operationId != choice.operationId {
                    notice = "Feedback was already saved for this card."
                }
            } else {
                notice = "Could not confirm feedback. You can try saving again."
            }
            working = false
        }
    }

    private func button(_ label: String, decision: PulseMailCardDecision) -> some View {
        Button {
            guard !working, let state else { return }
            working = true
            readGeneration += 1
            notice = nil
            let choice = PulseMailCardChoice(decision: decision, expectedVersion: state.version)
            Task {
                let result = await context.read(choice, nil)
                apply(result)
                if result?.state?.confirms(choice) != true {
                    notice = result == nil
                        ? "This change could not be confirmed. Reopen the chat to check the card."
                        : "This change could not be confirmed. The latest state is shown."
                }
                working = false
            }
        } label: {
            Text(label)
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral))
        .disabled(working)
    }

    private func refresh() async {
        guard !working else { return }
        readGeneration += 1
        let generation = readGeneration
        let result = await context.read(nil, nil)
        guard generation == readGeneration, !Task.isCancelled else { return }
        apply(result)
        notice = result == nil ? "Could not check this card. Reopen the chat to try again." : nil
    }

    private func apply(_ result: PulseMailCardReadback?) {
        if result?.supportsFeedback == true {
            supportsFeedback = true
            feedback = result?.feedback
        }
        state = result?.state
        unavailable = result != nil && result?.state == nil
    }
}

struct DeliveryNoticeContext {
    let messageId: String
    let load: (String, DeliveryNoticeChoice?) async throws -> DeliveryNoticeState?
}

enum DeliveryNoticeCardKind {
    case shipment
    case invoice(ownerTimeZoneID: String?)

    var isInvoice: Bool {
        if case .invoice = self { return true }
        return false
    }

    var snoozeTitle: String {
        isInvoice ? "Snooze for 1 day" : "Snooze 30 min"
    }

    func receiptLabel(_ state: DeliveryNoticeState, locale: Locale = .autoupdatingCurrent) -> String {
        if state.status == .done { return "Done" }
        let ownerTimeZoneID: String?
        switch self {
        case .shipment: ownerTimeZoneID = state.timeZone
        case .invoice(let zone): ownerTimeZoneID = zone
        }
        return SavedSnoozeReceiptPresentation.label(
            "Snoozed", until: state.snoozedUntil, ownerTimeZoneID: ownerTimeZoneID, locale: locale
        )
    }
}

struct DeliveryNoticeCard<Content: View>: View {
    let title: String
    var kind: DeliveryNoticeCardKind = .shipment
    let load: (DeliveryNoticeChoice?) async throws -> DeliveryNoticeState?
    @ViewBuilder let content: () -> Content

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var state: DeliveryNoticeState?
    @State private var pending = false
    @State private var revision = 0
    @State private var failed = false
    @State private var unconfirmed: DeliveryNoticeChoice?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let state, state.status == .done || state.status == .snoozed {
                Text(title).font(.subheadline.weight(.semibold))
                Text(kind.receiptLabel(state)).font(.subheadline)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            } else {
                content()
            }
            if let state, state.status == .active {
                if let choice = unconfirmed {
                    actionButton(choice.decision == .done ? "Retry Done" : "Retry Snooze", choice)
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 10) { actions(state) }
                        VStack(alignment: .leading, spacing: 4) { actions(state) }
                    }
                }
            }
            if failed {
                Text(kind.isInvoice && state?.status == .snoozed
                    ? "Couldn’t refresh this notice. Retrying…"
                    : "Couldn’t confirm the notice. Return to this chat to refresh.")
                    .font(.caption)
                    .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
            }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await refresh() }
        }
        .task(id: state?.snoozedUntil) {
            if kind.isInvoice {
                await waitForBillExpiry()
                return
            }
            guard let state, state.status == .snoozed, let deadline = state.deadline else { return }
            do {
                try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow) + 0.25))
                await refresh()
            } catch { return }
        }
    }

    @ViewBuilder private func actions(_ state: DeliveryNoticeState) -> some View {
        if state.canSnooze {
            actionButton(kind.snoozeTitle,
                         DeliveryNoticeChoice(decision: .snooze, expectedVersion: state.version))
        }
        if !kind.isInvoice {
            actionButton("Done", DeliveryNoticeChoice(decision: .done, expectedVersion: state.version))
        }
    }

    private func actionButton(_ label: String, _ choice: DeliveryNoticeChoice) -> some View {
        Button(label) {
            guard !pending else { return }
            pending = true
            revision += 1
            Task { await decide(choice) }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
        .frame(minHeight: 44)
        .disabled(pending)
    }

    private func waitForBillExpiry() async {
        while !Task.isCancelled, let state, state.status == .snoozed, let remaining = state.remainingMs {
            do {
                try await Task.sleep(for: .milliseconds(failed ? 5000 : max(250, remaining)))
            } catch {
                return
            }
            await refresh()
        }
    }

    private func refresh() async {
        guard !pending else { return }
        revision += 1
        let startedAt = revision
        do {
            let latest = try await load(nil)
            guard !Task.isCancelled, startedAt == revision else { return }
            state = latest
            if latest?.version != unconfirmed?.expectedVersion { unconfirmed = nil }
            failed = false
        } catch is CancellationError {
        } catch {
            if startedAt == revision { failed = true }
        }
    }

    private func decide(_ choice: DeliveryNoticeChoice) async {
        defer { pending = false }
        failed = false
        do {
            let latest: DeliveryNoticeState?
            do {
                latest = try await load(choice)
            } catch {
                latest = try await load(nil)
                if latest?.version == choice.expectedVersion { throw error }
            }
            state = latest
            unconfirmed = nil
            if kind.isInvoice && latest?.operationId != choice.operationId {
                failed = true
                if latest?.version == choice.expectedVersion { unconfirmed = choice }
            }
        } catch is CancellationError {
        } catch {
            unconfirmed = choice
            failed = true
        }
    }
}

struct SavedReminderOccurrenceAction: View {
    typealias Decision = SavedReminderOccurrenceReadback.Decision

    let ownerTimeZone: TimeZone?
    let load: (Decision?) async throws -> SavedReminderOccurrenceReadback?
    @Environment(\.scenePhase) private var scenePhase
    @State private var result: SavedReminderOccurrenceReadback?
    @State private var pending = false
    @State private var refreshVersion = 0
    @State private var status: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let result {
                switch result.state.status {
                case .open:
                    actions(canSnooze: true)
                case .doneOnly:
                    actions(canSnooze: false)
                case .snoozed:
                    Label(SavedSnoozeReceiptPresentation.label(
                        "Snoozed", until: result.state.wakeAt, ownerTimeZoneID: ownerTimeZone?.identifier
                    ), systemImage: "clock").font(.caption)
                    actions(canSnooze: false)
                case .done:
                    Label("Done", systemImage: "checkmark").font(.caption)
                case .followUpSent:
                    Text("Follow-up saved in Chat.").font(.caption)
                case .unavailable:
                    Text("This reminder is no longer available for actions.").font(.caption)
                }
            }
            if let status { Text(status).font(.caption) }
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await refresh() }
        }
    }

    @ViewBuilder private func actions(canSnooze: Bool) -> some View {
        if result?.writesPaused == true {
            Text("Reminder actions are paused.").font(.caption)
        } else {
            AssistantFlowLayout(spacing: 8) {
                if canSnooze { button("Snooze for 1 hour", decision: .snooze) }
                button("Mark done", decision: .done)
            }
            .disabled(pending)
        }
    }

    private func button(_ title: String, decision: Decision) -> some View {
        Button(title) {
            guard !pending else { return }
            pending = true
            refreshVersion += 1
            status = nil
            Task {
                defer { pending = false }
                do {
                    let saved = try await load(decision)
                    result = saved
                    if saved?.confirmed != true || saved?.state.confirms(decision) != true {
                        status = "This reminder action couldn’t be confirmed."
                    }
                } catch is CancellationError {
                    return
                } catch {
                    status = "Couldn’t confirm the change. Reopen the reminder to check."
                }
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
        .frame(minHeight: 44)
    }

    private func refresh() async {
        guard !pending else { return }
        refreshVersion += 1
        let version = refreshVersion
        do {
            let saved = try await load(nil)
            guard !Task.isCancelled, version == refreshVersion else { return }
            result = saved
            status = nil
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, version == refreshVersion else { return }
            result = nil
            status = "Couldn’t check this reminder."
        }
    }
}

struct SavedCommitmentCardAction: View {
    let ownerTimeZone: TimeZone?
    let load: (CommitmentReminderDecision.Action?) async throws -> SavedCommitmentCardState?
    @Environment(AppModel.self) private var model: AppModel?
    @State private var state: SavedCommitmentCardState?
    @State private var pending = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if state?.status == .done {
                Label("Done", systemImage: "checkmark").font(.caption)
            } else if state?.status == .snoozed {
                Label(SavedSnoozeReceiptPresentation.label(
                    "Reminder snoozed", until: state?.receipt?.snoozedUntil, ownerTimeZoneID: ownerTimeZone?.identifier
                ), systemImage: "clock").font(.caption)
                if state?.canDone == true {
                    decisionButton(pending ? "Saving…" : "Mark done", action: .resolve)
                }
            } else if state?.status == .review {
                Text("Review the current commitment. This saved card may be out of date.").font(.caption)
                if let model {
                    Button("Review in Memory") { model.presentedRoute = .memory }
                        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                }
            } else if state?.status == .active {
                AssistantFlowLayout(spacing: 8) {
                    if state?.canSnooze == true {
                        decisionButton("Snooze 1 hour", action: .snooze)
                    }
                    decisionButton(pending ? "Saving…" : "Mark done", action: .resolve)
                }
            }
            if failed {
                Text("Couldn’t confirm the change. Reopen the saved card to check.").font(.caption)
            }
        }
        .task { state = try? await load(nil) }
        .task(id: state?.receipt?.snoozedUntil) {
            guard state?.status == .snoozed,
                  let raw = state?.receipt?.snoozedUntil,
                  let wake = ISO8601DateFormatter.assistant.date(from: raw) else { return }
            do {
                try await Task.sleep(for: .seconds(max(0, wake.timeIntervalSinceNow) + 0.25))
                guard !pending else { return }
                let updated = try await load(nil)
                guard !pending, !Task.isCancelled else { return }
                state = updated
            } catch { }
        }
    }

    private func decisionButton(_ title: String, action: CommitmentReminderDecision.Action) -> some View {
        Button(title) {
            pending = true
            failed = false
            Task {
                defer { pending = false }
                do {
                    let saved: SavedCommitmentCardState?
                    do { saved = try await load(action) }
                    catch is CancellationError { return }
                    catch { saved = try await load(nil) }
                    state = saved
                    failed = action == .snooze
                        ? saved?.status != .snoozed && saved?.operationReceipt?.status != "snoozed"
                        : saved?.status != .done
                } catch is CancellationError {
                    return
                } catch {
                    failed = true
                }
            }
        }
        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
        .disabled(pending)
    }
}

struct SavedPulseRatingAction: View {
    var question = "Was this card useful?"
    let load: (PulseCardRatingChoice?) async throws -> PulseCardRatingReadback?
    @State private var rating: PulseCardRatingReadback?
    @State private var pending = false
    @State private var editing = false
    @State private var reason: PulseMailFeedbackReason?
    @State private var retry: PulseCardRatingChoice?
    @State private var status: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let rating {
                Text(question).font(.subheadline)
                Button("Useful") { save(.useful) }
                    .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                    .accessibilityAddTraits(rating.receipt.verdict == .useful ? .isSelected : [])
                Button("Not useful") {
                    if rating.feedback == nil { editing = true }
                    else { save(.notUseful) }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                .accessibilityAddTraits(rating.receipt.verdict == .notUseful ? .isSelected : [])
                if editing {
                    Menu(reason?.label ?? "Choose a reason") {
                        ForEach(PulseMailFeedbackReason.allCases) { option in
                            Button(option.label) { reason = option }
                        }
                    }
                    .frame(minHeight: 44)
                    Button("Save feedback") { if let reason { save(.notUseful, reason: reason) } }
                        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                        .disabled(reason == nil)
                    Button("Cancel") { editing = false; reason = nil }
                        .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                }
                if let feedback = rating.feedback {
                    Text("Reason saved · \(feedback.reason.label)").font(.caption)
                }
            }
            if let status { Text(status).font(.caption) }
        }
        .disabled(pending)
        .task { rating = try? await load(nil) }
    }

    private func save(_ verdict: PulseCardVerdict, reason: PulseMailFeedbackReason? = nil) {
        guard let revision = rating?.receipt.revision, !pending else { return }
        let choice: PulseCardRatingChoice
        if let retry, retry.verdict == verdict, retry.reason == reason, retry.expectedRevision == revision {
            choice = retry
        } else {
            choice = .init(verdict: verdict, expectedRevision: revision,
                           operationId: UUID().uuidString.lowercased(), reason: reason)
        }
        retry = choice
        pending = true
        status = nil
        Task {
            defer { pending = false }
            do {
                let result = try await load(choice)
                apply(result, confirmed: result?.conflict == false)
            } catch is CancellationError {
                return
            } catch {
                guard let result = try? await load(nil) else {
                    status = "Could not confirm feedback. Try the same choice again."
                    return
                }
                let confirmed = reason != nil
                    ? result.feedback?.operationId == choice.operationId && result.feedback?.reason == reason
                    : result.receipt.verdict == verdict
                if confirmed { apply(result, confirmed: true) }
                else { status = "Could not confirm feedback. Try the same choice again." }
            }
        }
    }

    private func apply(_ result: PulseCardRatingReadback?, confirmed: Bool) {
        rating = result
        status = if result == nil { "This card is no longer available for rating." }
            else if confirmed { "Rating saved" }
            else { "The rating changed. Review the saved choice." }
        retry = nil
        editing = false
        reason = nil
    }
}

struct SavedSecurityCardAction: View {
    let load: (Bool) async throws -> SavedSecurityCardState?
    @State private var status: SavedSecurityCardState.Status?
    @State private var saving = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            switch status {
            case .available:
                Button(saving ? "Saving…" : "Mark expected") {
                    guard !saving else { return }
                    saving = true
                    failed = false
                    Task {
                        defer { saving = false }
                        do {
                            let saved: SavedSecurityCardState?
                            do { saved = try await load(true) }
                            catch is CancellationError { return }
                            catch { saved = try await load(false) }
                            status = saved?.status
                            failed = status == nil || status == .available
                        } catch is CancellationError {
                            return
                        } catch {
                            failed = true
                        }
                    }
                }
                .buttonStyle(AssistantActionButtonStyle(kind: .neutral, compact: true))
                .disabled(saving)
            case .expected:
                Label("Marked expected", systemImage: "checkmark").font(.caption)
            case .reviewed:
                Text("Already reviewed").font(.caption)
            case nil:
                EmptyView()
            }
            if failed {
                Text("This decision could not be confirmed. Reopen the notice to check.")
                    .font(.caption)
            }
        }
        .task { status = (try? await load(false))?.status }
    }
}
