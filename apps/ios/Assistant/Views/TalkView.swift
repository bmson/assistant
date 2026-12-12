import SwiftUI

/// Voice can capture a request, but only an explicit on-screen decision can
/// release a pending approval or budget gate. Suggestions do not stop a chat.
struct TalkCostReviewChoice: Identifiable, Equatable {
    let id: String
    let request: String
}

enum TalkReviewTarget: Equatable {
    case message(String)
    case approvals
}

enum TalkInteractionPolicy {
    static func hasPendingToolApproval(_ message: ChatMessage) -> Bool {
        (message.approvalSummary?.pendingCount ?? 0) > 0 || message.decisionParts.contains { part in
            part.type == "approval" && (part.status == nil || part.status == "pending" || part.status == "snoozed")
        }
    }

    static func reviewTarget(messages: [ChatMessage], pendingApprovals: Int) -> TalkReviewTarget? {
        if let message = messages.last(where: hasPendingToolApproval) { return .message(message.id) }
        return pendingApprovals > 0 ? .approvals : nil
    }

    static func requiresManualDecision(messages: [ChatMessage], pendingApprovals: Int) -> Bool {
        pendingApprovals > 0 || messages.contains(where: hasPendingToolApproval)
    }

    static func decisionRoute(messages: [ChatMessage]) -> AssistantRoute { .approvals }

    static func costReviews(messages: [ChatMessage]) -> [TalkCostReviewChoice] {
        var seen = Set<String>()
        return messages.flatMap(\.parts).compactMap { part in
            guard part.type == "estimated-cost-approval", let id = part.operationId,
                  !id.isEmpty, seen.insert(id).inserted else { return nil }
            let title = part.requestText?.trimmingCharacters(in: .whitespacesAndNewlines)
            return .init(id: id, request: title?.isEmpty == false ? title! : "Request \(id.suffix(8))")
        }
    }

    static func canAttemptHeldUtterance(waiting: Bool, ready: Bool, attemptInProgress: Bool,
                                        manualDecision: Bool, sameScope: Bool) -> Bool {
        waiting && ready && !attemptInProgress && !manualDecision && sameScope
    }
}

/// Hands-free. The conversation without the keyboard, the transcript, or the
/// phone in your hand.
///
/// The loop is the whole feature: listen, notice the owner has stopped, send,
/// read the reply aloud, listen again. Nothing here is new capability — it is
/// the same turn the composer sends, with the machinery of a chat app taken
/// away and the two ends of it, ears and voice, left facing each other.
///
/// The one thing talk mode deliberately cannot do is decide. An approval is
/// announced and the loop stops there: "yes" heard across a room is not
/// consent, and a misrecognition on an outward action is not recoverable the
/// way a mistyped message is.
struct TalkView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    let onReview: (TalkReviewTarget) -> Void

    init(onReview: @escaping (TalkReviewTarget) -> Void = { _ in }) {
        self.onReview = onReview
    }

#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
    init(fixtureTranscript: String?, onReview: @escaping (TalkReviewTarget) -> Void = { _ in }) {
        self.onReview = onReview
        self.fixtureTranscript = fixtureTranscript
    }
#endif

    @StateObject private var listener = SpeechListener()
    @ObservedObject private var player = SpeechPlayer.shared

    @State private var phase: TalkPhase = .idle
    @State private var settleTask: Task<Void, Never>?
    @State private var lastSent = ""
    @State private var pendingUtterance: HeldTalkUtterance?
    @State private var pendingAttemptInProgress = false
    @State private var pendingAttemptFailed = false
    @State private var choosingCostRequest = false
    @State private var emailConfirmation: EmailConfirmationRequest?
#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
    var fixtureTranscript: String? = nil
#endif

    @State private var checkingDecisions = true
    @State private var decisionCheckFailed = false
    @State private var decisionCheckGeneration = UUID()

    /// How long a pause means "your turn". Long enough to think mid-sentence,
    /// short enough that the assistant does not feel deaf.
    private static let settleSeconds: Double = 1.6

    enum TalkPhase: Equatable {
        case idle
        case listening
        case waitingToSend
        case thinking
        case speaking
        case needsDecision
    }

    private var requiresManualDecision: Bool {
        TalkInteractionPolicy.requiresManualDecision(messages: model.messages, pendingApprovals: model.pendingApprovalCount)
    }
    private var costReviews: [TalkCostReviewChoice] { TalkInteractionPolicy.costReviews(messages: model.messages) }

    var body: some View {
        ZStack {
            AssistantTheme.canvas(for: colorScheme).ignoresSafeArea()

            VStack(spacing: 0) {
                HStack {
                    AssistantNavigationButton("Back", systemImage: "chevron.left") {
                        Task { await leave() }
                    }
                    Spacer()
                    Text("Talk").assistantTextStyle(.navigation)
                    Spacer()
                    Color.clear.frame(width: 44, height: 44).accessibilityHidden(true)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                Spacer(minLength: 24)
                VStack(spacing: 24) {
                    Text(statusLine)
                        .assistantTextStyle(.title)
                        .accessibilityAddTraits(.isHeader)
                    TalkStatusGraphic(phase: phase)
                        .frame(width: 96, height: 96)
                        .accessibilityHidden(true)
                    if phase == .needsDecision || phase == .waitingToSend {
                        Text(spokenLine)
                            .assistantTextStyle(.supporting)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(AssistantTheme.inkMuted(for: colorScheme))
                            .padding(.horizontal, 24)
                    }
                }
                .frame(maxWidth: .infinity)
                .accessibilityElement(children: .combine)
                .accessibilityValue(phase == .listening && !listener.transcript.isEmpty ? listener.transcript : "")
                Spacer(minLength: 24)

                VStack(spacing: 8) {
                    if phase == .waitingToSend && pendingAttemptFailed {
                        Button("Try sending again", systemImage: "arrow.clockwise") { attemptPendingUtterance() }
                            .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 56))
                    }
                    if phase == .waitingToSend, let held = pendingUtterance, !pendingAttemptInProgress,
                       !model.isPreparingCalendarContext, model.composerDraftScope == held.scope {
                        Button("Discard unsent voice message") {
                            model.discardHeldTalkUtterance(held)
                            pendingUtterance = nil
                            pendingAttemptFailed = false
                            listener.reset()
                            Task { await enter() }
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 56))
                    }
                    if !costReviews.isEmpty {
                        Button("Review spending requests", systemImage: "dollarsign.circle") { choosingCostRequest = true }
                            .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true, minimumHeight: 56))
                            .accessibilityIdentifier("assistant.talk.review-spending")
                    }
                    if checkingDecisions {
                        ProgressView("Checking decisions…")
                            .frame(maxWidth: .infinity, minHeight: 56)
                    } else if decisionCheckFailed {
                        Text("Couldn’t check decisions. Try again before starting Talk.")
                            .assistantTextStyle(.supporting)
                            .multilineTextAlignment(.center)
                        Button("Check again") { Task { await checkAndEnter() } }
                            .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true, minimumHeight: 56))
                    } else if phase == .needsDecision && requiresManualDecision {
                        Button("Review decision", systemImage: "hand.raised") {
                            guard let target = TalkInteractionPolicy.reviewTarget(messages: model.messages,
                                pendingApprovals: model.pendingApprovalCount) else { return }
                            onReview(target)
                            Task { await leave() }
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true, minimumHeight: 56))
                        .accessibilityIdentifier("assistant.talk.review-decision")
                    } else {
                        Button(phase == .idle || phase == .needsDecision ? "Start listening" : "Pause") {
                            Task {
                                if phase == .idle || phase == .needsDecision { await enter() }
                                else { await pause() }
                            }
                        }
                        .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true, minimumHeight: 56))
                    }
                    Button("Close") { Task { await leave() } }
                        .assistantTextStyle(.button)
                        .foregroundStyle(AssistantTheme.stageStrong)
                        .frame(maxWidth: .infinity, minHeight: 56)
                        .background(Color(red: 205 / 255, green: 52 / 255, blue: 51 / 255), in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityHint("Leaves talk mode and returns to the conversation.")
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
            .foregroundStyle(AssistantTheme.ink(for: colorScheme))
        }
        .task { await checkAndEnter() }
        .confirmationDialog("Review spending request", isPresented: $choosingCostRequest, titleVisibility: .visible) {
            ForEach(costReviews) { choice in
                Button("\(choice.request) · \(choice.id.suffix(8))") {
                    Task {
                        await leave()
                        model.navigationPath.append(.estimatedCostApproval(operationID: choice.id))
                    }
                }
            }
        }
        .onChange(of: model.emailRecipientReview?.id) { _, _ in
            presentEmailRecipientReview()
        }
        .sheet(item: $emailConfirmation, onDismiss: {
            guard phase == .waitingToSend, pendingUtterance == nil else { return }
            phase = .listening
#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
            if fixtureTranscript != nil { return }
#endif
            Task { await listen() }
        }) { request in
            EmailBodyConfirmationSheet(request: request) { confirmed in
                guard model.composerDraftScope == request.scope else { return }
                queueUtterance(confirmed.instruction, in: request.scope, confirmedEmail: confirmed)
            }
        }
        .onDisappear {
            decisionCheckGeneration = UUID()
            phase = .idle
            settleTask?.cancel()
            // The session is torn down by `leave()`; this covers a swipe-away
            // that never reached the button.
            Task { await listener.stop() }
            model.speechAlwaysOn = false
            model.stopSpeaking()
        }
        .onChange(of: scenePhase) { _, phase in
            // Permission dialogs also make a scene inactive. Stop only when
            // this conversation actually leaves the foreground, and return to
            // chat so the microphone never silently reopens on the next visit.
            guard phase == .background else { return }
            Task { await leave() }
        }
        .onChange(of: requiresManualDecision) { _, needsDecision in
            guard needsDecision, !checkingDecisions, !decisionCheckFailed else { return }
            Task { await waitForDecision() }
        }
        .onChange(of: listener.transcript) { _, heard in
            heardSomething(heard)
        }
        .onChange(of: listener.state) { _, state in
            guard case let .unavailable(reason) = state else { return }
            model.errorMessage = reason
            Task { await leave() }
        }
        .onChange(of: model.isSending) { wasSending, isSending in
            if isSending, acknowledgePendingUtterance() { return }
            // The turn is answered. Whatever it had to say is already queued
            // with the player; talk mode's job is to wait for it to finish.
            guard wasSending, !isSending, phase == .thinking else { return }
            if requiresManualDecision {
                Task { await waitForDecision() }
                return
            }
            phase = .speaking
            if player.speakingMessageID == nil {
                Task { await listen() }
                return
            }
            // Anything said while the model was thinking is the owner already
            // talking over the answer. Let it interrupt as usual.
            heardSomething(listener.transcript)
        }
        .onChange(of: model.canAdmitOrdinarySend) { _, ready in
            if ready, phase == .waitingToSend, !pendingAttemptInProgress { attemptPendingUtterance() }
        }
        .onChange(of: model.isPreparingCalendarContext) { _, preparing in
            guard !preparing, pendingAttemptInProgress, pendingUtterance != nil else { return }
            if !acknowledgePendingUtterance() {
                pendingAttemptInProgress = false
                pendingAttemptFailed = true
            }
        }
        .onChange(of: player.speakingMessageID) { _, speaking in
            guard speaking == nil, phase == .speaking else { return }
            Task { await listen() }
        }
    }

    // MARK: - The loop

    @MainActor
    private func checkAndEnter() async {
        guard scenePhase != .background else { return }
        let generation = UUID()
        decisionCheckGeneration = generation
        checkingDecisions = true
        decisionCheckFailed = false
        // Refresh pending approvals before listening so Talk never starts over an unseen decision.
        let confirmed = await model.refreshOverview(reportFailure: false)
        guard !Task.isCancelled, decisionCheckGeneration == generation, scenePhase != .background else { return }
        checkingDecisions = false
        guard confirmed else { decisionCheckFailed = true; return }
        await enter()
    }

    @MainActor
    private func enter() async {
        guard scenePhase != .background, !checkingDecisions, !decisionCheckFailed else { return }
        guard !requiresManualDecision else {
            await waitForDecision()
            return
        }
        presentEmailRecipientReview()
        guard emailConfirmation == nil else { return }
        if let scope = model.composerDraftScope, let held = model.heldTalkSubmission(in: scope) {
            pendingUtterance = held
            phase = .waitingToSend
            pendingAttemptInProgress = model.isPreparingCalendarContext
            if !pendingAttemptInProgress { attemptPendingUtterance() }
            return
        }
        // Talk mode speaks every reply whether or not the setting is on: it is
        // the only thing here that can answer.
        phase = .listening
#if DEBUG && ASSISTANT_UI_TEST_FIXTURES
        if let fixtureTranscript {
            await submit(fixtureTranscript)
            return
        }
#endif
        model.speechAlwaysOn = true
        // The microphone stays open for as long as this screen is up, rather
        // than opening and closing around each turn. A conversation is not a
        // sequence of recordings, the audio session stops being handed back and
        // forth mid-sentence, and the ring says plainly that it is listening.
        await listener.start(cancellingEcho: true)
    }

    private func presentEmailRecipientReview() {
        guard let review = model.takeEmailRecipientReview(spoken: true) else { return }
        phase = .waitingToSend
        settleTask?.cancel()
        emailConfirmation = review
        Task { await listener.stop() }
    }

    @MainActor
    private func pause() async {
        settleTask?.cancel()
        phase = .idle
        model.speechAlwaysOn = false
        await listener.stop()
        model.stopSpeaking()
    }

    @MainActor
    private func leave() async {
        decisionCheckGeneration = UUID()
        settleTask?.cancel()
        phase = .idle
        model.speechAlwaysOn = false
        await listener.stop()
        model.stopSpeaking()
        dismiss()
    }

    @MainActor
    private func waitForDecision() async {
        guard phase != .needsDecision else { return }
        phase = .needsDecision
        settleTask?.cancel()
        model.speechAlwaysOn = false
        model.stopSpeaking()
        await listener.stop()
        guard phase == .needsDecision, scenePhase != .background else { return }
        SpeechPlayer.shared.speak(["There’s a decision waiting for you. Open it on screen to review the next step."], for: "talk-decision")
    }

    /// Back to the owner's turn, with the tail of whatever leaked through the
    /// echo canceller cleared out.
    @MainActor
    private func listen() async {
        // A completion callback may have queued this before the owner left or
        // before a new turn began. It cannot restart an obsolete listening phase.
        guard scenePhase != .background, phase == .speaking || phase == .listening else { return }
        guard !requiresManualDecision else {
            await waitForDecision()
            return
        }
        phase = .listening
        listener.reset()
        await listener.start(cancellingEcho: true)
    }

    /// Something was heard. While the assistant is talking that is an
    /// interruption; while it is the owner's turn it restarts the clock on the
    /// pause that ends it.
    @MainActor
    private func heardSomething(_ heard: String) {
        let words = heard.split(separator: " ").count
        guard words > 0 else { return }

        if phase == .speaking {
            // Two words, not one: echo cancellation is good but the assistant's
            // own voice should never be able to interrupt the assistant.
            guard words >= 2 else { return }
            SpeechPlayer.shared.stop()
            phase = .listening
        }
        guard phase == .listening else { return }

        settleTask?.cancel()
        settleTask = Task {
            try? await Task.sleep(for: .seconds(TalkView.settleSeconds))
            guard !Task.isCancelled else { return }
            await submit(listener.transcript)
        }
    }

    @MainActor
    private func submit(_ transcript: String) async {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, phase == .listening, !requiresManualDecision,
              let scope = model.composerDraftScope else { return }
        phase = .waitingToSend
        await listener.stop()
        guard phase == .waitingToSend, scope == model.composerDraftScope, !requiresManualDecision else { return }
        switch DictatedEmailIntake.read(transcript, dictated: true) {
        case .ordinary:
            queueUtterance(text, in: scope)
        case .confirmed(let confirmed):
            queueUtterance(confirmed.instruction, in: scope, confirmedEmail: confirmed)
        case .clarify(let recipient, let body, let intent):
            emailConfirmation = .init(scope: scope, spoken: true, transcript: transcript, recipient: recipient, body: body, intent: intent)
        }
    }

    private func queueUtterance(_ text: String, in scope: ComposerDraftScope, confirmedEmail: ConfirmedEmailBody? = nil) {
        guard model.holdTalkUtterance(text, in: scope, confirmedEmail: confirmedEmail) else { return }
        pendingUtterance = .init(scope: scope, text: text, confirmedEmail: confirmedEmail)
        phase = .waitingToSend
        pendingAttemptFailed = false
        attemptPendingUtterance()
    }

    @MainActor
    private func attemptPendingUtterance() {
        guard let held = pendingUtterance,
              TalkInteractionPolicy.canAttemptHeldUtterance(waiting: phase == .waitingToSend,
                ready: model.canAdmitOrdinarySend, attemptInProgress: pendingAttemptInProgress,
                manualDecision: requiresManualDecision, sameScope: model.composerDraftScope == held.scope) else { return }
        guard let origin = model.composerDraftSnapshot(in: held.scope) else {
            pendingAttemptFailed = true
            return
        }
        pendingAttemptInProgress = true
        pendingAttemptFailed = false
        model.send(held.text, spoken: true, confirmedEmail: held.confirmedEmail,
                   composerDraftContext: .init(origin: origin, localDraft: origin.text))
        if acknowledgePendingUtterance() { return }
        if !model.isPreparingCalendarContext {
            pendingAttemptInProgress = false
            pendingAttemptFailed = true
        }
    }

    @MainActor @discardableResult
    private func acknowledgePendingUtterance() -> Bool {
        guard let held = pendingUtterance, model.talkTurnWasAdmitted(held.text, in: held.scope) else { return false }
        lastSent = held.text
        pendingUtterance = nil
        pendingAttemptInProgress = false
        pendingAttemptFailed = false
        listener.reset()
        phase = .thinking
        return true
    }

    // MARK: - Words on screen

    private var statusLine: String {
        if checkingDecisions { return "Checking decisions" }
        if decisionCheckFailed { return "Decision status unavailable" }
        return switch phase {
        case .idle: "Paused"
        case .listening: listener.isListening ? "Listening..." : "Starting..."
        case .waitingToSend: pendingAttemptFailed ? "Message not sent" : "Waiting to send"
        case .thinking: "Thinking..."
        case .speaking: "Speaking"
        case .needsDecision: requiresManualDecision ? "Your decision is needed" : "Ready to talk"
        }
    }

    /// One line, whichever side of the conversation is mid-sentence. The
    /// transcript is behind this screen, not on it.
    private var spokenLine: String {
        switch phase {
        case .idle:
            return ""
        case .listening:
            let heard = listener.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            return heard.isEmpty ? "Say something." : heard
        case .waitingToSend:
            return pendingUtterance?.text ?? ""
        case .thinking:
            return lastSent
        case .speaking:
            return model.messages.last { $0.role == .assistant }?.text ?? ""
        case .needsDecision:
            guard requiresManualDecision else { return "The decision is resolved. Resume when you’re ready." }
            let decision = model.messages.last(where: TalkInteractionPolicy.hasPendingToolApproval)
            return decision?.approvalSummary?.purpose
                ?? decision?.decisionParts.first(where: { $0.type == "approval" && ($0.status == nil || $0.status == "pending" || $0.status == "snoozed") })?.summary
                ?? model.overview?.approvals.pending.first?.approval.summary
                ?? "Review the next step on screen before the assistant continues."
        }
    }
}

/// The state indicator is decorative; the adjacent label announces the state.
private struct TalkStatusGraphic: View {
    let phase: TalkView.TalkPhase
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Group {
            if phase == .idle || phase == .needsDecision {
                Image(systemName: "mic.slash.fill")
                    .font(.system(size: 33.333))
                    .frame(width: 40, height: 40)
                    .background {
                        Image("FigmaTalkQuietField")
                            .renderingMode(.template)
                            .resizable()
                            .foregroundStyle(AssistantTheme.primaryMuted(for: colorScheme))
                            .frame(width: 80, height: 80)
                    }
            } else {
                HStack(spacing: phase == .speaking ? 10.667 : 10) {
                    ForEach(0..<4) { index in
                        Capsule().frame(width: phase == .speaking ? 8 : 6, height: height(index))
                    }
                }
            }
        }
        .foregroundStyle(AssistantTheme.accent(for: colorScheme))
    }

    private func height(_ index: Int) -> CGFloat {
        if phase == .thinking { return 8 }
        if phase == .speaking { return [21.333, 42.667, 64, 32][index] }
        return [16, 28, 20, 12][index]
    }
}

/// The companion, drawn.
///
/// The runtime has been sending a `[face:]` cue with every reply since the
/// dashboard shipped, and the phone has decoded it into `CompanionFace` and
/// done nothing with it. On a screen with no transcript, that cue is the only
/// thing left with any expression in it.
private struct CompanionFaceView: View {
    let face: CompanionFace
    let phase: TalkView.TalkPhase
    let animates: Bool

    var body: some View {
        ZStack {
            // The ring is the microphone: it breathes while listening, holds
            // while thinking, and pulses on the beat of speech.
            Circle()
                .strokeBorder(AssistantTheme.accentLight.opacity(ringOpacity), lineWidth: 2)
                .scaleEffect(ringScale)
                .animation(ringAnimation, value: phase)

            Circle()
                .fill(AssistantTheme.accent.opacity(0.22))
                .padding(18)

            face.symbol
                .font(.system(size: 64, weight: .light))
                .foregroundStyle(AssistantTheme.stageStrong)
                .contentTransition(.symbolEffect(.replace))
        }
        .accessibilityHidden(true)
    }

    /// Spelled out rather than nested inline: a conditional animation built
    /// from two ternaries and an implicit member lookup is the shape that sends
    /// the SwiftUI type checker away for minutes at a time.
    private var ringAnimation: Animation? {
        guard animates, phase != .idle else { return nil }
        let beat: Double = phase == .speaking ? 0.5 : 1.8
        let breathe: Animation = .easeInOut(duration: beat)
        return breathe.repeatForever(autoreverses: true)
    }

    private var ringOpacity: Double {
        switch phase {
        case .idle: 0.2
        case .listening: 0.75
        case .waitingToSend: 0.4
        case .thinking: 0.4
        case .speaking: 0.9
        case .needsDecision: 0.4
        }
    }

    private var ringScale: CGFloat {
        guard animates else { return 1 }
        return phase == .listening || phase == .speaking ? 1.04 : 1
    }
}

private extension CompanionFace {
    /// A face is a shape, and SF Symbols already carries a set of them that
    /// reads at a glance and follows Dynamic Type and contrast for free.
    var symbol: Image {
        switch self {
        case .neutral: Image(systemName: "circle.dotted")
        case .warmSmile: Image(systemName: "sun.max")
        case .happySquint: Image(systemName: "sparkles")
        case .curiousBlink: Image(systemName: "questionmark.circle")
        case .thoughtfulTilt: Image(systemName: "cloud")
        case .wideExcited: Image(systemName: "star")
        case .gentleNod: Image(systemName: "checkmark.circle")
        case .focused: Image(systemName: "scope")
        }
    }
}

#if DEBUG
extension TalkView {
    @MainActor static func visualReviewPaused() -> AnyView {
        var view = TalkView()
        view._phase = State(initialValue: .needsDecision)
        view._checkingDecisions = State(initialValue: false)
        // Fixture review never requests the microphone or speaks to the room.
        return AnyView(view.environment(\.scenePhase, .background))
    }
}
#endif

struct EmailConfirmationRequest: Identifiable {
    let id = UUID()
    let scope: ComposerDraftScope
    let spoken: Bool
    let transcript: String
    let recipient: String
    let body: String
    var needsAddress = false
    var intent: ConfirmedEmailBody.Intent? = nil
}

enum DictatedEmailIntake {
    case ordinary
    case confirmed(ConfirmedEmailBody)
    case clarify(recipient: String, body: String, intent: ConfirmedEmailBody.Intent?)

    static func read(_ transcript: String, dictated: Bool) -> Self {
        guard let command = transcript.range(
            of: #"(?i)^\s*(?:please\s+)?(?:(?:send|draft)\s+(?:an?\s+)?email\s+to\s+|email\s+)"#,
            options: .regularExpression
        ) else { return .ordinary }
        let isDraft = transcript[command].range(of: #"(?i)\bdraft\b"#, options: .regularExpression) != nil
        let remainder = String(transcript[command.upperBound...])
        if remainder.range(of: #"(?im)^Email body \((?:verbatim|rewrite requested)\):"#, options: .regularExpression) != nil {
            return .ordinary
        }
        if let cue = remainder.range(of: #"(?i)\s+and\s+(?:say|rewrite\s+this)(?:[:,])?(?:[ \t]|\r?\n|$)"#, options: .regularExpression) {
            let recipient = String(remainder[..<cue.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            let body = String(remainder[cue.upperBound...])
            let rewrite = remainder[cue].range(of: #"(?i)\brewrite\b"#, options: .regularExpression) != nil
            if isDraft && rewrite { return .ordinary }
            let intent: ConfirmedEmailBody.Intent? = rewrite ? .rewrite : isDraft ? .draft : nil
            if !rewrite, body.range(of: #"(?i)^that\s+"#, options: .regularExpression) != nil,
               !remainder[cue].contains(",") && !remainder[cue].contains(":") { return .ordinary }
            if isSingleRecipient(recipient), !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return .confirmed(.init(recipient: recipient, body: body, intent: intent))
            }
            return .clarify(recipient: isSingleRecipient(recipient) ? recipient : "", body: body, intent: intent)
        }
        guard !isDraft, dictated, remainder.range(
            of: #"(?i)(?:^(?:is|was|has|settings|notifications)\b|\s(?:about|asking|regarding|summarizing|explaining)\s)"#,
            options: .regularExpression
        ) == nil else { return .ordinary }
        if let pause = remainder.range(of: #"[.!?](?:[ \t]|\r?\n)"#, options: .regularExpression) {
            let recipient = String(remainder[..<pause.lowerBound])
            if isSingleRecipient(recipient) {
                return .clarify(recipient: recipient, body: String(remainder[pause.upperBound...]), intent: nil)
            }
        }
        let recipient = remainder.trimmingCharacters(in: .whitespacesAndNewlines)
        return .clarify(recipient: isSingleRecipient(recipient) ? recipient : "", body: "", intent: nil)
    }

    static func isEmailAddress(_ value: String) -> Bool {
        value.range(of: #"^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$"#, options: .regularExpression) != nil
    }

    private static func isSingleRecipient(_ value: String) -> Bool {
        if isEmailAddress(value) { return true }
        let words = value.split(separator: " ")
        guard !words.isEmpty, words.count <= 3,
              words.allSatisfy({ $0.range(of: #"^\p{L}[\p{L}\p{M}'’-]*$"#, options: .regularExpression) != nil }) else { return false }
        // Leave open-ended requests with the ordinary composer.
        let compositionWords: Set = ["about", "asking", "regarding", "with", "to", "and", "is", "me", "the"]
        return words.allSatisfy { !compositionWords.contains($0.lowercased()) }
    }
}

struct EmailBodyConfirmationSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let request: EmailConfirmationRequest
    let onReview: (ConfirmedEmailBody) -> Void
    @State private var recipient: String
    @State private var message: String

    init(request: EmailConfirmationRequest, onReview: @escaping (ConfirmedEmailBody) -> Void) {
        self.request = request
        self.onReview = onReview
        _recipient = State(initialValue: request.recipient)
        _message = State(initialValue: request.body)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Recipient") {
                    TextField(request.needsAddress ? "Email address" : "Name or email address", text: $recipient)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityLabel(request.needsAddress ? "Email address" : "Recipient")
                }
                Section("Email message") {
                    TextEditor(text: $message)
                        .frame(minHeight: 120)
                        .accessibilityLabel("Email message")
                }
                if !request.transcript.isEmpty {
                    Section("Transcript") { Text(verbatim: request.transcript) }
                }
            }
            .navigationTitle("Confirm email body")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                let layout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(spacing: 8))
                    : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    Button("Cancel") { dismiss() }
                        .buttonStyle(AssistantActionButtonStyle(kind: .secondary, fillsWidth: true))
                    Button(reviewTitle) {
                        onReview(.init(recipient: recipient.trimmingCharacters(in: .whitespacesAndNewlines), body: message, intent: request.intent))
                        dismiss()
                    }
                    .buttonStyle(AssistantActionButtonStyle(kind: .primary, fillsWidth: true))
                    .disabled(!canReview)
                }
                .padding(16)
                .background(.regularMaterial)
            }
        }
    }

    private var reviewTitle: String {
        switch request.intent {
        case .rewrite: "Review rewrite"
        case .draft: "Save draft"
        case nil: "Review email"
        }
    }

    private var canReview: Bool {
        let address = recipient.trimmingCharacters(in: .whitespacesAndNewlines)
        return model.canAdmitOrdinarySend && model.composerDraftScope == request.scope &&
            !address.isEmpty && !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            (!request.needsAddress || DictatedEmailIntake.isEmailAddress(address))
    }
}
