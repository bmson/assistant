import SwiftUI
import UIKit
@preconcurrency import UserNotifications

/// A notification is navigation intent, never authority to access a thread.
/// The model verifies the owner and loads its destination through the server.
struct CommitmentNotificationOccurrence: Equatable, Sendable {
    let id: String
    let dueAt: String

    var cardKey: String { "commitment-due:\(id):\(dueAt)" }
}

struct ReminderOccurrenceNotificationChoice: Equatable, Sendable {
    enum Decision: String, Codable, Sendable { case snooze, done }
    let decision: Decision
    let operationID: String
    let conversationID: String
    let messageID: String
}

enum SavedNotificationMessageKind: String, Sendable {
    case briefing
    case reminder
    case topicWatch = "topic-watch"
    case webWatchStopped = "web-watch-stopped"
    case pulseReview = "pulse-review"
    case missionReport = "mission-report"
    case applicationNotice = "application-notice"
    case answerReady = "answer-ready"
    case graphCuriosity = "graph-curiosity"
    case forwardedMail = "forwarded-mail"
}

struct ShipmentNotificationTarget: Equatable, Sendable {
    let messageID: String
    let cardID: String

    init?(userInfo: [AnyHashable: Any]) {
        guard let id = userInfo["shipmentMessageId"] as? String,
              id.range(of: #"\A(?:briefing:)?[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}\z"#,
                       options: .regularExpression) != nil,
              let card = userInfo["shipmentCardId"] as? String,
              card.range(of: #"\Adelivery-today:gmail:[A-Za-z0-9_-]{1,180}\z"#, options: .regularExpression) != nil else { return nil }
        messageID = id.lowercased()
        cardID = card
    }
}

struct ShipmentNotificationChoice: Equatable, Sendable {
    let target: ShipmentNotificationTarget
    let operationID: UUID
    let action: DeliveryNoticeChoice.Decision

    init?(action: DeliveryNoticeChoice.Decision, userInfo: [AnyHashable: Any]) {
        let operationKey = action == .snooze ? "snoozeOperationId" : "doneOperationId"
        guard let target = ShipmentNotificationTarget(userInfo: userInfo),
              let operation = userInfo[operationKey] as? String,
              let operationID = UUID(uuidString: operation) else { return nil }
        self.target = target
        self.operationID = operationID
        self.action = action
    }
}

struct InvoiceNotificationChoice: Equatable, Sendable {
    let messageID: String
    let cardID: String
    let operationID: UUID
}

struct CallCheckinNotificationTarget: Equatable, Sendable {
    let callID: String
    let checkinID: String
    let revision: Int
}

struct AssistantNotificationDestination: Equatable, Sendable {
    let route: AssistantRoute
    let agentID: String?
    let conversationID: String?
    let messageID: String?
    let commitmentOccurrence: CommitmentNotificationOccurrence?
    let commitmentDecision: CommitmentReminderDecision?
    let messageKind: SavedNotificationMessageKind?
    let reminderChoice: ReminderOccurrenceNotificationChoice?

    let savedCardID: String?
    let activityTaskID: String?
    let reviewApprovalID: String?
    let callCheckin: CallCheckinNotificationTarget?
    let mailResolutionVersion: Int?
    let snoozeMail: Bool

    let shipmentChoice: ShipmentNotificationChoice?
    let shipmentCardID: String?
    let invoiceCardID: String?
    let invoiceSnoozeChoice: InvoiceNotificationChoice?

    init?(userInfo: [AnyHashable: Any], commitmentAction: CommitmentReminderDecision.Action? = nil, resolveMail: Bool = false, snoozeMail: Bool = false,
          shipmentChoice: ShipmentNotificationChoice? = nil, shipmentOpen: ShipmentNotificationTarget? = nil,
          reminderDecision: ReminderOccurrenceNotificationChoice.Decision? = nil, snoozeInvoice: Bool = false) {
        guard let rawRoute = userInfo["route"] as? String,
              let route = AssistantRoute(rawValue: rawRoute) else { return nil }
        self.snoozeMail = snoozeMail
        self.route = route == .settings && userInfo["section"] as? String == "noticing" ? .noticing : route
        if let value = userInfo["agentId"] {
            guard let owner = value as? String, !owner.isEmpty, owner.count <= 128 else { return nil }
            agentID = owner
        } else {
            agentID = nil
        }
        conversationID = Self.uuid(userInfo["conversationId"])
        if let value = userInfo["reviewApprovalId"] {
            guard route == .approvals, agentID != nil,
                  userInfo["approvalId"] == nil, userInfo["conversationId"] == nil,
                  userInfo["messageId"] == nil, userInfo["messageKind"] == nil,
                  let id = Self.uuid(value) else { return nil }
            reviewApprovalID = id
        } else {
            reviewApprovalID = nil
        }
        if let reminderDecision {
            let key = reminderDecision == .snooze ? "reminderSnoozeOperationId" : "reminderDoneOperationId"
            guard route == .chat, Self.uuid(userInfo["agentId"]) != nil,
                  userInfo["messageKind"] as? String == SavedNotificationMessageKind.reminder.rawValue,
                  let conversationID, let messageID = Self.uuid(userInfo["messageId"]),
                  let operationID = userInfo[key] as? String,
                  operationID.range(of: #"\Areminder-occurrence:[0-9a-f]{64}\z"#,
                                    options: .regularExpression) != nil,
                  userInfo["commitmentId"] == nil, userInfo["commitmentMessageId"] == nil,
                  userInfo["shipmentMessageId"] == nil, userInfo["mailResolutionVersion"] == nil else { return nil }
            reminderChoice = .init(decision: reminderDecision, operationID: operationID,
                                   conversationID: conversationID, messageID: messageID)
        } else {
            reminderChoice = nil
        }
        if userInfo["callId"] != nil || userInfo["checkinId"] != nil || userInfo["checkinRevision"] != nil {
            guard route == .activity, agentID != nil, userInfo["activityTaskId"] == nil,
                  let callID = Self.uuid(userInfo["callId"]),
                  let checkin = userInfo["checkinId"] as? String, !checkin.isEmpty, checkin.count <= 128,
                  let rawRevision = userInfo["checkinRevision"] as? String,
                  let revision = Int(rawRevision), revision > 0 else { return nil }
            callCheckin = CallCheckinNotificationTarget(callID: callID, checkinID: checkin, revision: revision)
        } else {
            callCheckin = nil
        }
        if let value = userInfo["activityTaskId"] {
            guard route == .activity, agentID != nil, userInfo["messageId"] == nil,
                  let id = Self.uuid(value) else { return nil }
            activityTaskID = id
        } else {
            activityTaskID = nil
        }
        if let value = userInfo["savedCardId"] {
            guard route == .cards, agentID != nil, userInfo["messageId"] == nil,
                  userInfo["messageKind"] == nil, userInfo["commitmentId"] == nil,
                  let id = Self.uuid(value) else { return nil }
            savedCardID = id
        } else {
            savedCardID = nil
        }
        if let value = userInfo["messageKind"] {
            guard let rawKind = value as? String,
                  let kind = SavedNotificationMessageKind(rawValue: rawKind) else { return nil }
            messageKind = kind
        } else {
            messageKind = nil
        }
        if userInfo["invoiceSnoozeCardId"] != nil || userInfo["invoiceSnoozeOperationId"] != nil {
            guard route == .chat, Self.uuid(userInfo["agentId"]) != nil, conversationID != nil,
                  messageKind == .pulseReview, let message = Self.uuid(userInfo["messageId"]),
                  let card = userInfo["invoiceSnoozeCardId"] as? String,
                  card.range(of: #"\Abill-due:[0-9a-f]{64}\z"#,
                             options: .regularExpression) != nil,
                  let operation = userInfo["invoiceSnoozeOperationId"] as? String,
                  let operationID = UUID(uuidString: operation),
                  userInfo["shipmentMessageId"] == nil, userInfo["shipmentCardId"] == nil,
                  userInfo["commitmentMessageId"] == nil, userInfo["commitmentId"] == nil,
                  userInfo["commitmentDueAt"] == nil, userInfo["mailResolutionVersion"] == nil,
                  userInfo["approvalId"] == nil, userInfo["snoozeOperationId"] == nil,
                  userInfo["doneOperationId"] == nil, !resolveMail, !snoozeMail,
                  commitmentAction == nil, shipmentChoice == nil, shipmentOpen == nil,
                  reminderDecision == nil else { return nil }
            invoiceCardID = card
            invoiceSnoozeChoice = snoozeInvoice
                ? InvoiceNotificationChoice(messageID: message, cardID: card, operationID: operationID) : nil
        } else {
            guard !snoozeInvoice else { return nil }
            invoiceCardID = nil
            invoiceSnoozeChoice = nil
        }
        self.shipmentChoice = shipmentChoice
        shipmentCardID = shipmentOpen?.cardID
        if shipmentChoice != nil || shipmentOpen != nil {
            guard route == .chat, agentID != nil, conversationID != nil,
                  messageKind == nil, userInfo["messageId"] == nil,
                  userInfo["commitmentMessageId"] == nil, userInfo["commitmentId"] == nil,
                  userInfo["commitmentDueAt"] == nil, !resolveMail, !snoozeMail, commitmentAction == nil else { return nil }
            commitmentOccurrence = nil
            commitmentDecision = nil
            mailResolutionVersion = nil
            messageID = shipmentOpen?.messageID
            return
        }
        if userInfo["commitmentMessageId"] != nil || userInfo["commitmentId"] != nil
            || userInfo["commitmentDueAt"] != nil {
            guard messageKind == nil, route == .chat, agentID != nil, conversationID != nil, userInfo["messageId"] == nil,
                  let message = Self.uuid(userInfo["commitmentMessageId"]),
                  let commitment = Self.uuid(userInfo["commitmentId"]),
                  let dueAt = userInfo["commitmentDueAt"] as? String,
                  Self.isTimestamp(dueAt) else { return nil }
            guard !resolveMail else { return nil }
            mailResolutionVersion = nil
            messageID = message
            commitmentOccurrence = CommitmentNotificationOccurrence(id: commitment, dueAt: dueAt)
            if let commitmentAction {
                guard let expectedUpdatedAt = userInfo["commitmentExpectedUpdatedAt"] as? String,
                      Self.isTimestamp(expectedUpdatedAt),
                      let operationId = Self.uuid(userInfo[commitmentAction.operationKey]) else { return nil }
                commitmentDecision = CommitmentReminderDecision(
                    action: commitmentAction, id: commitment, dueAt: dueAt,
                    expectedUpdatedAt: expectedUpdatedAt, operationId: operationId
                )
            } else {
                commitmentDecision = nil
            }
            return
        }
        guard commitmentAction == nil else { return nil }
        commitmentOccurrence = nil
        commitmentDecision = nil
        if let value = userInfo["messageId"] {
            guard route == .chat, agentID != nil, conversationID != nil else { return nil }
            if messageKind == .briefing, let raw = value as? String,
               raw.lowercased().hasPrefix("briefing:"),
               let id = Self.uuid(String(raw.dropFirst("briefing:".count))) {
                messageID = "briefing:\(id)"
            } else {
                guard let id = Self.uuid(value) else { return nil }
                messageID = id
            }
        } else {
            guard messageKind == nil else { return nil }
            messageID = nil
        }
        if resolveMail || snoozeMail {
            guard messageKind == nil, messageID != nil, let agentID, Self.uuid(agentID) == agentID,
                  let value = userInfo["mailResolutionVersion"] as? String,
                  let version = Int(value), (1...2_147_483_646).contains(version) else { return nil }
            mailResolutionVersion = version
        } else {
            mailResolutionVersion = nil
        }
    }

    private static func isTimestamp(_ value: String) -> Bool {
        value.range(
            of: #"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\z"#,
            options: .regularExpression
        ) != nil
    }

    private static func uuid(_ value: Any?) -> String? {
        guard let value = value as? String, value.count == 36 else { return nil }
        return UUID(uuidString: value)?.uuidString.lowercased()
    }

    func belongsTo(ownerID: String) -> Bool {
        agentID == nil || agentID == ownerID
    }
}

@MainActor
final class NotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationManager()

    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var isRequestingAuthorization = false
    @Published private(set) var authorizationError: String?
    @Published private(set) var pendingDestination: AssistantNotificationDestination?

    /// Wired up by AppModel: handles Approve/Deny actions taken directly on a
    /// notification without opening the app into the Approvals sheet first.
    var approvalDecisionHandler: (@MainActor (String, String, String) async -> Bool)?

    /// Wired up by AppModel: uploads the APNs device token to the owner's
    /// server so proactive notices reach the phone when the app is closed.
    var deviceTokenHandler: (@MainActor (String, String) async throws -> Void)?

    private let center: UNUserNotificationCenter
    private let defaults: UserDefaults
    private let uploadedTokenKey = "assistant.push-token-uploaded-scope"
    private var registrationScope: String?
    private var latestToken: String?

    // These raw identifiers do not touch manager state. Marking them
    // nonisolated lets UserNotifications delegate callbacks compare them
    // without crossing the main actor (a Swift 6 error otherwise).
    nonisolated static let attentionCategory = "ASSISTANT_ATTENTION"
    nonisolated static let updateCategory = "ASSISTANT_UPDATE"
    nonisolated static let commitmentCategory = "ASSISTANT_COMMITMENT"
    nonisolated static let snoozableCommitmentCategory = "ASSISTANT_COMMITMENT_SNOOZABLE"
    nonisolated static let snoozeCommitmentAction = "ASSISTANT_COMMITMENT_SNOOZE"
    nonisolated static let resolveCommitmentAction = "ASSISTANT_COMMITMENT_RESOLVE"
    nonisolated static let mailObligationCategory = "ASSISTANT_MAIL_OBLIGATION"
    nonisolated static let resolveMailAction = "ASSISTANT_RESOLVE_MAIL_OBLIGATION"
    nonisolated static let snoozeMailAction = "ASSISTANT_SNOOZE_MAIL_OBLIGATION"
    nonisolated static let approvalReviewCategory = "ASSISTANT_APPROVAL_REVIEW"
    nonisolated static let reviewApprovalsAction = "ASSISTANT_REVIEW_APPROVALS"
    nonisolated static let shipmentCategory = "ASSISTANT_SHIPMENT"
    nonisolated static let reminderOccurrenceCategory = "ASSISTANT_REMINDER_OCCURRENCE"
    nonisolated static let reminderFollowUpCategory = "ASSISTANT_REMINDER_FOLLOW_UP"
    nonisolated static let snoozeReminderOccurrenceAction = "ASSISTANT_REMINDER_OCCURRENCE_SNOOZE"
    nonisolated static let doneReminderOccurrenceAction = "ASSISTANT_REMINDER_OCCURRENCE_DONE"
    nonisolated static let shipmentSnoozeAction = "ASSISTANT_SHIPMENT_SNOOZE"
    nonisolated static let shipmentDoneAction = "ASSISTANT_SHIPMENT_DONE"
    nonisolated static let pulseReviewCategory = "ASSISTANT_PULSE_REVIEW"
    nonisolated static let invoiceSnoozeCategory = "ASSISTANT_INVOICE_SNOOZE"
    nonisolated static let snoozeInvoiceAction = "ASSISTANT_SNOOZE_INVOICE"
    nonisolated static let reviewPulseAction = "ASSISTANT_REVIEW_PULSE_CARD"
    nonisolated static let approveAction = "ASSISTANT_APPROVE"
    nonisolated static let denyAction = "ASSISTANT_DENY"

    init(center: UNUserNotificationCenter = .current(), defaults: UserDefaults = .standard) {
        self.center = center
        self.defaults = defaults
        super.init()
        center.delegate = self
        registerCategories()
        Task { await refreshAuthorizationStatus() }
    }

    func requestAuthorization() async {
        guard !isRequestingAuthorization else { return }
        isRequestingAuthorization = true
        authorizationError = nil
        defer { isRequestingAuthorization = false }
        do {
            _ = try await center.requestAuthorization(options: [.alert, .sound])
        } catch {
            authorizationError = "Notifications couldn’t be enabled. Try again."
        }
        await refreshAuthorizationStatus()
    }

    func refreshAuthorizationStatus() async {
        authorizationStatus = await center.notificationSettings().authorizationStatus
    }

    /// APNs registration only makes sense once the owner has allowed
    /// notifications; call on connect and foreground. Registration is cheap
    /// and idempotent, and repeating it is how a rotated token reaches us.
    func registerForRemoteNotificationsIfAuthorized() async {
        await refreshAuthorizationStatus()
        guard authorizationStatus == .authorized || authorizationStatus == .provisional else {
            return
        }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// The AppDelegate's token callback. Uploads are deduplicated so the
    /// per-launch callback doesn't spam the server, and the token is marked
    /// uploaded only after the server accepted it — a failed upload retries on
    /// the next registration callback (e.g. tomorrow's launch).
    func handleDeviceToken(_ data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        latestToken = token
        uploadTokenIfNeeded()
    }

    /// Token registration belongs to a server and authenticated owner. A
    /// token already sent to one pairing must be sent again after switching.
    func setRegistrationScope(_ scope: String?) {
        guard registrationScope != scope else { return }
        registrationScope = scope
        uploadTokenIfNeeded()
    }

    private func uploadTokenIfNeeded() {
        guard let token = latestToken, let scope = registrationScope,
              defaults.string(forKey: uploadedTokenKey) != Self.uploadMarker(token: token, scope: scope) else { return }
        Task { @MainActor [weak self] in
            guard let self, let handler = self.deviceTokenHandler else { return }
            do {
                try await handler(token, scope)
                guard self.registrationScope == scope, self.latestToken == token else { return }
                self.defaults.set(Self.uploadMarker(token: token, scope: scope), forKey: self.uploadedTokenKey)
            } catch {
                // Retry when either the token or authenticated scope is seen again.
            }
        }
    }

    private static func uploadMarker(token: String, scope: String) -> String {
        "\(scope)|\(token)"
    }

    @discardableResult
    func schedule(title: String, body: String, route: AssistantRoute?, approvalId: String? = nil,
                  agentID: String? = nil, conversationID: String? = nil) async -> Bool {
        let settings = await center.notificationSettings()
        authorizationStatus = settings.authorizationStatus
        guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional,
              UIApplication.shared.applicationState != .active else { return false }

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = "assistant-work"
        content.categoryIdentifier = route == .approvals ? Self.attentionCategory : Self.updateCategory
        if let route {
            content.userInfo["route"] = route.rawValue
        }
        if let agentID { content.userInfo["agentId"] = agentID }
        if route == .chat, let conversationID, UUID(uuidString: conversationID) != nil {
            content.userInfo["conversationId"] = conversationID
        }
        if let approvalId {
            content.userInfo["approvalId"] = approvalId
        }

        let request = UNNotificationRequest(
            identifier: "assistant-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        do {
            try await center.add(request)
            return true
        } catch {
            return false
        }
    }

    /// Mirrors the pending-approval count onto the app icon badge. Zero clears
    /// it. Local notifications never touch the badge themselves, so this is
    /// the single place the number is asserted.
    func updateBadge(_ count: Int) async {
        do {
            try await center.setBadgeCount(max(0, count))
        } catch {
            // Badge failure is cosmetic — never surface it as an app error.
        }
    }

#if DEBUG
    @discardableResult
    func schedulePreview() async -> Bool {
        var status = await center.notificationSettings().authorizationStatus
        if status == .notDetermined {
            await requestAuthorization()
            status = authorizationStatus
        }
        guard status == .authorized || status == .provisional else { return false }

        let content = UNMutableNotificationContent()
        content.title = "Assistant needs you"
        content.body = "A decision is ready to review."
        content.sound = .default
        content.threadIdentifier = "assistant-work"
        content.categoryIdentifier = Self.attentionCategory
        content.userInfo["route"] = AssistantRoute.approvals.rawValue

        let request = UNNotificationRequest(
            identifier: "assistant-preview",
            content: content,
            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 5, repeats: false)
        )
        do {
            try await center.add(request)
            return true
        } catch {
            return false
        }
    }
#endif

    func consumePendingDestination(_ destination: AssistantNotificationDestination) {
        // An older asynchronous open must not consume a newer notification.
        if pendingDestination == destination { pendingDestination = nil }
    }

    func openSystemSettings() {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // Notifications are normally suppressed while the app is active, but a
        // decision request is worth a banner even then: the owner may be on a
        // different screen and the work is parked until they respond.
        Self.foregroundPresentationOptions(for: notification.request.content.categoryIdentifier)
    }

    nonisolated static func foregroundPresentationOptions(
        for category: String
    ) -> UNNotificationPresentationOptions {
        category == attentionCategory || category == approvalReviewCategory ? [.banner, .sound] : []
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let actionIdentifier = response.actionIdentifier
        let content = response.notification.request.content
        let userInfo = content.userInfo
        let destination = Self.responseDestination(actionIdentifier, category: content.categoryIdentifier, userInfo: userInfo)
        let approvalID = userInfo["approvalId"] as? String
        // UIKit may save its scene snapshot as part of completing a cold Open.
        // Complete on the main actor, including when the payload is rejected.
        Task { @MainActor in
            defer { completionHandler() }
            await handleResponse(actionIdentifier: actionIdentifier, destination: destination, approvalID: approvalID)
        }
    }

    nonisolated static func responseDestination(
        _ actionIdentifier: String, category: String, userInfo: [AnyHashable: Any]
    ) -> AssistantNotificationDestination? {
        guard userInfo["reviewApprovalId"] == nil || category == approvalReviewCategory else { return nil }
        let isReminderFollowUp = category == reminderFollowUpCategory
        let isReminder = category == reminderOccurrenceCategory || isReminderFollowUp
        if userInfo["reminderSnoozeOperationId"] != nil {
            guard category == reminderOccurrenceCategory else { return nil }
        }
        if userInfo["reminderDoneOperationId"] != nil {
            guard isReminder else { return nil }
        }
        if category == invoiceSnoozeCategory || actionIdentifier == snoozeInvoiceAction ||
            userInfo["invoiceSnoozeCardId"] != nil || userInfo["invoiceSnoozeOperationId"] != nil {
            guard category == invoiceSnoozeCategory,
                  actionIdentifier == snoozeInvoiceAction || actionIdentifier == reviewPulseAction ||
                      actionIdentifier == UNNotificationDefaultActionIdentifier,
                  let destination = AssistantNotificationDestination(
                      userInfo: userInfo, snoozeInvoice: actionIdentifier == snoozeInvoiceAction
                  ),
                  destination.invoiceCardID != nil else { return nil }
            return destination
        }
        switch actionIdentifier {
        case shipmentSnoozeAction, shipmentDoneAction:
            guard category == shipmentCategory,
                  let choice = ShipmentNotificationChoice(
                    action: actionIdentifier == shipmentSnoozeAction ? .snooze : .done, userInfo: userInfo
                  ) else { return nil }
            return AssistantNotificationDestination(userInfo: userInfo, shipmentChoice: choice)
        case UNNotificationDefaultActionIdentifier where category == shipmentCategory:
            guard let target = ShipmentNotificationTarget(userInfo: userInfo) else { return nil }
            return AssistantNotificationDestination(userInfo: userInfo, shipmentOpen: target)
        default:
            guard category != shipmentCategory else { return nil }
            break
        }
        if isReminder || actionIdentifier == snoozeReminderOccurrenceAction ||
           actionIdentifier == doneReminderOccurrenceAction {
            guard isReminder, userInfo["approvalId"] == nil else { return nil }
            switch actionIdentifier {
            case snoozeReminderOccurrenceAction:
                guard !isReminderFollowUp else { return nil }
                return AssistantNotificationDestination(userInfo: userInfo, reminderDecision: .snooze)
            case doneReminderOccurrenceAction:
                return AssistantNotificationDestination(userInfo: userInfo, reminderDecision: .done)
            case UNNotificationDefaultActionIdentifier:
                guard let destination = AssistantNotificationDestination(userInfo: userInfo),
                      destination.messageKind == .reminder else { return nil }
                return destination
            default:
                return nil
            }
        }
        if category == pulseReviewCategory || actionIdentifier == reviewPulseAction {
            guard category == pulseReviewCategory,
                  actionIdentifier == reviewPulseAction || actionIdentifier == UNNotificationDefaultActionIdentifier,
                  let destination = AssistantNotificationDestination(userInfo: userInfo),
                  destination.messageKind == .pulseReview else { return nil }
            return destination
        }
        if category == approvalReviewCategory || actionIdentifier == reviewApprovalsAction {
            guard category == approvalReviewCategory,
                  actionIdentifier == reviewApprovalsAction || actionIdentifier == UNNotificationDefaultActionIdentifier,
                  let destination = AssistantNotificationDestination(userInfo: userInfo),
                  destination.route == .approvals, destination.agentID != nil else { return nil }
            return destination
        }
        if actionIdentifier == resolveMailAction || actionIdentifier == snoozeMailAction {
            guard category == mailObligationCategory else { return nil }
            return AssistantNotificationDestination(
                userInfo: userInfo, resolveMail: actionIdentifier == resolveMailAction,
                snoozeMail: actionIdentifier == snoozeMailAction
            )
        }
        if category == mailObligationCategory && actionIdentifier != UNNotificationDefaultActionIdentifier { return nil }
        if actionIdentifier == snoozeCommitmentAction {
            guard category == snoozableCommitmentCategory else { return nil }
            return AssistantNotificationDestination(userInfo: userInfo, commitmentAction: .snooze)
        }
        if actionIdentifier == resolveCommitmentAction {
            guard category == commitmentCategory || category == snoozableCommitmentCategory else { return nil }
            return AssistantNotificationDestination(userInfo: userInfo, commitmentAction: .resolve)
        }
        if actionIdentifier == approveAction || actionIdentifier == denyAction {
            guard category == attentionCategory,
                  let approvalID = userInfo["approvalId"] as? String, !approvalID.isEmpty,
                  let destination = AssistantNotificationDestination(userInfo: userInfo),
                  destination.route == .approvals, destination.agentID != nil else { return nil }
            return destination
        }
        // Only the default tap may fall through to ordinary navigation.
        guard actionIdentifier == UNNotificationDefaultActionIdentifier else { return nil }
        return AssistantNotificationDestination(userInfo: userInfo)
    }

    func handleResponse(actionIdentifier: String, userInfo: [AnyHashable: Any], category: String = "") async {
        await handleResponse(
            actionIdentifier: actionIdentifier,
            destination: Self.responseDestination(actionIdentifier, category: category, userInfo: userInfo),
            approvalID: userInfo["approvalId"] as? String
        )
    }

    private func handleResponse(
        actionIdentifier: String,
        destination: AssistantNotificationDestination?,
        approvalID: String?
    ) async {
        guard let destination else { return }
        if actionIdentifier == Self.resolveMailAction || actionIdentifier == Self.snoozeMailAction {
            guard destination.mailResolutionVersion != nil else { return }
            pendingDestination = destination
            return
        }
        if actionIdentifier == Self.reviewPulseAction {
            pendingDestination = destination
            return
        }
        if destination.savedCardID != nil || destination.activityTaskID != nil || destination.callCheckin != nil {
            guard actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        }
        if destination.messageID != nil, destination.commitmentDecision == nil, destination.reminderChoice == nil,
           destination.invoiceSnoozeChoice == nil, actionIdentifier != UNNotificationDefaultActionIdentifier {
            return
        }

        // Inline Approve/Deny actions resolve the approval in place and skip
        // navigation entirely — the handler refreshes the model behind them.
        if actionIdentifier == Self.approveAction || actionIdentifier == Self.denyAction,
            let approvalID,
            let ownerID = destination.agentID,
            destination.route == .approvals,
            let handler = approvalDecisionHandler {
            let decision = actionIdentifier == Self.approveAction ? "approved" : "denied"
            if await handler(approvalID, decision, ownerID) { return }
        }

        pendingDestination = destination
    }

    private func registerCategories() {
        // Authentication is required for both: an approval button that works
        // from the lock screen without unlocking would let anyone holding the
        // phone authorize an outward-facing action.
        let approve = UNNotificationAction(
            identifier: Self.approveAction,
            title: "Approve",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: Self.denyAction,
            title: "Deny",
            options: [.authenticationRequired, .destructive]
        )
        let shipmentSnooze = UNNotificationAction(
            identifier: Self.shipmentSnoozeAction, title: "Snooze delivery", options: [.authenticationRequired, .foreground]
        )
        let shipmentDone = UNNotificationAction(
            identifier: Self.shipmentDoneAction, title: "Mark delivery done", options: [.authenticationRequired, .foreground]
        )
        let resolveCommitment = UNNotificationAction(
            identifier: Self.resolveCommitmentAction,
            title: "Mark commitment resolved",
            options: [.authenticationRequired, .foreground]
        )
        let snoozeCommitment = UNNotificationAction(
            identifier: Self.snoozeCommitmentAction,
            title: "Snooze for 1 hour",
            options: [.authenticationRequired, .foreground]
        )
        let resolveMail = UNNotificationAction(
            identifier: Self.resolveMailAction,
            title: "Mark obligation resolved",
            options: [.authenticationRequired, .foreground]
        )
        let reviewPulseCard = UNNotificationAction(
            identifier: Self.reviewPulseAction, title: "Review card", options: [.authenticationRequired, .foreground]
        )
        let snoozeMail = UNNotificationAction(
            identifier: Self.snoozeMailAction, title: "Snooze for 1 day", options: [.authenticationRequired, .foreground]
        )
        let snoozeInvoice = UNNotificationAction(
            identifier: Self.snoozeInvoiceAction, title: "Snooze invoice for 1 day",
            options: [.authenticationRequired, .foreground]
        )
        let reviewApprovals = UNNotificationAction(
            identifier: Self.reviewApprovalsAction, title: "Review approvals", options: [.authenticationRequired, .foreground]
        )
        let snoozeReminder = UNNotificationAction(
            identifier: Self.snoozeReminderOccurrenceAction, title: "Snooze reminder for 1 hour",
            options: [.authenticationRequired, .foreground]
        )
        let doneReminder = UNNotificationAction(
            identifier: Self.doneReminderOccurrenceAction, title: "Mark reminder done",
            options: [.authenticationRequired, .foreground]
        )
        center.setNotificationCategories([
            UNNotificationCategory(
                identifier: Self.reminderFollowUpCategory, actions: [doneReminder],
                intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "Reminder", options: []
            ),
            UNNotificationCategory(
                identifier: Self.reminderOccurrenceCategory, actions: [snoozeReminder, doneReminder],
                intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "Reminder", options: []
            ),
            UNNotificationCategory(
                identifier: Self.approvalReviewCategory,
                actions: [reviewApprovals],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Decision ready",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.pulseReviewCategory,
                actions: [reviewPulseCard],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Assistant update",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.invoiceSnoozeCategory,
                actions: [reviewPulseCard, snoozeInvoice],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Invoice reminder",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.snoozableCommitmentCategory,
                actions: [snoozeCommitment, resolveCommitment],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Commitment reminder",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.commitmentCategory,
                actions: [resolveCommitment],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Commitment reminder",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.mailObligationCategory,
                actions: [snoozeMail, resolveMail],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Mail obligation",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.shipmentCategory,
                actions: [shipmentSnooze, shipmentDone],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Delivery notice",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.attentionCategory,
                actions: [approve, deny],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Decision ready",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.updateCategory,
                actions: [],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Assistant update",
                options: []
            ),
        ])
    }
}
