import Foundation

struct APIConfiguration: Equatable, Sendable {
    let baseURL: URL
    let token: String
}

/// Owns the app's URLSession so its connection pool can be discarded wholesale.
///
/// `URLSession.shared` cannot be used for this: its configuration is immutable,
/// so `waitsForConnectivity` can never be set, and it can never be invalidated.
/// Its pool is process-global and survives suspension — which is the whole
/// problem. While the app is backgrounded the peer forgets the socket (NAT
/// eviction, a Wi-Fi/cellular handoff, the server's own keep-alive timeout) but
/// iOS keeps the entry. The next request is handed a connection that is already
/// dead, writes into a black hole, and never sees a byte back, so the
/// inactivity timer runs its full course before failing.
final class Transport: @unchecked Sendable {
    static let shared = Transport()

    private let lock = NSLock()
    private var _session: URLSession

    private init() { _session = Self.makeSession() }

    private static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.default
        // A launch off the lock screen can beat the radio. Waiting is better
        // than failing a request the network was a moment away from carrying.
        configuration.waitsForConnectivity = true
        // Inactivity, not wall clock. Short enough that a stalled connection is
        // reported while the owner is still looking at the screen.
        configuration.timeoutIntervalForRequest = 30
        // A whole-task ceiling, where the default of seven days is none at all.
        // It has to clear the longest legitimate task rather than the typical
        // one: this bounds an SSE turn and a document upload, not just a GET.
        // 900s is the agent's own Cloud Run request timeout (infra/gcp/deploy.sh),
        // so nothing the server will still be working on gets cut off here.
        configuration.timeoutIntervalForResource = 900
        return URLSession(configuration: configuration)
    }

    var session: URLSession {
        lock.withLock { _session }
    }

    /// Drop every pooled connection and start clean. Called when the app returns
    /// from the background, where the pool is most likely to be holding sockets
    /// the other end has already forgotten.
    func reset() {
        lock.withLock {
            _session.invalidateAndCancel()
            _session = Self.makeSession()
        }
    }
}

enum APIError: LocalizedError {
    case invalidServerURL
    case invalidResponse
    case chatTurnCancelledBeforeAdmission(conversationId: String, clientOperationId: String)
    case emailRecipientNeedsConfirmation
    case unauthorized
    case server(status: Int, message: String)
    case decoding(model: String, detail: String)
    /// The request never reached the server, or its answer never came back.
    /// Distinct from every other case, all of which mean the server replied.
    case transport(URLError)

    var errorDescription: String? {
        switch self {
        case .invalidServerURL: "Enter a valid Assistant server URL."
        case .invalidResponse: "The server returned an unreadable response."
        case .chatTurnCancelledBeforeAdmission: "This turn was cancelled before it was admitted."
        case .emailRecipientNeedsConfirmation: "Enter the email address for this recipient."
        case .unauthorized: "The access key was not accepted by this Assistant server."
        case let .server(status, message) where status == 428 && message == "review_required":
            "Open this person again to review their current details before saving."
        case let .server(status, message) where status == 409 && message == "conflict":
            "This person changed. Review the current details before applying your edit."
        case let .server(_, message): message
        case let .decoding(model, detail): "Could not read the \(model) response: \(detail)."
        case let .transport(error): Self.transportDescription(error)
        }
    }

    /// A transport failure is worth trying again; a server that answered on the
    /// merits is not. The banner uses this to decide whether to offer Retry.
    var isTransport: Bool {
        if case .transport = self { return true }
        return false
    }

    /// Say what the owner can act on. Foundation's own copy for these codes —
    /// "The request timed out." — names the symptom and not the situation, and
    /// reads like a bug in the app rather than a server still waking up.
    private static func transportDescription(_ error: URLError) -> String {
        switch error.code {
        case .notConnectedToInternet:
            "You appear to be offline."
        case .timedOut, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
             .networkConnectionLost:
            "Couldn't reach your assistant — it may still be waking up."
        default:
            error.localizedDescription
        }
    }

    /// Name the field that failed rather than collapsing every mismatch into
    /// "unreadable response" — a decode failure against a server that answered
    /// 200 is otherwise indistinguishable from a network problem.
    static func decodeFailure(_ error: Error, as type: Any.Type) -> APIError {
        let model = String(describing: type)
        guard let decodingError = error as? DecodingError else {
            return .decoding(model: model, detail: error.localizedDescription)
        }
        func at(_ context: DecodingError.Context) -> String {
            let path = context.codingPath.map(\.stringValue).joined(separator: ".")
            return path.isEmpty ? "the top level" : "'\(path)'"
        }
        let detail: String = switch decodingError {
        case let .keyNotFound(key, context): "'\(key.stringValue)' is missing at \(at(context))"
        case let .typeMismatch(_, context): "unexpected type at \(at(context))"
        case let .valueNotFound(_, context): "an expected value was null at \(at(context))"
        case let .dataCorrupted(context): "malformed data at \(at(context))"
        @unknown default: "an unrecognized decoding failure"
        }
        return .decoding(model: model, detail: detail)
    }
}

private struct ChecklistCorrectionDeadlineExceeded: Error {}

private final class NativeCardFormProjectionReadiness: @unchecked Sendable {
    private let lock = NSLock()
    private var enabled = false

    var isEnabled: Bool { lock.withLock { enabled } }

    func setEnabled(_ value: Bool) { lock.withLock { enabled = value } }
}

struct APIClient: Sendable, GoogleCalendarConnectionService, McpSignInOptionsService {
    let configuration: APIConfiguration
    let clientID: String?
    /// A test seam. Production passes nothing and reads `Transport.shared` on
    /// every call, so a pool reset reaches clients that were built before it.
    private let sessionOverride: URLSession?
    /// Shared by value-copies of this client so session readiness gates every
    /// request path consistently. Replacing a server configuration starts
    /// with a fresh, disabled capability until that server's owner is verified.
    private let nativeCardFormProjectionReadiness: NativeCardFormProjectionReadiness
    private let securityReviewDeadline: TimeInterval

    init(
        configuration: APIConfiguration,
        session: URLSession? = nil,
        clientID: String? = nil,
        securityReviewDeadline: TimeInterval = 12
    ) {
      self.configuration = configuration
      self.clientID = clientID ?? (session == nil ? KeychainStore.readOrCreateClientID() : nil)
      self.sessionOverride = session
      self.nativeCardFormProjectionReadiness = NativeCardFormProjectionReadiness()
      self.securityReviewDeadline = securityReviewDeadline.isFinite && securityReviewDeadline > 0
          ? securityReviewDeadline
          : 12
    }

    /// Verify a candidate connection with the same transport. Production
    /// continues to use the shared pool; injected sessions remain isolated.
    func replacingConfiguration(_ configuration: APIConfiguration) -> APIClient {
      APIClient(
          configuration: configuration,
          session: sessionOverride,
          clientID: clientID,
          securityReviewDeadline: securityReviewDeadline
      )
    }

    var nativeCardFormsEnabled: Bool { nativeCardFormProjectionReadiness.isEnabled }

    func enableNativeCardForms() { nativeCardFormProjectionReadiness.setEnabled(true) }

    func disableNativeCardForms() { nativeCardFormProjectionReadiness.setEnabled(false) }

    private var session: URLSession { sessionOverride ?? Transport.shared.session }

    func bootstrap() async throws -> BootstrapResponse {
        try await get("api/mobile/v1/bootstrap")
    }

    func phoneCalendarSharing(verifySnapshot: Bool = false) async throws -> PhoneCalendarSharingRead {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/calendars")
        let readURL = verifySnapshot ? url.appending(queryItems: [.init(name: "verifySnapshot", value: "1")]) : url
        return try await perform(makeRequest(url: readURL), as: PhoneCalendarSharingRead.self)
    }

    func configurePhoneCalendarSharing(_ body: PhoneCalendarSharingCommandBody) async throws -> PhoneCalendarSharingMutationResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/calendars"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await phoneCalendarSharingMutation(request)
    }

#if DEBUG
    func readDerivedHealth() async throws -> DerivedHealthRead {
        try await perform(derivedHealthRequest(), as: DerivedHealthRead.self)
    }

    func changeDerivedHealth(_ command: DerivedHealthConsent) async throws -> DerivedHealthConsentReceipt {
        try await perform(derivedHealthRequest(method: "POST", body: JSONEncoder().encode(command)),
                          as: DerivedHealthConsentReceipt.self)
    }

    func uploadDerivedHealth(_ command: DerivedHealthUpload) async throws {
        let receipt = try await perform(derivedHealthRequest(method: "PUT", body: JSONEncoder().encode(command)),
                                        as: DerivedHealthUploadReceipt.self)
        guard receipt.saved else { throw APIError.invalidResponse }
    }

    private func derivedHealthRequest(method: String = "GET", body: Data? = nil) -> URLRequest {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/derived-health"))
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpBody = body
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "content-type") }
        return request
    }
#endif

    func publishPhoneCalendarSnapshot(
        ownerId: String,
        publisherId: String,
        generation: Int,
        snapshot: PhoneCalendarSnapshotInput
    ) async throws -> PhoneCalendarSharingMutationResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/calendars"))
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            PhoneCalendarSnapshotUploadBody(ownerId: ownerId, publisherId: publisherId, generation: generation, snapshot: snapshot)
        )
        return try await phoneCalendarSharingMutation(request)
    }

    func revokePhoneCalendarSharing(_ body: PhoneCalendarRevocationBody) async throws -> PhoneCalendarSharingMutationResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/calendars"))
        request.httpMethod = "DELETE"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await phoneCalendarSharingMutation(request)
    }

    private func phoneCalendarSharingMutation(_ request: URLRequest) async throws -> PhoneCalendarSharingMutationResult {
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        if http.statusCode == 409 {
            do { return try JSONDecoder().decode(PhoneCalendarSharingMutationResult.self, from: data) }
            catch { throw APIError.decodeFailure(error, as: PhoneCalendarSharingMutationResult.self) }
        }
        try await validate(http, data: data)
        do { return try JSONDecoder().decode(PhoneCalendarSharingMutationResult.self, from: data) }
        catch { throw APIError.decodeFailure(error, as: PhoneCalendarSharingMutationResult.self) }
    }

    func quietHoursSettings() async throws -> QuietHoursSettings {
        try await get("api/mobile/v1/settings/quiet-hours")
    }

    func updateQuietHours(_ window: QuietHoursWindow) async throws -> QuietHoursSettings {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/settings/quiet-hours"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(window)
        return try await perform(request, as: QuietHoursSettings.self)
    }

    func dailyAlertLimit() async throws -> DailyAlertLimitSettings {
        try await get("api/mobile/v1/settings/daily-alert-limit")
    }

    func updateDailyAlertLimit(_ cap: Int?) async throws -> DailyAlertLimitSettings {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/settings/daily-alert-limit"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // A nil value is an explicit JSON null and removes the saved limit.
        request.httpBody = try JSONEncoder().encode(["ambientDailyCap": cap])
        return try await perform(request, as: DailyAlertLimitSettings.self)
    }

    func pulseKindSettings() async throws -> PulseKindSettings {
        try await get("api/mobile/v1/settings/pulse-kinds")
    }

    func updatePulseKindSettings(_ changes: [String: Bool]) async throws -> PulseKindSettings {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/settings/pulse-kinds"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["changes": changes])
        return try await perform(request, as: PulseKindSettings.self)
    }

    func proactiveHealth() async throws -> NoticingHealth {
        try await get("api/mobile/v1/proactive-health")
    }

    func today() async throws -> TodayResponse {
        try await get("api/mobile/v1/today")
    }

    func overview() async throws -> OverviewResponse {
        try await get("api/mobile/v1/overview")
    }

    func documentsPage(cursor: String, limit: Int = 50) async throws -> DocumentsOverview {
        guard (1...100).contains(limit) else { throw APIError.invalidResponse }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/documents"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            URLQueryItem(name: "cursor", value: cursor),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        guard let url = components?.url else { throw APIError.invalidResponse }
        return try await perform(makeRequest(url: url), as: DocumentsOverview.self)
    }

    func activity(archived: Bool, query: String = "", filter: String = "all", cursor: String? = nil) async throws -> ActivityList {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "archived", value: archived ? "true" : "false"),
                                  .init(name: "q", value: query), .init(name: "filter", value: filter)]
        if let cursor { components?.queryItems?.append(.init(name: "cursor", value: cursor)) }
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: ActivityList.self)
    }

    func securityReviews() async throws -> [SecurityReviewItem] {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/security-reviews"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "limit", value: "50")]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        var request = makeRequest(url: url)
        request.timeoutInterval = 12

        let data: Data
        let response: URLResponse
        do {
            // This bounded review read is intentionally a single attempt. A
            // refresh after an uncertain decision is explicit and must not
            // silently turn into a retry loop on a failed connection.
            (data, response) = try await securityReviewData(for: request)
        } catch let error as URLError {
            throw APIError.transport(error)
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        try await validate(http, data: data)
        do {
            let result = try JSONDecoder().decode(SecurityReviewList.self, from: data)
            let ids = Set(result.items.map(\.incidentId))
            guard result.items.count <= 50, ids.count == result.items.count,
                  result.items.allSatisfy(\.isValid) else { throw APIError.invalidResponse }
            return result.items
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.decodeFailure(error, as: SecurityReviewList.self)
        }
    }

    func decideSecurityReview(
        incidentId: String,
        expectedRevision: Int,
        disposition: SecurityReviewDisposition
    ) async -> SecurityReviewDecisionResult {
        guard SecurityReviewItem.hasValidIdentifier(incidentId), expectedRevision > 0,
              disposition == .expected || disposition == .dismissed else { return .uncertain }
        let reason = disposition == .expected
            ? "Owner marked this activity as expected."
            : "Owner dismissed this notice."
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/security-reviews/\(incidentId)")
        )
        request.timeoutInterval = 12
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        do {
            request.httpBody = try JSONEncoder().encode(
                SecurityReviewDecisionBody(
                    expectedRevision: expectedRevision,
                    disposition: disposition,
                    reason: reason
                )
            )
            let (data, response) = try await securityReviewData(for: request)
            guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
            try await validate(http, data: data)
            let result = try JSONDecoder().decode(OkPayload.self, from: data)
            return result.ok ? .saved : .uncertain
        } catch let APIError.server(status: 409, _) {
            return .stale
        } catch {
            return .uncertain
        }
    }

    func activityStatus(id: String) async throws -> ActivityStatusResponse {
        try await get("api/mobile/v1/activity/\(id)")
    }

    func ownerMemoryCorrectionSnapshot(memoryID: String) async throws -> OwnerMemoryCorrectionSnapshot {
        guard Self.isCorrectionIdentifier(memoryID) else { throw APIError.invalidResponse }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(memoryID)/snapshot"))
        request.httpMethod = "GET"
        let data = try await ownerMemoryCorrectionData(for: request)
        do {
            let snapshot = try JSONDecoder().decode(OwnerMemoryCorrectionSnapshot.self, from: data)
            guard snapshot.memoryId == memoryID else { throw APIError.invalidResponse }
            return snapshot
        } catch let error as APIError { throw error }
        catch { throw APIError.decodeFailure(error, as: OwnerMemoryCorrectionSnapshot.self) }
    }

    func authorizeOwnerMemoryCorrection(
        memoryID: String,
        expectedContentHash: String,
        expectedMemoryRevision: String,
        content: String
    ) async throws -> OwnerMemoryCorrectionAuthorization {
        guard Self.isCorrectionIdentifier(memoryID),
              expectedContentHash.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              expectedMemoryRevision.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              (3...4_000).contains(OwnerMemoryCorrectionApplyRequest.trimmedServerContent(content).utf16.count) else {
            throw APIError.invalidResponse
        }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(memoryID)/correction/authorize"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        let exactAuthorizedContent = OwnerMemoryCorrectionApplyRequest.trimmedServerContent(content)
        request.httpBody = try JSONEncoder().encode(OwnerMemoryCorrectionAuthorizationRequest(
            expectedContentHash: expectedContentHash,
            expectedMemoryRevision: expectedMemoryRevision,
            content: exactAuthorizedContent
        ))
        let data = try await ownerMemoryCorrectionData(for: request)
        do {
            let response = try JSONDecoder().decode(OwnerMemoryCorrectionAuthorizationResponse.self, from: data)
            guard Self.isCorrectionIdentifier(response.operationId) else { throw APIError.invalidResponse }
            let applyRequest = OwnerMemoryCorrectionApplyRequest(
                memoryId: memoryID, operationId: response.operationId,
                expectedContentHash: expectedContentHash,
                expectedMemoryRevision: expectedMemoryRevision,
                content: exactAuthorizedContent
            )
            let authorization = OwnerMemoryCorrectionAuthorization(
                response: response, expectedContentHash: expectedContentHash,
                expectedMemoryRevision: expectedMemoryRevision, content: exactAuthorizedContent
            )
            guard authorization.version == 1, authorization.intent == "authorized",
                  authorization.command == "correct_owner_memory", authorization.memoryId == memoryID,
                  Self.isCorrectionIdentifier(authorization.operationId),
                  authorization.handleBinds(
                    memoryId: memoryID, operationId: authorization.operationId,
                    contentHash: expectedContentHash, memoryRevision: expectedMemoryRevision,
                    requestHash: applyRequest.canonicalRequestHash
                  ) else {
                throw APIError.invalidResponse
            }
            return authorization
        } catch let error as APIError { throw error }
        catch { throw APIError.decodeFailure(error, as: OwnerMemoryCorrectionAuthorization.self) }
    }

    func makeOwnerMemoryCorrectionOperation(
        memoryID: String,
        authorization: OwnerMemoryCorrectionAuthorization
    ) throws -> OwnerMemoryCorrectionOperation {
        let operation = OwnerMemoryCorrectionOperation(
            memoryId: memoryID,
            authorization: authorization,
            request: OwnerMemoryCorrectionApplyRequest(
                memoryId: memoryID, operationId: authorization.operationId,
                expectedContentHash: authorization.expectedContentHash,
                expectedMemoryRevision: authorization.expectedMemoryRevision,
                content: authorization.content
            ),
            requestHash: authorization.requestHash
        )
        guard operation.isBoundToServerAuthorization else { throw APIError.invalidResponse }
        return operation
    }

    func applyOwnerMemoryCorrection(_ operation: OwnerMemoryCorrectionOperation) async -> OwnerMemoryCorrectionApplyResult {
        guard operation.isBoundToServerAuthorization else { return .uncertain(operation) }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(operation.memoryId)/correction/\(operation.authorization.operationId)/apply"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(operation.authorization.authorization, forHTTPHeaderField: "x-owner-memory-correction-authorization")
        do {
            request.httpBody = try JSONEncoder().encode(operation.request)
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return .uncertain(operation) }
            let reply = try JSONDecoder().decode(OwnerMemoryCorrectionReply.self, from: data)
            guard reply.validatedKind(httpStatus: http.statusCode, operation: operation) != nil else {
                return .uncertain(operation)
            }
            return .replied(reply)
        } catch is CancellationError { return .cancelled(operation) }
        catch let error as URLError where error.code == .cancelled { return .cancelled(operation) }
        catch let APIError.transport(error) where error.code == .cancelled { return .cancelled(operation) }
        catch { return .uncertain(operation) }
    }

    /// Explicit read of the original operation. This never submits or replays it.
    func ownerMemoryCorrectionStatus(_ operation: OwnerMemoryCorrectionOperation) async throws -> OwnerMemoryCorrectionReply {
        guard operation.isBoundToServerAuthorization else { throw APIError.invalidResponse }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(operation.memoryId)/correction/\(operation.authorization.operationId)/status"))
        request.httpMethod = "GET"
        request.setValue(operation.authorization.authorization, forHTTPHeaderField: "x-owner-memory-correction-authorization")
        let (data, http) = try await ownerMemoryCorrectionResponse(for: request)
        if !(200..<300).contains(http.statusCode) && ![409, 422, 503].contains(http.statusCode) {
            try await validate(http, data: data)
        }
        do {
            let reply = try JSONDecoder().decode(OwnerMemoryCorrectionReply.self, from: data)
            guard reply.validatedKind(httpStatus: http.statusCode, operation: operation) != nil else {
                throw APIError.invalidResponse
            }
            return reply
        } catch let error as APIError { throw error }
        catch { throw APIError.decodeFailure(error, as: OwnerMemoryCorrectionReply.self) }
    }

    /// Single-attempt transport for this protocol: in particular, an apply
    /// transport loss must remain uncertain and must never trigger a replay.
    private func ownerMemoryCorrectionData(for request: URLRequest) async throws -> Data {
        let (data, http) = try await ownerMemoryCorrectionResponse(for: request)
        try await validate(http, data: data)
        return data
    }

    private func ownerMemoryCorrectionResponse(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
            return (data, http)
        } catch let error as APIError { throw error }
        catch let error as URLError { throw APIError.transport(error) }
    }

    func checklistCorrectionProjection(taskID: String) async throws -> ChecklistCorrectionProjection {
        guard Self.isCorrectionIdentifier(taskID) else { throw APIError.invalidResponse }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(taskID)"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "checklistCorrection", value: "1")]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        var request = makeRequest(url: url)
        request.timeoutInterval = 12
        let (data, response) = try await checklistCorrectionData(for: request, timeout: .seconds(12))
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        try await validate(http, data: data)
        guard let projection = try? JSONDecoder().decode(ChecklistCorrectionProjection.self, from: data) else {
            throw APIError.invalidResponse
        }
        guard projection.isValid(for: taskID) else { throw APIError.invalidResponse }
        return projection
    }

    /// Makes exactly one correction POST and, only if its outcome is ambiguous,
    /// one exact audit GET within a single twelve-second wall-clock budget.
    func correctChecklistItem(
        taskID: String,
        itemID: String,
        expectedRevision: Int,
        ownerMessageID: String,
        replacementLabel: String,
        totalDeadline: Duration = .seconds(12),
        postDeadline: Duration = .seconds(9)
    ) async -> ChecklistCorrectionSubmission {
        let label = replacementLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isCorrectionIdentifier(taskID),
              Self.isCorrectionIdentifier(ownerMessageID),
              !itemID.isEmpty, itemID.utf16.count <= 128,
              (0..<12).contains(expectedRevision),
              label == replacementLabel, (3...500).contains(label.utf16.count) else {
            return .rejected
        }
        let body = ChecklistCorrectionBody(
            itemId: itemID,
            expectedRevision: expectedRevision,
            ownerMessageId: ownerMessageID,
            replacementLabel: label
        )
        var post = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(taskID)")
        )
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "content-type")
        do {
            post.httpBody = try JSONEncoder().encode(body)
        } catch {
            return .rejected
        }

        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: totalDeadline)
        let postBudget = min(postDeadline, deadline - clock.now)
        do {
            let (data, response) = try await checklistCorrectionData(for: post, timeout: postBudget)
            guard let http = response as? HTTPURLResponse else {
                return await reconcileChecklistCorrection(body, taskID: taskID, deadline: deadline, clock: clock)
            }
            if (400..<500).contains(http.statusCode) { return .rejected }
            if (200..<300).contains(http.statusCode),
               let result = try? JSONDecoder().decode(ChecklistCorrectionPostResponse.self, from: data),
               result.confirms(body, taskID: taskID) {
                return .confirmed
            }
        } catch {
            if Task.isCancelled { return .uncertain }
        }
        return await reconcileChecklistCorrection(body, taskID: taskID, deadline: deadline, clock: clock)
    }

    func checkChecklistCorrection(
        taskID: String,
        itemID: String,
        expectedRevision: Int,
        ownerMessageID: String,
        replacementLabel: String
    ) async -> ChecklistCorrectionSubmission {
        let label = replacementLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isCorrectionIdentifier(taskID),
              Self.isCorrectionIdentifier(ownerMessageID),
              !itemID.isEmpty, itemID.utf16.count <= 128,
              (0..<12).contains(expectedRevision),
              label == replacementLabel, (3...500).contains(label.utf16.count) else {
            return .rejected
        }
        let body = ChecklistCorrectionBody(
            itemId: itemID,
            expectedRevision: expectedRevision,
            ownerMessageId: ownerMessageID,
            replacementLabel: label
        )
        return await reconcileChecklistCorrection(
            body,
            taskID: taskID,
            deadline: ContinuousClock.now.advanced(by: .seconds(12)),
            clock: ContinuousClock()
        )
    }

    /// Makes one selected-item cancellation POST, followed by at most one exact
    /// owner-message audit read when the POST result is ambiguous.
    func cancelChecklistItem(
        taskID: String,
        itemID: String,
        expectedRevision: Int,
        expectedCancellationRevision: Int,
        ownerMessageID: String,
        itemLabel: String,
        totalDeadline: Duration = .seconds(12),
        postDeadline: Duration = .seconds(9)
    ) async -> ChecklistCorrectionSubmission {
        guard Self.isCorrectionIdentifier(taskID),
              Self.isCorrectionIdentifier(ownerMessageID),
              !itemID.isEmpty, itemID.utf16.count <= 128,
              !itemLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              itemLabel.utf16.count <= 500,
              (0...12).contains(expectedRevision),
              (0..<12).contains(expectedCancellationRevision) else { return .rejected }
        let body = ChecklistCancellationBody(
            itemId: itemID,
            expectedRevision: expectedRevision,
            expectedCancellationRevision: expectedCancellationRevision,
            ownerMessageId: ownerMessageID
        )
        var post = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(taskID)")
        )
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "content-type")
        do {
            post.httpBody = try JSONEncoder().encode(body)
        } catch {
            return .rejected
        }

        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: totalDeadline)
        let postBudget = min(postDeadline, deadline - clock.now)
        do {
            let (data, response) = try await checklistCorrectionData(for: post, timeout: postBudget)
            guard let http = response as? HTTPURLResponse else {
                return await reconcileChecklistCancellation(body, taskID: taskID, itemLabel: itemLabel, deadline: deadline, clock: clock)
            }
            if (400..<500).contains(http.statusCode) { return .rejected }
            if (200..<300).contains(http.statusCode),
               let result = try? JSONDecoder().decode(ChecklistCancellationPostResponse.self, from: data),
               result.confirms(body, taskID: taskID) {
                return .confirmed
            }
        } catch {
            if Task.isCancelled { return .uncertain }
        }
        return await reconcileChecklistCancellation(body, taskID: taskID, itemLabel: itemLabel, deadline: deadline, clock: clock)
    }

    func checkChecklistCancellation(
        taskID: String,
        itemID: String,
        expectedRevision: Int,
        expectedCancellationRevision: Int,
        ownerMessageID: String,
        itemLabel: String
    ) async -> ChecklistCorrectionSubmission {
        guard Self.isCorrectionIdentifier(taskID),
              Self.isCorrectionIdentifier(ownerMessageID),
              !itemID.isEmpty, itemID.utf16.count <= 128,
              !itemLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              itemLabel.utf16.count <= 500,
              (0...12).contains(expectedRevision),
              (0..<12).contains(expectedCancellationRevision) else { return .rejected }
        let body = ChecklistCancellationBody(
            itemId: itemID,
            expectedRevision: expectedRevision,
            expectedCancellationRevision: expectedCancellationRevision,
            ownerMessageId: ownerMessageID
        )
        return await reconcileChecklistCancellation(
            body,
            taskID: taskID,
            itemLabel: itemLabel,
            deadline: ContinuousClock.now.advanced(by: .seconds(12)),
            clock: ContinuousClock()
        )
    }

    private func reconcileChecklistCancellation(
        _ body: ChecklistCancellationBody,
        taskID: String,
        itemLabel: String,
        deadline: ContinuousClock.Instant,
        clock: ContinuousClock
    ) async -> ChecklistCorrectionSubmission {
        guard !Task.isCancelled else { return .uncertain }
        let remaining = deadline - clock.now
        guard remaining > .zero else { return .uncertain }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(taskID)"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "cancellationOwnerMessageId", value: body.ownerMessageId)]
        guard let url = components?.url else { return .uncertain }
        var request = makeRequest(url: url)
        request.timeoutInterval = 12
        do {
            let (data, response) = try await checklistCorrectionData(for: request, timeout: remaining)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let result = try? JSONDecoder().decode(ChecklistCancellationReconciliation.self, from: data)
            else { return .uncertain }
            return result.confirms(body, taskID: taskID, itemLabel: itemLabel) ? .confirmed : .uncertain
        } catch {
            return .uncertain
        }
    }

    private func reconcileChecklistCorrection(
        _ body: ChecklistCorrectionBody,
        taskID: String,
        deadline: ContinuousClock.Instant,
        clock: ContinuousClock
    ) async -> ChecklistCorrectionSubmission {
        guard !Task.isCancelled else { return .uncertain }
        let remaining = deadline - clock.now
        guard remaining > .zero else { return .uncertain }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(taskID)"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "correctionOwnerMessageId", value: body.ownerMessageId)]
        guard let url = components?.url else { return .uncertain }
        var request = makeRequest(url: url)
        request.timeoutInterval = 12
        do {
            let (data, response) = try await checklistCorrectionData(for: request, timeout: remaining)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let result = try? JSONDecoder().decode(ChecklistCorrectionReconciliation.self, from: data)
            else { return .uncertain }
            return result.confirms(body, taskID: taskID) ? .confirmed : .uncertain
        } catch {
            return .uncertain
        }
    }

    private func checklistCorrectionData(
        for request: URLRequest,
        timeout: Duration
    ) async throws -> (Data, URLResponse) {
        guard timeout > .zero else { throw ChecklistCorrectionDeadlineExceeded() }
        return try await withThrowingTaskGroup(of: (Data, URLResponse).self) { group in
            group.addTask { try await self.session.data(for: request) }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw ChecklistCorrectionDeadlineExceeded()
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw APIError.invalidResponse }
            return result
        }
    }

    private static func isCorrectionIdentifier(_ value: String) -> Bool {
        value.utf8.count == 36 && UUID(uuidString: value) != nil
    }

    func estimatedCostOverview() async throws -> EstimatedCostOverviewResponse {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/chat/estimated-cost/overview")
        let envelope = try await perform(makeRequest(url: url), as: EstimatedCostOverviewResponse.self)
        guard envelope.isValid else { throw APIError.invalidResponse }
        return envelope
    }

    func estimatedCostQuote(operationID: String) async throws -> EstimatedCostQuoteResponse {
        var components = URLComponents(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/estimated-cost/quote"), resolvingAgainstBaseURL: false)
        components?.queryItems = [.init(name: "operationId", value: operationID)]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        let envelope = try await perform(makeRequest(url: url), as: EstimatedCostQuoteResponse.self)
        guard envelope.ok, let projection = envelope.request, projection.isValid(for: operationID) else { throw APIError.invalidResponse }
        return envelope
    }

    func requestEstimatedCostQuote(operationID: String, quoteRequestID: String) async throws -> EstimatedCostQuoteResponse {
        struct Body: Encodable { let operationId: String; let quoteRequestId: String }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/estimated-cost/quote"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(Body(operationId: operationID, quoteRequestId: quoteRequestID))
        let envelope = try await perform(request, as: EstimatedCostQuoteResponse.self)
        guard envelope.ok, let projection = envelope.request, projection.isValid(for: operationID) else { throw APIError.invalidResponse }
        return envelope
    }

    func decideEstimatedCost(_ decision: EstimatedCostDecision) async throws -> EstimatedCostDecisionReceipt {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/estimated-cost/decision"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(decision)
        return try await estimatedCostReceipt(request, decision: decision)
    }

    func estimatedCostDecisionReceipt(_ decision: EstimatedCostDecision) async throws -> EstimatedCostDecisionReceipt {
        var components = URLComponents(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/estimated-cost/decision"), resolvingAgainstBaseURL: false)
        components?.queryItems = [.init(name: "operationId", value: decision.operationId), .init(name: "decisionId", value: decision.decisionId)]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await estimatedCostReceipt(makeRequest(url: url), decision: decision)
    }

    private func estimatedCostReceipt(_ request: URLRequest, decision: EstimatedCostDecision) async throws -> EstimatedCostDecisionReceipt {
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        if (200..<300).contains(http.statusCode) || http.statusCode == 409 {
            if let envelope = try? JSONDecoder().decode(EstimatedCostDecisionResponse.self, from: data),
               envelope.ok, let receipt = envelope.receipt,
               receipt.operationId == decision.operationId, receipt.decisionId == decision.decisionId,
               receipt.quoteId == decision.quoteId,
               ((200..<300).contains(http.statusCode) || receipt.status == "stale") { return receipt }
        }
        try await validate(http, data: data)
        throw APIError.invalidResponse
    }

    func updateActivity(id: String, action: String, budgetUsdLimit: Double? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/activity/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            ActivityActionBody(action: action, budgetUsdLimit: budgetUsdLimit)
        )
        _ = try await perform(request, as: OkPayload.self)
    }

    func archiveOldActivity(
        operationId: String? = nil, staleAttention: Bool = false
    ) async throws -> ArchiveOldActivityProgress {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/activity"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body = ["action": staleAttention ? "clear-stale-attention" : "archive-old"]
        if let operationId { body["operationId"] = operationId }
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request, as: ArchiveOldActivityProgress.self)
    }

    func createGoal(_ goal: GoalMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/goals"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(goal)
        _ = try await perform(request, as: GoalCreateReceipt.self)
    }

    func goals(archived: Bool) async throws -> GoalsDashboard {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/goals"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "archived", value: archived ? "true" : "false")]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: GoalsDashboard.self)
    }

    func updateGoal(id: String, goal: GoalMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/goals/\(id)")
        )
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(goal)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateGoal(id: String, action: String, status: String? = nil, enabled: Bool? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/goals/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            GoalActionBody(action: action, status: status, enabled: enabled)
        )
        _ = try await perform(request, as: OkPayload.self)
    }

    func archiveInactiveGoals() async throws {
        try await postCollectionAction(path: "goals", action: "archive-inactive")
    }

    func createChat() async throws -> ChatCreateReceipt {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/chats"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": "create"])
        return try await perform(request, as: ChatCreateReceipt.self)
    }

    func archiveInactiveChats() async throws {
        try await postCollectionAction(path: "chats", action: "archive-inactive")
    }

    func conversation(
        id: String,
        notificationMessageID: String? = nil,
        notificationMessageKind: SavedNotificationMessageKind? = nil,
        notificationOwnerID: String? = nil,
        commitmentOccurrence: CommitmentNotificationOccurrence? = nil,
        shipmentCardID: String? = nil
    ) async throws -> ConversationView {
        let path = "api/mobile/v1/chats/\(id)"
        guard let notificationMessageID else { return try await get(path) }
        var query = [URLQueryItem(name: "messageId", value: notificationMessageID)]
        if let notificationMessageKind {
            query.append(URLQueryItem(name: "messageKind", value: notificationMessageKind.rawValue))
            query.append(URLQueryItem(name: "agentId", value: notificationOwnerID))
        } else if let commitmentOccurrence {
            query.append(URLQueryItem(name: "commitmentId", value: commitmentOccurrence.id))
            query.append(URLQueryItem(name: "commitmentDueAt", value: commitmentOccurrence.dueAt))
        } else if let shipmentCardID {
            query.append(URLQueryItem(name: "shipmentCardId", value: shipmentCardID))
        }
        let url = configuration.baseURL.appending(path: path).appending(queryItems: query)
        return try await perform(makeRequest(url: url), as: ConversationView.self)
    }

    func decidePulseMailObligation(agentID: String, conversationID: String, messageID: String, expectedVersion: Int, snooze: Bool) async throws -> String? {
        struct ResolutionBody: Encodable {
            let decision: String
            let agentId: String
            let conversationId: String
            let messageId: String
            let expectedVersion: Int
        }
        struct ResolutionReceipt: Decodable {
            let status: String
            let version: Int
            let snoozedUntil: String?
        }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/email-obligations"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(ResolutionBody(
            decision: snooze ? "snooze-notification" : "resolve-notification",
            agentId: agentID, conversationId: conversationID, messageId: messageID, expectedVersion: expectedVersion
        ))
        let receipt = try await perform(request, as: ResolutionReceipt.self)
        guard receipt.status == (snooze ? "snoozed" : "resolved"), receipt.version == expectedVersion + 1,
              !snooze || receipt.snoozedUntil != nil else {
            throw APIError.invalidResponse
        }
        return receipt.snoozedUntil
    }

    func savedSecurityCard(conversationId: String, messageId: String, cardId: String,
                           apply: Bool) async throws -> SavedSecurityCardState? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/chat/security-card")
            .appending(queryItems: [
                URLQueryItem(name: "conversationId", value: conversationId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId)
            ])
        var request = makeRequest(url: endpoint)
        if apply {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = Data("{}".utf8)
        }
        do {
            return try await perform(request, as: SavedSecurityCardState.self)
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    func pulseCardRating(conversationId: String, messageId: String, cardId: String,
                         choice: PulseCardRatingChoice?) async throws -> PulseCardRatingReadback? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/chat/pulse-rating")
            .appending(queryItems: [
                URLQueryItem(name: "conversationId", value: conversationId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId)
            ])
        var request = makeRequest(url: endpoint)
        if let choice {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(choice)
        }
        do {
            return try await perform(request, as: PulseCardRatingReadback.self)
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    func savedCommitmentCard(conversationId: String, messageId: String, cardId: String,
                             action: CommitmentReminderDecision.Action?) async throws -> SavedCommitmentCardState? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/chat/commitment-card")
            .appending(queryItems: [
                URLQueryItem(name: "conversationId", value: conversationId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId)
            ])
        var request = makeRequest(url: endpoint)
        if let action {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            let body: [String: String] = action == .snooze ? ["action": "snooze"] : [:]
            request.httpBody = try JSONEncoder().encode(body)
        }
        do {
            return try await perform(request, as: SavedCommitmentCardState.self)
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    func savedReminderOccurrence(
        conversationId: String, messageId: String, cardId: String,
        decision: SavedReminderOccurrenceReadback.Decision?
    ) async throws -> SavedReminderOccurrenceReadback? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/chat/reminder-occurrence")
            .appending(queryItems: [
                URLQueryItem(name: "conversationId", value: conversationId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId),
            ])
        var request = makeRequest(url: endpoint)
        if let decision {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(["decision": decision.rawValue])
        }
        do {
            return try await perform(request, as: SavedReminderOccurrenceReadback.self)
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    struct ReminderOccurrenceReceipt: Decodable, Sendable {
        let decision: ReminderOccurrenceNotificationChoice.Decision
        let operationId: String
        let wakeAt: String?
    }

    func reminderOccurrenceDecision(
        _ choice: ReminderOccurrenceNotificationChoice, apply: Bool
    ) async throws -> ReminderOccurrenceReceipt? {
        var query = [
            URLQueryItem(name: "conversationId", value: choice.conversationID),
            URLQueryItem(name: "messageId", value: choice.messageID),
        ]
        if !apply { query.append(URLQueryItem(name: "operationId", value: choice.operationID)) }
        let url = configuration.baseURL.appending(path: "api/mobile/v1/chat/reminder-occurrence")
            .appending(queryItems: query)
        var request = makeRequest(url: url)
        if apply {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode([
                "decision": choice.decision.rawValue, "operationId": choice.operationID,
            ])
        }
        do {
            let receipt = try await perform(request, as: ReminderOccurrenceReceipt.self)
            guard receipt.operationId == choice.operationID, receipt.decision == choice.decision,
                  (receipt.wakeAt != nil) == (choice.decision == .snooze) else { throw APIError.invalidResponse }
            return receipt
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    func deliveryNotice(conversationId: String, messageId: String, cardId: String,
                        choice: DeliveryNoticeChoice?) async throws -> DeliveryNoticeState? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/chat/delivery-notice")
            .appending(queryItems: [
                URLQueryItem(name: "conversationId", value: conversationId),
                URLQueryItem(name: "messageId", value: messageId),
                URLQueryItem(name: "cardId", value: cardId)
            ])
        var request = makeRequest(url: endpoint)
        if let choice {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(choice)
        }
        do {
            return try await perform(request, as: DeliveryNoticeState.self)
        } catch APIError.server(status: 404, message: _) {
            return nil
        }
    }

    func updateChat(id: String, action: String, modelId: String? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/chats/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(ChatActionBody(action: action, modelId: modelId))
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Take one message out of the log, or put it back. The message is kept
    /// server-side and only skipped on read, so this is recoverable and the
    /// same decision reaches every surface the owner reads the thread on.
    func setMessageHidden(conversationId: String, messageId: String, hidden: Bool) async throws {
        var request = makeRequest(
            url: configuration.baseURL
                .appending(path: "api/mobile/v1/chats/\(conversationId)/messages/\(messageId)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": hidden ? "hide" : "unhide"])
        _ = try await perform(request, as: OkPayload.self)
    }

    func setRecallSourceSuppressed(
        surfaceKey: String,
        sourceRevision: String,
        suppressed: Bool
    ) async throws {
        guard Self.isDigest(surfaceKey), Self.isDigest(sourceRevision) else {
            throw APIError.invalidResponse
        }
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/recall/sources/\(surfaceKey)")
        )
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            RecallSourceMutationBody(suppressed: suppressed, expectedSourceRevision: sourceRevision)
        )
        let response = try await perform(request, as: RecallSourceMutationResponse.self)
        guard response.ok, response.version > 0 else { throw APIError.invalidResponse }
    }

    func recallSourceSuppressed(surfaceKey: String, sourceRevision: String) async throws -> Bool {
        guard Self.isDigest(surfaceKey), Self.isDigest(sourceRevision) else { throw APIError.invalidResponse }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/recall/sources/\(surfaceKey)"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "sourceRevision", value: sourceRevision)]
        guard let url = components?.url else { throw APIError.invalidResponse }
        let response: RecallSourceStateResponse = try await perform(makeRequest(url: url), as: RecallSourceStateResponse.self)
        return response.suppressed
    }

    private static func isDigest(_ value: String) -> Bool {
        value.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    func workspace() async throws -> WorkspaceResponse {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/workspace"))
        request.setValue("1", forHTTPHeaderField: "x-assistant-workspace-sections")
        request.setValue("1", forHTTPHeaderField: "x-assistant-billing-amounts")
        return try await perform(request, as: WorkspaceResponse.self)
    }

    func workspacePage<Item: Codable & Sendable>(
        section: WorkspacePageSection,
        cursor: String,
        archived: Bool = false,
        limit: Int = 50
    ) async throws -> WorkspaceSectionPage<Item> {
        guard (1...100).contains(limit) else { throw APIError.invalidResponse }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/workspace/sections/\(section.rawValue)"),
            resolvingAgainstBaseURL: false
        )
        var queryItems = [URLQueryItem(name: "cursor", value: cursor), URLQueryItem(name: "limit", value: String(limit))]
        if section == .chats {
            queryItems.append(URLQueryItem(name: "archived", value: archived ? "true" : "false"))
        }
        components?.queryItems = queryItems
        guard let url = components?.url else { throw APIError.invalidResponse }
        return try await perform(makeRequest(url: url), as: WorkspaceSectionPage<Item>.self)
    }

    func cards() async throws -> SavedCardsResponse {
        try await get("api/mobile/v1/cards")
    }

    func savedNotificationCard(id: String) async throws -> SavedCardRecord {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/cards").appending(queryItems: [
            URLQueryItem(name: "cardId", value: id),
        ])
        let response = try await perform(makeRequest(url: url), as: SavedCardsResponse.self)
        guard response.cards.count == 1, let card = response.cards.first,
              card.id.lowercased() == id, card.status == "active" else { throw APIError.invalidResponse }
        return card
    }

    func refreshCard(
        id: String,
        expectedRevisionId: String?,
        operationId: String
    ) async throws -> CardRefreshResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/cards/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body = ["action": "refresh", "operationId": operationId]
        if let expectedRevisionId, !expectedRevisionId.isEmpty {
            body["expectedRevisionId"] = expectedRevisionId
        }
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request, as: CardRefreshResult.self)
    }

    /// Live scores for a scoreboard card: `leagues` is `mlb:401,402;nfl:77`.
    func liveScoreboard(leagues: String) async throws -> LiveScoresPayload {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/live/scoreboard"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "leagues", value: leagues)]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: LiveScoresPayload.self)
    }

    func situationPacks() async throws -> SituationOverview {
        try await get("api/mobile/v1/packs")
    }

    func changeSituationPack(_ command: SituationCommand) async throws -> SituationCommandResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/packs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(command)
        return try await perform(request, as: SituationCommandResult.self)
    }

    func dismissCard(id: String, expectedRevisionId: String? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/cards/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body = ["action": "dismiss"]
        if let expectedRevisionId { body["expectedRevisionId"] = expectedRevisionId }
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    func knowledge(query: String = "", kind: String = "", page: Int = 1) async throws -> KnowledgeOverview {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            .init(name: "q", value: query.isEmpty ? nil : query),
            .init(name: "kind", value: kind.isEmpty ? nil : kind),
            .init(name: "page", value: String(max(page, 1))),
        ]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: KnowledgeOverview.self)
    }

    /// Find-as-you-type over graph items: names and kinds only. An older
    /// server ignores `mode` and answers with the browse overview, which also
    /// carries `entities`, so this decodes either.
    func searchKnowledge(query: String) async throws -> [KnowledgeEntity] {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "mode", value: "search"), .init(name: "q", value: query)]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: KnowledgeSearchResponse.self).entities
    }

    func relationshipGraph(personID: String? = nil, entityID: String? = nil, query: String = "") async throws -> RelationshipGraphSnapshot {
        var components = URLComponents(url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/graph"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "person", value: personID), URLQueryItem(name: "entity", value: entityID), URLQueryItem(name: "q", value: query.isEmpty ? nil : query)].filter { $0.value != nil }
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: RelationshipGraphSnapshot.self)
    }

    func knowledgeItem(id: String) async throws -> KnowledgeOverview {
        try await get("api/mobile/v1/knowledge/\(id)")
    }

    func knowledgeRelation(id: String) async throws -> KnowledgeRelation {
        try await get("api/mobile/v1/knowledge/relations/\(id)")
    }

    func removeKnowledgeRelation(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/relations/\(id)")
        )
        request.httpMethod = "DELETE"
        let result = try await perform(request, as: OkPayload.self)
        guard result.ok else {
            throw APIError.server(status: 409, message: "The relationship could not be removed.")
        }
    }

    func knowledgeReview() async throws -> KnowledgeReviewInbox {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [.init(name: "mode", value: "review")]
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: KnowledgeReviewInbox.self)
    }

    func knowledgeCleanup() async throws -> KnowledgeCleanupResponse {
        try await get("api/mobile/v1/knowledge/cleanup")
    }

    func resolveKnowledgeCleanup(action: String, memoryId: String? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/cleanup")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body = ["action": action]
        if let memoryId { body["memoryId"] = memoryId }
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    func knowledgeSourceImpact(id: String) async throws -> KnowledgeSourceImpact {
        try await get("api/mobile/v1/knowledge/sources/\(id)")
    }

    func forgetKnowledgeSource(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/sources/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    @discardableResult
    func createKnowledgeConnection(_ mutation: KnowledgeConnectionMutation) async throws -> String {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(mutation)
        return try await perform(request, as: KnowledgeConnectionSavedPayload.self).relationId
    }

    func reviewKnowledgeRelation(id: String, approve: Bool) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/relations/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": approve ? "confirm" : "reject"])
        _ = try await perform(request, as: OkPayload.self)
    }

    func correctKnowledgeRelation(id: String, mutation: KnowledgeConnectionMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/relations/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            KnowledgeCorrectionMutation(
                action: "correct",
                subjectLabel: mutation.subjectLabel,
                subjectKind: mutation.subjectKind,
                subjectId: mutation.subjectId,
                predicate: mutation.predicate,
                objectLabel: mutation.objectLabel,
                objectKind: mutation.objectKind,
                objectId: mutation.objectId,
                note: mutation.note
            )
        )
        _ = try await perform(request, as: KnowledgeConnectionSavedPayload.self)
    }

    func updateKnowledgeItem(id: String, action: String, value: String) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/\(id)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        let body: [String: String] = action == "rename"
            ? ["action": action, "label": value]
            : ["action": action, "kind": value]
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    func mergeKnowledgeItem(id: String, targetId: String) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/knowledge/\(id)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": "merge", "targetId": targetId])
        _ = try await perform(request, as: OkPayload.self)
    }

    func uploadDocument(data: Data, name: String, title: String, mime: String) async throws {
        let boundary = "AssistantBoundary-\(UUID().uuidString)"
        var body = Data()
        func append(_ text: String) { body.append(Data(text.utf8)) }
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"title\"\r\n\r\n")
        append("\(title)\r\n")
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"file\"; filename=\"\(name)\"\r\n")
        append("Content-Type: \(mime)\r\n\r\n")
        body.append(data)
        append("\r\n--\(boundary)--\r\n")

        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/documents")
        )
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "content-type")
        request.httpBody = body
        _ = try await perform(request, as: OkPayload.self)
    }

    func deleteDocument(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/documents/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func uploadImport(
        data: Data,
        name: String,
        source: String,
        voice: Bool,
        register: String
    ) async throws {
        let boundary = "AssistantImportBoundary-\(UUID().uuidString)"
        var body = Data()
        func append(_ text: String) { body.append(Data(text.utf8)) }
        for (field, value) in [
            ("source", source),
            ("voice", voice ? "1" : "0"),
            ("register", register),
        ] {
            append("--\(boundary)\r\n")
            append("Content-Disposition: form-data; name=\"\(field)\"\r\n\r\n")
            append("\(value)\r\n")
        }
        append("--\(boundary)\r\n")
        append("Content-Disposition: form-data; name=\"file\"; filename=\"\(name)\"\r\n")
        append("Content-Type: text/plain\r\n\r\n")
        body.append(data)
        append("\r\n--\(boundary)--\r\n")

        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/imports")
        )
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "content-type")
        request.httpBody = body
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateImport(
        action: String,
        source: String,
        verdict: String? = nil,
        workspacePath: String? = nil
    ) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/imports"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            ImportActionBody(
                action: action,
                source: source,
                verdict: verdict,
                workspacePath: workspacePath
            )
        )
        _ = try await perform(request, as: OkPayload.self)
    }

    func createSkill(_ skill: SkillMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/skills"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(skill)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateSkill(id: String, skill: SkillMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/skills/\(id)")
        )
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(skill)
        _ = try await perform(request, as: OkPayload.self)
    }

    func setSkillDeprecated(id: String, deprecated: Bool) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/skills/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["deprecated": deprecated])
        _ = try await perform(request, as: OkPayload.self)
    }

    func deleteSkill(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/skills/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateCostLimits(_ limits: CostLimitsMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/costs"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(limits)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateAnomaly(id: String, action: String) async throws {
        try await postWorkspaceAction(path: "anomalies/\(id)", action: action)
    }

    func updateRepair(id: String, action: String) async throws {
        try await postWorkspaceAction(path: "repairs/\(id)", action: action)
    }

    func reportRepair(title: String, summary: String, sourceTaskId: String? = nil) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/repairs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var payload = ["title": title, "summary": summary]
        if let sourceTaskId { payload["sourceTaskId"] = sourceTaskId }
        request.httpBody = try JSONEncoder().encode(payload)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateImprovement(id: String, action: String) async throws -> ImprovementDecisionResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/improvements/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": action])
        return try await perform(request, as: ImprovementDecisionResult.self)
    }

    func updateSettings(_ settings: AgentSettingsMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/settings"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(settings)
        _ = try await perform(request, as: OkPayload.self)
    }

    func setScheduleEnabled(id: String, enabled: Bool) async throws {
        try await setEnabled(path: "settings/schedules/\(id)", enabled: enabled)
    }

    func deleteReminder(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/settings/reminders/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func setPolicyEnabled(id: String, enabled: Bool) async throws {
        try await setEnabled(path: "settings/policies/\(id)", enabled: enabled)
    }

    func deletePolicy(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/settings/policies/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func mcpConnections() async throws -> McpConnectionsResponse {
        try await get("api/mobile/v1/mcp")
    }

    func mcpSignInOptions(id: String) async throws -> McpSignInOptionsResponse {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)/authorization"))
        request.timeoutInterval = 25
        return try await perform(request, as: McpSignInOptionsResponse.self)
    }

    func mcpOAuthStatus(id: String, verifyProvider: Bool = false) async throws -> McpOAuthStatus {
        let route = configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)/oauth")
        var components = URLComponents(url: route, resolvingAgainstBaseURL: false)
        if verifyProvider {
            components?.queryItems = [.init(name: "verify", value: "provider")]
        }
        guard let url = components?.url else { throw URLError(.badURL) }
        var request = makeRequest(url: url)
        if verifyProvider { request.timeoutInterval = 30 }
        return try await perform(request, as: McpOAuthStatus.self)
    }

    func startMcpOAuth(id: String) async throws -> McpOAuthStart {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)/oauth"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        return try await perform(request, as: McpOAuthStart.self)
    }

    func mcpOAuthFlow(id: String, flowId: String, cancel: Bool) async throws -> McpOAuthFlow {
        let route = configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)/oauth/flow")
        var components = URLComponents(url: route, resolvingAgainstBaseURL: false)
        components?.queryItems = [.init(name: "flowId", value: flowId)]
        guard let url = components?.url else { throw URLError(.badURL) }
        var request = makeRequest(url: url)
        request.httpMethod = cancel ? "DELETE" : "GET"
        return try await perform(request, as: McpOAuthFlow.self)
    }

    func disconnectMcpOAuth(id: String) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)/oauth"))
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: McpOAuthStatus.self)
    }

    func createMcpConnection(name: String, endpoint: String, bearerToken: String?) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/mcp"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body = ["name": name, "endpoint": endpoint]
        if let bearerToken, !bearerToken.isEmpty { body["bearerToken"] = bearerToken }
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: EmptyPayload.self)
    }

    func updateMcpConnection(id: String, action: String) async throws -> McpConnectionUpdateResponse {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": action])
        return try await perform(request, as: McpConnectionUpdateResponse.self)
    }

    func deleteMcpConnection(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/mcp/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func googleCalendarStatus(flowID: String? = nil) async throws -> GoogleCalendarStatus {
        var url = configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar")
        if let flowID {
            url = url.appending(path: "flow").appending(queryItems: [URLQueryItem(name: "flowId", value: flowID)])
        }
        return try await perform(makeRequest(url: url), as: GoogleCalendarStatus.self)
    }

    private var googleHouseholdCalendarURL: URL {
        configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar/household")
    }

    var householdCalendarSharingSettingsURL: URL? {
        var url = URLComponents(url: configuration.baseURL.appending(path: "settings"), resolvingAgainstBaseURL: false)
        url?.fragment = "household-calendar-sharing"
        return url?.url
    }

    private func googleHouseholdCalendarRequest(url: URL) -> URLRequest {
        var request = makeRequest(url: url)
        request.setValue("4", forHTTPHeaderField: "X-Assistant-Household-Calendar-Version")
        request.setValue("1", forHTTPHeaderField: "X-Assistant-On-Call-Rota-Version")
        return request
    }

    func googleHouseholdRoles() async throws -> GoogleHouseholdRolesSetup {
        let url = googleHouseholdCalendarURL.appending(queryItems: [URLQueryItem(name: "householdRoles", value: "1")])
        return try await perform(googleHouseholdCalendarRequest(url: url), as: GoogleHouseholdRolesSetup.self)
    }

    func saveGoogleHouseholdRole(_ input: GoogleHouseholdRoleSave) async throws -> GoogleHouseholdRolesSetup {
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: GoogleHouseholdRolesSetup.self)
    }

    func schoolRhythm(childId: String) async throws -> SchoolRhythmSetup {
        let url = googleHouseholdCalendarURL.appending(queryItems: [.init(name: "schoolChildId", value: childId)])
        return try await perform(googleHouseholdCalendarRequest(url: url), as: SchoolRhythmSetup.self)
    }

    func saveSchoolRhythm(_ input: SchoolRhythmSave) async throws -> SchoolRhythmSetup {
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: SchoolRhythmSetup.self)
    }

    func weeklyCare(childId: String, week: String) async throws -> WeeklyCareSetup {
        let url = googleHouseholdCalendarURL.appending(queryItems: [
            .init(name: "schoolChildId", value: childId), .init(name: "careWeek", value: week)
        ])
        return try await perform(googleHouseholdCalendarRequest(url: url), as: WeeklyCareSetup.self)
    }

    func saveWeeklyCare(_ input: WeeklyCareSave) async throws -> WeeklyCareSetup {
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: WeeklyCareSetup.self)
    }

    func googleHouseholdCalendar() async throws -> GoogleHouseholdCalendarSetup {
        try await perform(googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL), as: GoogleHouseholdCalendarSetup.self)
    }

    func saveGoogleOnCallCalendar(_ input: GoogleOnCallCalendarSave) async throws -> String {
        struct Receipt: Decodable { let revision: String }
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: Receipt.self).revision
    }

    func googleOnCallCalendar(week: DateInterval) async throws -> GoogleOnCallReadback {
        let url = googleHouseholdCalendarURL.appending(queryItems: [
            .init(name: "onCall", value: "1"),
            .init(name: "timeMin", value: week.start.ISO8601Format()),
            .init(name: "timeMax", value: week.end.ISO8601Format())
        ])
        return try await perform(googleHouseholdCalendarRequest(url: url), as: GoogleOnCallReadback.self)
    }

    func googleHouseholdCalendarSharing() async throws -> GoogleHouseholdCalendarSetup.ParticipantSharing? {
        struct SharingResponse: Decodable {
            let participantSharing: GoogleHouseholdCalendarSetup.ParticipantSharing?
        }
        let url = googleHouseholdCalendarURL.appending(queryItems: [.init(name: "sharing", value: "1")])
        return try await perform(googleHouseholdCalendarRequest(url: url), as: SharingResponse.self).participantSharing
    }

    func saveGoogleHouseholdCalendar(_ input: GoogleHouseholdCalendarSave) async throws -> GoogleHouseholdCalendarSetup {
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: GoogleHouseholdCalendarSetup.self)
    }

    func clearGoogleHouseholdCalendarBindings(_ input: GoogleHouseholdCalendarClearBindings) async throws -> GoogleHouseholdCalendarSetup {
        var request = googleHouseholdCalendarRequest(url: googleHouseholdCalendarURL)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: GoogleHouseholdCalendarSetup.self)
    }

    func googleHouseholdCalendarPreview(setup: GoogleHouseholdCalendarSetup, day: DateInterval) async throws -> GoogleHouseholdCalendarPreview {
        var query = [
            URLQueryItem(name: "connectionId", value: setup.connectionId),
            URLQueryItem(name: "timeMin", value: day.start.ISO8601Format()),
            URLQueryItem(name: "timeMax", value: day.end.ISO8601Format())
        ]
        if let revision = setup.revision {
            query.append(URLQueryItem(name: "revision", value: revision))
        }
        let url = googleHouseholdCalendarURL.appending(queryItems: query)
        return try await perform(googleHouseholdCalendarRequest(url: url), as: GoogleHouseholdCalendarPreview.self)
    }

    func connectGoogleCalendar() async throws -> GoogleCalendarConnectResponse {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar/connect"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        return try await perform(request, as: GoogleCalendarConnectResponse.self)
    }

    func upgradeGoogleCalendarWriteAccess() async throws -> GoogleCalendarConnectResponse {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar/connect"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["capability": "calendarWrite"])
        return try await perform(request, as: GoogleCalendarConnectResponse.self)
    }

    func cancelGoogleCalendarFlow(id: String) async throws {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar/flow")
            .appending(queryItems: [URLQueryItem(name: "flowId", value: id)])
        try await googleCalendarDelete(url)
    }

    func disconnectGoogleCalendar() async throws {
        try await googleCalendarDelete(configuration.baseURL.appending(path: "api/mobile/v1/connections/google-calendar"))
    }

    private func googleCalendarDelete(_ url: URL) async throws {
        var request = makeRequest(url: url)
        request.httpMethod = "DELETE"
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        try await validate(http, data: data)
    }

    func modelProviders() async throws -> ModelProviderSettings {
        try await get("api/mobile/v1/providers")
    }

    func connectModelProvider(_ input: ModelConnectionInput) async throws -> ProviderConnectResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/providers"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(input)
        return try await perform(request, as: ProviderConnectResult.self)
    }

    func testModelProvider(id: String) async throws -> ProviderTestResult {
        try await providerAction(id: id, body: ProviderActionBody(action: "test"), as: ProviderTestResult.self)
    }

    func setModelProviderEnabled(id: String, enabled: Bool) async throws {
        _ = try await providerAction(
            id: id,
            body: ProviderActionBody(action: enabled ? "enable" : "disable"),
            as: OkPayload.self
        )
    }

    func removeModelProvider(id: String) async throws {
        _ = try await providerAction(id: id, body: ProviderActionBody(action: "remove"), as: OkPayload.self)
    }

    func addProviderModel(
        connectionId: String,
        model: String,
        label: String?,
        inputPrice: String,
        outputPrice: String,
        thinking: Bool?
    ) async throws {
        _ = try await providerAction(
            id: connectionId,
            body: ProviderActionBody(
                action: "add_model",
                model: model,
                label: label,
                promptCostPerMTok: inputPrice,
                completionCostPerMTok: outputPrice,
                thinking: thinking
            ),
            as: EmptyPayload.self
        )
    }

    func chooseTextModels(main: String, fast: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/providers/choice")
        )
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["mainModel": main, "fastModel": fast])
        _ = try await perform(request, as: OkPayload.self)
    }

    func chooseVoiceModel(_ modelId: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/providers/choice")
        )
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["voiceModel": modelId])
        _ = try await perform(request, as: OkPayload.self)
    }

    func addVoicePreset(connectionId: String, model: String) async throws {
        _ = try await providerAction(
            id: connectionId,
            body: ProviderActionBody(action: "add_voice_preset", model: model),
            as: EmptyPayload.self
        )
    }

    func phoneCalls() async throws -> PhoneCallsResponse {
        try await get("api/mobile/v1/calls")
    }

    func phoneCall(id: String) async throws -> PhoneCallResponse {
        try await get("api/mobile/v1/calls/\(id)")
    }

    func answerCallCheckin(callId: String, checkinId: String, revision: Int, answer: String) async throws {
        try await callAction(callId: callId, body: [
            "action": "answer",
            "checkinId": checkinId,
            "revision": String(revision),
            "answer": answer,
        ])
    }

    func hangUpCall(callId: String) async throws {
        try await callAction(callId: callId, body: ["action": "hangup"])
    }

    private func callAction(callId: String, body: [String: String]) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/calls/\(callId)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    private func providerAction<T: Decodable>(
        id: String,
        body: ProviderActionBody,
        as type: T.Type
    ) async throws -> T {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/providers/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request, as: type)
    }

    func createMemory(_ memory: MemoryMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(memory)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateMemory(id: String, content: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(id)")
        )
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["content": content])
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateMemory(id: String, action: String, prominence: String? = nil) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        var body: [String: String] = ["action": action]
        if let prominence { body["prominence"] = prominence }
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateMemoryProfile(action: String) async throws {
        try await postWorkspaceAction(path: "memory/profile", action: action)
    }

    func memoryLibrary(_ query: MemoryLibraryQuery) async throws -> MemoryLibraryResponse {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/library"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = query.items
        guard let url = components?.url else { throw APIError.invalidServerURL }
        return try await perform(makeRequest(url: url), as: MemoryLibraryResponse.self)
    }

    func commitments() async throws -> CommitmentsResponse {
        try await get("api/mobile/v1/memory/commitments")
    }

    func commitmentReminderDecision(
        _ decision: CommitmentReminderDecision, apply: Bool
    ) async throws -> CommitmentReminderReceipt? {
        let endpoint = configuration.baseURL.appending(path: "api/mobile/v1/memory/commitments")
        let fields = decision.action == .snooze
            ? decision.fields.merging(["action": decision.action.rawValue]) { _, new in new } : decision.fields
        let url = apply ? endpoint : endpoint.appending(queryItems: fields.map {
            URLQueryItem(name: $0.key, value: $0.value)
        })
        var request = makeRequest(url: url)
        if apply {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(decision.fields.merging(["action": decision.action.rawValue]) { _, new in new })
        }
        do {
            let receipt = try await perform(request, as: CommitmentReminderReceipt.self)
            guard receipt.matches(decision) else { throw APIError.invalidResponse }
            return receipt
        } catch APIError.server(let status, _) where status == (apply ? 409 : 404) {
            return nil
        }
    }

    func personOpenItems(id: String) async throws -> PersonOpenItems {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/commitments"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "personId", value: id)]
        guard let url = components?.url else { throw APIError.invalidResponse }
        let result = try await perform(makeRequest(url: url), as: PersonOpenItems.self)
        guard result.personId == id else { throw APIError.invalidResponse }
        return result
    }

    func updateCommitment(_ mutation: CommitmentMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/commitments")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(mutation)
        _ = try await perform(request, as: OkPayload.self)
    }

    func voiceProfile() async throws -> VoiceProfileResponse {
        try await get("api/mobile/v1/memory/profile")
    }

    func updateVoiceProfile(_ profile: VoiceProfileMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/profile")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(profile)
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Irreversible: drops saved facts, graph projections, voice samples, and
    /// the learned voice profile. Chats, goals and people records survive.
    func forgetLongTermMemory() async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/profile")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        // The server asks for the intent twice on this one action; every other
        // action on that route is recoverable and this one is not.
        request.httpBody = try JSONEncoder().encode([
            "action": "forget-all",
            "confirm": "forget-all",
        ])
        _ = try await perform(request, as: OkPayload.self)
    }

    /// The owner's memory export, as the raw JSON bytes the server sends, so it
    /// can be written to a file and handed to the share sheet unmodified.
    func memoryExport() async throws -> Data {
        let request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/export")
        )
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        try await validate(http, data: data)
        return data
    }

    func createPerson(_ person: PersonMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/people")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(person)
        _ = try await perform(request, as: PersonCreateReceipt.self)
    }

    func updatePerson(id: String, person: PersonMutation) async throws {
        guard let expectedContactRevision = person.expectedContactRevision,
              Self.isDigest(expectedContactRevision) else {
            throw APIError.invalidResponse
        }
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(id)")
        )
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(person)
        _ = try await perform(request, as: OkPayload.self)
    }

    func deletePerson(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func personProfile(id: String) async throws -> PersonProfileResponse {
        try await get("api/mobile/v1/memory/people/\(id)")
    }

    func confirmedPersonOccasions(id: String) async throws -> ConfirmedPersonOccasions {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(id)"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "view", value: "occasions")]
        guard let url = components?.url else { throw APIError.invalidResponse }
        let result = try await perform(makeRequest(url: url), as: ConfirmedPersonOccasions.self)
        guard result.personId == id else { throw APIError.invalidResponse }
        return result
    }

    /// The People directory. Separate from `memory/people`, which is the
    /// editing contract — this is the read the People screens render from.
    func people() async throws -> PersonDirectoryResponse {
        try await get("api/mobile/v1/people")
    }

    func peoplePage(cursor: String, limit: Int = 50) async throws -> PersonDirectoryResponse {
        guard (1...100).contains(limit) else { throw APIError.invalidResponse }
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/people"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            URLQueryItem(name: "cursor", value: cursor),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        guard let url = components?.url else { throw APIError.invalidResponse }
        return try await perform(makeRequest(url: url), as: PersonDirectoryResponse.self)
    }

    func personCard(id: String) async throws -> PersonCard {
        try await get("api/mobile/v1/people/\(id)")
    }

    func importContactField(submission: ContactFieldSubmission, checking: Bool) async throws -> ContactFieldImportResult {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(submission.destinationId)/contact-\(submission.kind.rawValue)")
        if checking {
            let statusURL = url.appending(queryItems: [URLQueryItem(name: "operationId", value: submission.operationId)])
            return try await perform(makeRequest(url: statusURL), as: ContactFieldImportResult.self)
        }
        var request = makeRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(submission)
        return try await perform(request, as: ContactFieldImportResult.self)
    }


    func importContactAnniversary(
        _ submission: ContactAnniversarySubmission, checking: Bool
    ) async throws -> ContactPeopleImportResult {
        if checking {
            let url = configuration.baseURL
                .appending(path: "api/mobile/v1/memory/people/\(submission.destinationId)/contact-anniversary")
                .appending(queryItems: [URLQueryItem(name: "operationId", value: submission.operationId)])
            return try await perform(makeRequest(url: url), as: ContactPeopleImportResult.self)
        }
        return try await submitContactPeopleImport(submission, personId: submission.destinationId, kind: .anniversary)
    }

    func importContactRelationship(_ submission: ContactRelationshipSubmission) async throws -> ContactPeopleImportResult {
        try await submitContactPeopleImport(submission, personId: submission.destinationId, kind: .relationship)
    }

    private func submitContactPeopleImport(
        _ submission: some Encodable, personId: String, kind: ContactPeopleImportKind
    ) async throws -> ContactPeopleImportResult {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(personId)/contact-\(kind.rawValue)")
        var request = makeRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(submission)
        return try await perform(request, as: ContactPeopleImportResult.self)
    }

    func importContactBirthday(
        personId: String, submission: ContactBirthdaySubmission, checking: Bool
    ) async throws -> ContactBirthdayImportResult {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(personId)/contact-birthday")
        if checking {
            let statusURL = url.appending(queryItems: [URLQueryItem(name: "operationId", value: submission.operationId)])
            let response = try await perform(makeRequest(url: statusURL), as: ContactBirthdayImportResult.self)
            guard response.outcome != .alreadySaved else { throw APIError.invalidResponse }
            return response
        }
        var request = makeRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(submission)
        return try await perform(request, as: ContactBirthdayImportResult.self)
    }

    func personAgenda(id: String, anchor: Date, timeZone: String?) async throws -> PersonAgenda {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/people/\(id)"),
            resolvingAgainstBaseURL: false
        )
        var items = [
            URLQueryItem(name: "view", value: "agenda"),
            URLQueryItem(name: "anchor", value: ISO8601DateFormatter().string(from: anchor)),
        ]
        if let timeZone { items.append(URLQueryItem(name: "timeZone", value: timeZone)) }
        components?.queryItems = items
        guard let url = components?.url else { throw APIError.invalidResponse }
        let response = try await perform(makeRequest(url: url), as: PersonAgenda.self)
        guard response.personId == id else { throw APIError.invalidResponse }
        return response
    }

    func addOccasion(personId: String, occasion: OccasionMutation) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(
                path: "api/mobile/v1/memory/people/\(personId)/occasions"
            )
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(occasion)
        _ = try await perform(request, as: OkPayload.self)
    }

    func updateOccasion(id: String, occasion: OccasionMutation) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/memory/occasions/\(id)"))
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(occasion)
        _ = try await perform(request, as: OkPayload.self)
    }

    func reviewOccasion(id: String, verdict: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/occasions/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["verdict": verdict])
        _ = try await perform(request, as: OkPayload.self)
    }

    func deleteOccasion(id: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/occasions/\(id)")
        )
        request.httpMethod = "DELETE"
        _ = try await perform(request, as: OkPayload.self)
    }

    func mergePerson(id: String, targetId: String) async throws {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/memory/people/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            PersonMergeBody(action: "merge", targetId: targetId)
        )
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Read whatever the conversation has produced since `cursor`.
    ///
    /// With `waitMilliseconds` the server is allowed to hold the connection
    /// until there is something to report, so the answer arrives when it is
    /// written rather than on the next tick of a client-side timer — and the
    /// phone spends one radio wake-up on the wait instead of one per interval.
    /// A server that does not understand `wait` simply answers immediately;
    /// PollingPolicy.gapMilliseconds is what keeps that from becoming a spin.
    func updates(
        conversationId: String,
        taskId: String?,
        cursor: String?,
        refreshIds: [String] = [],
        waitMilliseconds: Int64 = 0
    ) async throws -> ChatUpdates {
        var components = URLComponents(
            url: configuration.baseURL.appending(path: "api/mobile/v1/chat/status"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            .init(name: "conversationId", value: conversationId),
            taskId.map { .init(name: "taskId", value: $0) },
            cursor.map { .init(name: "cursor", value: $0) },
            refreshIds.isEmpty
                ? nil
                : .init(name: "refresh", value: refreshIds.prefix(10).joined(separator: ",")),
            waitMilliseconds > 0 ? .init(name: "wait", value: String(waitMilliseconds)) : nil
        ].compactMap { $0 }
        guard let url = components?.url else { throw APIError.invalidServerURL }
        var request = makeRequest(url: url)
        if waitMilliseconds > 0 {
            // The session default (30s) leaves no room above a 20s hold once
            // the network is slow. Clear the hold by a wide margin so a held
            // poll ends at the server's choosing, never as a client timeout.
            request.timeoutInterval = Double(waitMilliseconds) / 1_000 + 30
        }
        return try await perform(request, as: ChatUpdates.self)
    }

    func decideApproval(id: String, decision: String) async throws -> ApprovalResult {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["decision": decision])
        return try await perform(request, as: ApprovalResult.self)
    }

    func pulseMailCard(conversationId: String, messageId: String, choice: PulseMailCardChoice? = nil, feedback: PulseMailFeedbackChoice? = nil) async throws -> PulseMailCardReadback {
        let path = "api/mobile/v1/chats/\(conversationId)/messages/\(messageId)/mail-obligation"
        guard choice != nil || feedback != nil else { return try await get(path) }
        var request = makeRequest(url: configuration.baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        if let feedback {
            request.httpBody = try JSONEncoder().encode(feedback)
        } else if let choice {
            request.httpBody = try JSONEncoder().encode(choice)
        }
        return try await perform(request, as: PulseMailCardReadback.self)
    }

    /// Answer a proactive suggestion. A 400 or 409 comes back with the
    /// server's own words, which the card shows where the owner tapped.
    func decideSuggestion(id: String, decision: SuggestionDecision) async throws -> SuggestionResult {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/suggestions/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["decision": decision])
        return try await perform(request, as: SuggestionResult.self)
    }

    func previewOwnerCallNumberGrant(id: String, validityChoice: String, limits: OwnerCallGrantLimits = .defaults) async throws -> OwnerCallNumberGrantPreview {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(OwnerCallGrantActionBody(action: "preview_reusable_call_v2", validityChoice: validityChoice, limits: limits))
        return try await perform(request, as: OwnerCallNumberGrantPreview.self)
    }

    /// A final submission is never retried automatically after an uncertain response.
    func approveOwnerCallNumberGrant(id: String, reviewToken: String) async throws -> ApprovalResult {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(OwnerCallGrantActionBody(action: "approve_reusable_call_v2", reviewToken: reviewToken, acknowledgement: "owner_call_action_and_limits_any_answerer_v2"))
        return try await perform(request, as: ApprovalResult.self)
    }

    /// Read/check never resubmits review or approval. Mutation requests use perform without read retry.
    func checkOwnerCallGrantOperation(id: String) async throws -> OwnerCallGrantOperationStatus {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(OwnerCallGrantActionBody(action: "check_reusable_call_v2"))
        return try await perform(request, as: OwnerCallGrantOperationStatus.self)
    }

    func closeOwnerCallGrantOperation(id: String, closeToken: String) async throws -> OwnerCallGrantOperationStatus {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(OwnerCallGrantActionBody(action: "close_reusable_call_v2", acknowledgement: "close_this_permission_operation_only_v1", closeToken: closeToken, confirmation: "confirmed"))
        return try await perform(request, as: OwnerCallGrantOperationStatus.self)
    }

    func approveAndRemember(id: String) async throws -> ApprovalResult {
        try await approvalAction(id: id, body: ApprovalActionBody(action: "remember", payload: nil))
    }

    func approveReviewedEmail(id: String, revision: String, choice: String) async throws -> ApprovalResult {
        try await approvalAction(
            id: id,
            body: ApprovalActionBody(action: "approve_email_body", payload: .object([
                "revision": .string(revision),
                "choice": .string(choice)
            ]))
        )
    }

    func editAndApprove(id: String, payload: JSONValue) async throws -> ApprovalResult {
        try await approvalAction(id: id, body: ApprovalActionBody(action: "edit", payload: payload))
    }

    /// Fire-and-forget ambient ping; callers use `try?` — a failed post only
    /// means the next foreground refresh carries the position.
    func postLocationPing(_ ping: LocationPingBody) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/location"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(ping)
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Fire-and-forget APNs token registration; the next app launch retries,
    /// so a failed post only delays proactive pushes until then.
    func postDeviceToken(_ body: DeviceTokenBody) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/devices"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Foreground "wake" signal; the server dedupes its own reactions to it.
    func postForegroundActivity() async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/activity/foreground"))
        request.httpMethod = "POST"
        _ = try await perform(request, as: OkPayload.self)
    }

    /// Sends the exact body persisted by CardFormDraftCoordinator. This write is
    /// never retried here: a missing response remains unknown and the caller
    /// replays the same frozen operation explicitly.
    func submitCardForm(_ pending: CardFormPendingRequest) async throws -> CardFormHTTPResult {
        guard pending.body.count <= 16 * 1024,
              let encoded = try? JSONDecoder().decode(CardFormSubmission.self, from: pending.body),
              encoded == pending.submission else {
            throw APIError.invalidResponse
        }
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/forms"))
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = pending.body
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await load(request)
        } catch {
            return .init(admission: .init(operationId: encoded.operationId, outcome: .outcomeUnknown), messageCursor: nil)
        }
        guard let http = response as? HTTPURLResponse else {
            return .init(admission: .init(operationId: encoded.operationId, outcome: .outcomeUnknown), messageCursor: nil)
        }
        if (200..<300).contains(http.statusCode) {
            guard let envelope = try? JSONDecoder().decode(CardFormAdmissionEnvelope.self, from: data),
                  envelope.ok == true, let taskId = envelope.taskId, UUID(uuidString: taskId) != nil,
                  let messageId = envelope.messageId, UUID(uuidString: messageId) != nil,
                  let taskStatus = envelope.status ?? envelope.taskStatus,
                  Self.isCardFormTaskStatus(taskStatus),
                  let messageCursor = envelope.messageCursor,
                  !messageCursor.isEmpty, messageCursor.utf8.count <= 4_096,
                  (envelope.queueGeneration ?? 0) >= 0 else {
                // A malformed success response may follow a committed task.
                // Preserve the operation as unknown and retry only its body.
                return .init(admission: .init(operationId: encoded.operationId, outcome: .outcomeUnknown), messageCursor: nil)
            }
            let receipt = CardFormAdmissionReceipt(
                taskId: taskId, messageId: messageId, taskStatus: taskStatus,
                queueGeneration: envelope.queueGeneration ?? 0, created: envelope.created ?? false,
                dispatch: envelope.dispatch.flatMap(CardFormDispatch.init(rawValue:))
            )
            return .init(
                admission: .init(operationId: encoded.operationId, outcome: .accepted(receipt)),
                messageCursor: messageCursor
            )
        }
        guard (400..<500).contains(http.statusCode),
              let envelope = try? JSONDecoder().decode(CardFormAdmissionEnvelope.self, from: data),
              envelope.ok != true else {
            return .init(admission: .init(operationId: encoded.operationId, outcome: .outcomeUnknown), messageCursor: nil)
        }
        if http.statusCode == 409, envelope.ok == false, envelope.reason == "active_form",
           let taskId = envelope.activeTaskId, UUID(uuidString: taskId) != nil,
           let taskStatus = envelope.taskStatus,
           Self.isCardFormTaskStatus(taskStatus) {
            return .init(
                admission: .init(
                    operationId: encoded.operationId,
                    outcome: .activeForm(.init(taskId: taskId, taskStatus: taskStatus))
                ),
                messageCursor: nil
            )
        }
        // Only the exact typed freshness conflict proves the operation was not
        // admitted. Other 4xx responses, including generic 409 and expired 401,
        // may follow a commit and therefore remain replayable as unknown.
        if http.statusCode == 409, envelope.ok == false, envelope.reason == "stale_revision" {
            return .init(
                admission: .init(operationId: encoded.operationId, outcome: .rejected(status: 409, code: "stale_revision")),
                messageCursor: nil
            )
        }
        return .init(admission: .init(operationId: encoded.operationId, outcome: .outcomeUnknown), messageCursor: nil)
    }

    private static func isCardFormTaskStatus(_ value: String) -> Bool {
        CardFormDraftCoordinator.isKnownTaskStatus(value)
    }

    func encodeChatRequest(
        conversationId: String,
        text: String,
        clientOperationId: String,
        autonomous: Bool,
        force: Bool,
        spoken: Bool,
        clientMessageId: String,
        confirmedEmail: ConfirmedEmailBody? = nil
    ) throws -> Data {
        let body = ChatRequest(
            conversationId: conversationId,
            clientOperationId: clientOperationId,
            clientId: clientID,
            autonomous: autonomous,
            force: force,
            spoken: spoken,
            confirmedEmail: confirmedEmail,
            messages: [.init(
                id: clientMessageId,
                role: "user",
                parts: [.init(type: "text", text: text)]
            )]
        )
        return try JSONEncoder().encode(body)
    }

    func sendMessage(
        conversationId: String,
        text: String,
        clientOperationId: String = UUID().uuidString.lowercased(),
        autonomous: Bool,
        force: Bool = false,
        spoken: Bool = false,
        encodedRequestBody: Data? = nil,
        onDelta: @escaping @Sendable (String) async -> Void,
        onCue: @escaping @Sendable (MessagePart) async -> Void,
        onAccepted: (@Sendable (SendReceipt) async -> Void)? = nil
    ) async throws -> SendReceipt {
        let url = configuration.baseURL.appending(path: "api/mobile/v1/chat")
        var request = makeRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("v1", forHTTPHeaderField: "X-Assistant-Estimated-Cost-Approval")
        if let encodedRequestBody {
            request.httpBody = encodedRequestBody
        } else {
            request.httpBody = try encodeChatRequest(
                conversationId: conversationId,
                text: text,
                clientOperationId: clientOperationId,
                autonomous: autonomous,
                force: force,
                spoken: spoken,
                clientMessageId: UUID().uuidString
            )
        }

        let (bytes, response) = try await stream(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        // Error bodies are small JSON with owner-facing copy; drain them so the
        // banner shows the server's own words rather than a stock status string.
        if !(200..<300).contains(http.statusCode) {
            var errorData = Data()
            for try await byte in bytes { errorData.append(byte) }
            if http.statusCode == 409,
               let cancellation = try? JSONDecoder().decode(ChatTurnCancellationEnvelope.self, from: errorData),
               cancellation.outcome == "cancelled_before_admission",
               cancellation.code == "chat_turn_cancelled_before_admission",
               cancellation.conversationId == conversationId,
               cancellation.clientOperationId == clientOperationId,
               cancellation.taskId == nil,
               cancellation.effectStatus == "not_started" {
                throw APIError.chatTurnCancelledBeforeAdmission(
                    conversationId: conversationId, clientOperationId: clientOperationId
                )
            }
            if http.statusCode == 422,
               let envelope = try? JSONDecoder().decode(ChatErrorCode.self, from: errorData),
               envelope.code == "email_recipient_needs_confirmation" {
                throw APIError.emailRecipientNeedsConfirmation
            }
            try await validate(http, data: errorData)
        }
        try await validate(http, data: nil)
        let taskId = http.value(forHTTPHeaderField: "x-async-task")
        let cursor = http.value(forHTTPHeaderField: "x-message-cursor")
        let responseConversation = http.value(forHTTPHeaderField: "x-conversation-id") ?? conversationId
        await onAccepted?(.init(taskId: taskId, cursor: cursor, conversationId: responseConversation))

        for try await line in bytes.lines {
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
            if payload == "[DONE]" { break }
            guard let data = payload.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = object["type"] as? String else { continue }
            if type == "text-delta", taskId == nil, let delta = object["delta"] as? String {
                await onDelta(delta)
            } else if type.hasPrefix("data-") {
                let value = object["data"].map(JSONValue.init(any:)) ?? .null
                await onCue(.init(type: type, data: value))
            }
        }
        return .init(taskId: taskId, cursor: cursor, conversationId: responseConversation)
    }


    func cancelChatOperation(conversationId: String, clientOperationId: String) async throws -> ChatOperationCancellationReceipt {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/chat/cancel"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(ChatOperationCancellationRequest(
            conversationId: conversationId, clientOperationId: clientOperationId
        ))
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        guard let receipt = try? JSONDecoder().decode(ChatOperationCancellationReceipt.self, from: data),
              receipt.conversationId == conversationId,
              receipt.clientOperationId == clientOperationId else {
            // Any unrecognized status/body, including a lost or malformed 503,
            // leaves the operation outcome unknown at the caller.
            if http.statusCode == 503 { throw APIError.invalidResponse }
            try await validate(http, data: data)
            throw APIError.invalidResponse
        }
        let isUnknown = receipt.outcome == .unknown
        guard (isUnknown && http.statusCode == 503 && !receipt.ok && receipt.taskId == nil && receipt.effectStatus == "unknown")
                || (!isUnknown && (200..<300).contains(http.statusCode) && receipt.ok) else {
            throw APIError.invalidResponse
        }
        if receipt.outcome == .cancelledBeforeAdmission {
            guard receipt.taskId == nil, receipt.transitioned != nil,
                  receipt.effectStatus == "not_started" else { throw APIError.invalidResponse }
        } else if !isUnknown {
            guard let taskId = receipt.taskId, UUID(uuidString: taskId) != nil,
                  receipt.effectStatus == "unknown" else { throw APIError.invalidResponse }
            switch receipt.outcome {
            case .cancelled:
                guard receipt.taskStatus == "cancelled", receipt.transitioned == true else {
                    throw APIError.invalidResponse
                }
            case .alreadyCancelled:
                guard receipt.taskStatus == "cancelled", receipt.transitioned == false else {
                    throw APIError.invalidResponse
                }
            case .alreadyTerminal:
                guard (receipt.taskStatus == "done" || receipt.taskStatus == "failed"),
                      receipt.transitioned == false else {
                    throw APIError.invalidResponse
                }
            case .cancelledBeforeAdmission, .unknown:
                throw APIError.invalidResponse
            }
        }
        return receipt
    }

    func invitationRsvp(conversationId: String, messageId: String, signalId: String, choice: String?) async throws -> InvitationRsvpReadback {
        let url = configuration.baseURL
            .appending(path: "api/mobile/v1/chats/\(conversationId)/messages/\(messageId)/invitation-rsvp")
            .appending(queryItems: [URLQueryItem(name: "signalId", value: signalId)])
        var request = makeRequest(url: url)
        if let choice {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(["choice": choice])
        }
        return try await perform(request, as: InvitationRsvpReadback.self)
    }

    func acknowledgeMessageDelivery(conversationId: String, messageId: String) async throws {
        guard let clientID else { throw APIError.invalidResponse }
        var request = makeRequest(
            url: configuration.baseURL.appending(
                path: "api/mobile/v1/chats/\(conversationId)/messages/\(messageId)"
            )
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(
            MessageDeliveryAcknowledgement(action: "delivered", clientId: clientID)
        )
        _ = try await perform(request, as: OkPayload.self)
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        try await perform(makeRequest(url: configuration.baseURL.appending(path: path)), as: T.self)
    }

    private func postWorkspaceAction(path: String, action: String) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/\(path)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": action])
        _ = try await perform(request, as: OkPayload.self)
    }

    private func postCollectionAction(path: String, action: String) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/\(path)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["action": action])
        _ = try await perform(request, as: OkPayload.self)
    }

    private func setEnabled(path: String, enabled: Bool) async throws {
        var request = makeRequest(url: configuration.baseURL.appending(path: "api/mobile/v1/\(path)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(["enabled": enabled])
        _ = try await perform(request, as: OkPayload.self)
    }

    private func approvalAction(id: String, body: ApprovalActionBody) async throws -> ApprovalResult {
        var request = makeRequest(
            url: configuration.baseURL.appending(path: "api/mobile/v1/approvals/\(id)")
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request, as: ApprovalResult.self)
    }

    /// One retry, for reads only.
    ///
    /// A connection pooled across a suspension is routinely dead on the other
    /// end, and the first request after foregrounding is the one that finds
    /// out — by stalling for the full inactivity timeout. Resetting the pool is
    /// what makes the second attempt worth making: without it the retry is
    /// handed the same dead socket and fails the same way.
    ///
    /// Reads only, because a write may well have reached the server before the
    /// answer went missing. Replaying `sendMessage` or an approval decision
    /// could double it, and a duplicated turn is worse than a visible failure.
    private func load(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as URLError where Self.isRetryable(error) && Self.isRead(request) {
            // Only the shared pool can have gone stale behind our back; an
            // injected session belongs to whoever injected it.
            if sessionOverride == nil { Transport.shared.reset() }
            do {
                return try await session.data(for: request)
            } catch let retried as URLError {
                throw APIError.transport(retried)
            }
        } catch let error as URLError {
            throw APIError.transport(error)
        }
    }

    /// The streaming counterpart to `load`. Never retried, for the same reason.
    private func stream(_ request: URLRequest) async throws -> (URLSession.AsyncBytes, URLResponse) {
        do {
            return try await session.bytes(for: request)
        } catch let error as URLError {
            throw APIError.transport(error)
        }
    }

    /// Failures a fresh connection plausibly fixes. A rejected certificate or
    /// an unsupported URL is not one of them: those fail again, identically.
    private static func isRetryable(_ error: URLError) -> Bool {
        switch error.code {
        case .timedOut, .networkConnectionLost, .cannotConnectToHost, .dnsLookupFailed:
            true
        default:
            false
        }
    }

    private static func isRead(_ request: URLRequest) -> Bool {
        (request.httpMethod ?? "GET").uppercased() == "GET"
    }

    private func makeRequest(url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.setValue("1", forHTTPHeaderField: "x-assistant-card-schema")
        if nativeCardFormsEnabled {
            request.setValue("card-form-v1", forHTTPHeaderField: "x-assistant-card-forms")
        }
        if !configuration.token.isEmpty {
            request.setValue("Bearer \(configuration.token)", forHTTPHeaderField: "authorization")
        }
        return request
    }

    private func securityReviewData(for request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await withThrowingTaskGroup(of: (Data, URLResponse).self) { group in
                group.addTask { try await self.session.data(for: request) }
                group.addTask {
                    try await Task.sleep(for: .seconds(self.securityReviewDeadline))
                    throw SecurityReviewDeadlineExceeded()
                }
                defer { group.cancelAll() }
                guard let result = try await group.next() else { throw APIError.invalidResponse }
                return result
            }
        } catch is SecurityReviewDeadlineExceeded {
            throw APIError.transport(URLError(.timedOut))
        } catch let error as URLError {
            throw APIError.transport(error)
        }
    }

    private func perform<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let (data, response) = try await load(request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        try await validate(http, data: data)
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw APIError.decodeFailure(error, as: type)
        }
    }

    private func validate(_ response: HTTPURLResponse, data: Data?) async throws {
        guard !(200..<300).contains(response.statusCode) else { return }
        if response.statusCode == 401 { throw APIError.unauthorized }
        let message: String
        if let data,
           let body = try? JSONDecoder().decode(ErrorBody.self, from: data) {
            message = body.error
        } else {
            message = HTTPURLResponse.localizedString(forStatusCode: response.statusCode)
        }
        throw APIError.server(status: response.statusCode, message: message)
    }
}

private struct ErrorBody: Decodable { let error: String }
private struct ChatTurnCancellationEnvelope: Decodable {
    let outcome: String?
    let code: String?
    let conversationId: String?
    let clientOperationId: String?
    let taskId: String?
    let effectStatus: String?
}
private struct ChatOperationCancellationRequest: Encodable {
    let conversationId: String
    let clientOperationId: String
}

private struct OkPayload: Decodable { let ok: Bool }
private struct SecurityReviewDeadlineExceeded: Error, Sendable {}
private struct KnowledgeConnectionSavedPayload: Decodable {
    let memoryId: String
    let relationId: String
}
private struct EmptyPayload: Decodable {}

private struct ProviderActionBody: Encodable {
    let action: String
    var model: String?
    var label: String?
    var promptCostPerMTok: String?
    var completionCostPerMTok: String?
    var thinking: Bool?
}

private struct ActivityActionBody: Encodable {
    let action: String
    let budgetUsdLimit: Double?
}

private struct GoalActionBody: Encodable {
    let action: String
    let status: String?
    let enabled: Bool?
}

private struct ChatActionBody: Encodable {
    let action: String
    let modelId: String?
}

private struct ApprovalActionBody: Encodable {
    let action: String
    let payload: JSONValue?
}

private struct ImportActionBody: Encodable {
    let action: String
    let source: String
    let verdict: String?
    let workspacePath: String?
}

/// Matches the server's LocationPingSchema (packages/core/src/memory/location.ts).
struct LocationPingBody: Encodable {
    let lat: Double
    let lng: Double
    let label: String
    let accuracyM: Int?
    let capturedAt: String
    let timeZone: String
    let source: String
    let arrivalOptIn: Bool
}

/// The environment comes from the app's packaging configuration, which must
/// match the signed `aps-environment` entitlement. Build configuration alone
/// does not determine the APNs environment (for example, a development-signed
/// Release archive still receives sandbox tokens).
enum APNSEnvironment: String, Codable, Sendable {
    case sandbox
    case production

    init?(configuredValue: Any?) {
        guard let value = configuredValue as? String else { return nil }
        self.init(rawValue: value)
    }

    init?(bundle: Bundle) {
        self.init(configuredValue: bundle.infoDictionary?["AssistantAPNSEnvironment"])
    }
}

/// Matches the server's DeviceTokenRegistrationSchema
/// (packages/core/src/push/devices.ts).
struct DeviceTokenBody: Encodable {
    let token: String
    let platform: String = "ios"
    let environment: APNSEnvironment
}

struct GoalMutation: Encodable, Sendable {
    let title: String
    let description: String
    let priority: Int
    let targetDate: String?
    let progress: String
    let nextAction: String
    let mirrorToPrimary: Bool
}

struct SkillMutation: Encodable, Sendable {
    let name: String
    let preconditions: String
    let steps: String
    let gotchas: String
}

struct CostLimitsMutation: Encodable, Sendable {
    let taskDefault: String
    let daily: String
    let monthly: String
}

struct AgentSettingsMutation: Encodable, Sendable {
    let timezone: String
    let locale: String
    let signature: String
}

struct MemoryMutation: Encodable, Sendable {
    let content: String
    let domain: String
    let importance: Int
    let pinned: Bool
    let subjectContactId: String
}

struct PersonMutation: Encodable, Sendable {
    let name: String
    let relationship: String
    let aliases: String
    var expectedContactRevision: String? = nil
}

struct OccasionMutation: Encodable, Sendable {
    let kind: String
    let label: String
    let month: String
    let day: String
    let year: String
    let leadDays: String
    let notes: String
}

private struct PersonMergeBody: Encodable {
    let action: String
    let targetId: String
}

private struct PersonCreateReceipt: Decodable {
    let contactId: String?
}

private struct GoalCreateReceipt: Decodable {
    let conversationId: String
    let taskId: String
    let messageCursor: String
}

struct ChatCreateReceipt: Decodable, Sendable {
    let conversationId: String
}

private struct ChatErrorCode: Decodable { let code: String }

private struct ChatRequest: Encodable {
    let conversationId: String
    let clientOperationId: String
    let clientId: String?
    let autonomous: Bool
    /// "Run it for real" on an off-course reply: route straight to the
    /// executor without arming the autonomy grant.
    let force: Bool
    /// This turn will be heard rather than read. The server answers it in a
    /// register that survives being spoken: short, no tables, no Markdown.
    let spoken: Bool
    let confirmedEmail: ConfirmedEmailBody?
    let messages: [RequestMessage]
}

private struct MessageDeliveryAcknowledgement: Encodable {
    let action: String
    let clientId: String
}

private struct RequestMessage: Encodable {
    let id: String
    let role: String
    let parts: [RequestPart]
}

private struct RequestPart: Encodable {
    let type: String
    let text: String
}

private extension JSONValue {
    init(any value: Any) {
        switch value {
        case let value as String: self = .string(value)
        case let value as Bool: self = .bool(value)
        case let value as NSNumber: self = .number(value.doubleValue)
        case let value as [String: Any]: self = .object(value.mapValues(JSONValue.init(any:)))
        case let value as [Any]: self = .array(value.map(JSONValue.init(any:)))
        default: self = .null
        }
    }
}

struct CardFormHTTPResult: Sendable {
    let admission: CardFormAdmissionResult
    let messageCursor: String?
}

private struct CardFormAdmissionEnvelope: Decodable {
    let ok: Bool?
    let created: Bool?
    let taskId: String?
    let messageId: String?
    let status: String?
    let taskStatus: String?
    let activeTaskId: String?
    let messageCursor: String?
    let queueGeneration: Int?
    let dispatch: String?
    let reason: String?
    let code: String?
    let error: String?
}
